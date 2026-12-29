// SPDX-License-Identifier: LicenseRef-MIT-Credit
/**
 * Force feedback for the Thrustmaster belt bases that do not speak HID PID. None of it has been checked on a wheel.
 *
 * Every command is output report 0x60 with 63 data bytes (31 on a T300RS in PS4 mode), zero-padded. The wheel's own
 * descriptor lists another output report id, so the browser is asked for a report the descriptor does not name: Linux
 * and macOS should pass it on as written, Windows may refuse it, and then the setup fails at once. The setup packets of
 * the T248 family go out the same way, with their first byte as the report id.
 *
 * Commands (bytes after the report id; 16-bit values are little-endian; effect slot 0 is named 01):
 *
 *   02 GG                          gain
 *   08 11 RR RR                    rotation: degrees times 0x3c
 *   01 05                          open (T248 family: 01 04 first)
 *   01 00                          close (T248 family: 01 05 first)
 *   00 01 6a LL LL, envelope (8 x 00), 00, 4f ff ff 00 00 00 00 00 ff ff    load a constant force
 *   00 01 6a LL LL, envelope (8 x 00), 00 45 ff ff 00 00                    change its level
 *   00 01 89 41 01 00              play once
 *   00 01 89 00                    stop
 *
 * One effect: a constant force, loaded at level 0, started, then its level streamed with the change command, at most
 * once every 8 ms. Not sent: the centring spring, and the firmware and attachment reads and the F1 mode switch, which
 * are USB control requests WebHID cannot make.
 *
 * The protocol facts were learned from the Linux driver hid-tmff2 and its captures of the Windows driver.
 */
import type { ThrustmasterModel } from "./models.js";
import {
  bestEffort,
  defaultFfbDeps,
  errorMessage,
  failureCode,
  type FfbDeps,
  type HidCollectionLike,
  type HidDeviceLike,
  type SetupResult,
} from "./types.js";
import type { PidFieldLayout } from "./pid-descriptor.js";
import { ForceWriter, type SessionBase } from "./writer.js";

/** Report id of every command */
export const THRUSTMASTER_COMMAND_REPORT = 0x60;

/** Least time between the starts of two streamed writes (ms) */
export const THRUSTMASTER_WRITE_SPACING_MS = 8;

/**
 * Gain sent at setup: full, so the gain byte is 0xff. The page is the only program on the wheel and its own strength
 * setting is the scale. What the base powers up with is not known, so release leaves it as set
 */
export const THRUSTMASTER_GAIN = 0xffff;

/**
 * Level of the constant force: signed 16-bit, held to the −16385..16381 the Windows driver uses, on both sides. A PID
 * magnitude along +X is + on the wire. Unverified on a wheel: a direction test with an invert switch settles it
 */
const LEVEL_FIELD: PidFieldLayout = { bitOffset: 0, bitSize: 16, min: -16381, max: 16381, signed: true };

/** One command: the report id it goes out as and its data bytes, zero-padded to the model's report length when sent */
export interface ThrustmasterCommand {
  reportId: number;
  bytes: readonly number[];
}

const command = (bytes: readonly number[], reportId = THRUSTMASTER_COMMAND_REPORT): ThrustmasterCommand => ({ reportId, bytes });
const le16 = (v: number) => [v & 0xff, (v >> 8) & 0xff];
const ENVELOPE_NONE = [0, 0, 0, 0, 0, 0, 0, 0];

/** The seven packets a T248-family base gets first; the first byte of each is the report id */
const setupPackets = (): ThrustmasterCommand[] => [
  command([0x01], 0x42),
  ...[[0x04, 0x90, 0x03], [0x04, 0x00, 0x0c], [0x04, 0x12, 0x10], [0x04, 0x00, 0x06], [0x04, 0x00, 0x0e], [0x04, 0x00, 0x0e, 0x01]].map(
    (bytes) => command(bytes, 0x0a)
  ),
];

const gainCommand = (gain: number) => command([0x02, (gain >> 8) & 0xff]);
const rangeCommand = (deg: number) => command([0x08, 0x11, ...le16(deg * 0x3c)]);
const openCommands = (model: ThrustmasterModel) =>
  model.family === "t248" ? [command([0x01, 0x04]), command([0x01, 0x05])] : [command([0x01, 0x05])];
const closeCommands = (model: ThrustmasterModel) =>
  model.family === "t248" ? [command([0x01, 0x05]), command([0x01, 0x00])] : [command([0x01, 0x00])];
/** No envelope, no delay, playing until stopped (duration ffff) */
const loadForceCommand = (level: number) =>
  command([0x00, 0x01, 0x6a, ...le16(level), ...ENVELOPE_NONE, 0x00, 0x4f, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff]);
const forceCommand = (level: number) =>
  command([0x00, 0x01, 0x6a, ...le16(level), ...ENVELOPE_NONE, 0x00, 0x45, 0xff, 0xff, 0x00, 0x00]);
const playCommand = () => command([0x00, 0x01, 0x89, 0x41, 0x01, 0x00]);
const stopCommand = () => command([0x00, 0x01, 0x89, 0x00]);

/* ------------------------------------------------------------------------------------------------------------ */
/* Session                                                                                                       */
/* ------------------------------------------------------------------------------------------------------------ */

export interface ThrustmasterSession extends SessionBase {
  kind: "thrustmaster";
  model: ThrustmasterModel;
  /** Writes one command, zero-padded to the model's report length; called directly at setup and teardown, else through `writer` */
  send: (c: ThrustmasterCommand) => Promise<void>;
  /** Rotation lock to lock (degrees), a stream of `writer`, clamped to the model's range */
  setRange: (deg: number) => void;
  /** A range command went out, so release puts the model's full range back */
  rangeChanged: boolean;
}

export interface ThrustmasterSetupOptions {
  deps?: FfbDeps;
  onFail?: (message: string, fatal: boolean) => void;
  /** Rotation to set, lock to lock (degrees), clamped to the model's range; null leaves the wheel's own range */
  rotationDeg?: number | null;
}

/** Data bytes of the longest output report with this id (any id when null), 0 if none */
function outputBytes(collections: readonly HidCollectionLike[], reportId: number | null): number {
  let max = 0;
  for (const c of collections) {
    for (const r of c.outputReports ?? []) {
      if (reportId !== null && (r.reportId ?? 0) !== reportId) continue;
      const bits = (r.items ?? []).reduce((s, i) => s + Math.max(0, i.reportSize ?? 0) * Math.max(0, i.reportCount ?? 0), 0);
      max = Math.max(max, Math.ceil(bits / 8));
    }
    max = Math.max(max, outputBytes(c.children ?? [], reportId));
  }
  return max;
}

/** Declared data length of one output report id in the descriptor, or 0 if not listed */
export function thrustmasterOutputReportBytes(collections: readonly HidCollectionLike[], reportId: number): number {
  return outputBytes(collections, reportId);
}

/** Whether this interface declares the command report (0x60) with at least the model's length */
export function thrustmasterHasCommandReport(collections: readonly HidCollectionLike[], model: ThrustmasterModel): boolean {
  return outputBytes(collections, THRUSTMASTER_COMMAND_REPORT) >= model.reportBytes;
}

/** Whether this interface can carry the model's command report (an output report at least that long) */
export function thrustmasterInterfaceFits(collections: readonly HidCollectionLike[], model: ThrustmasterModel): boolean {
  return outputBytes(collections, null) >= model.reportBytes;
}

/** The rotation the base takes (rounded, clamped to its range); null for anything but a number */
function rangeDeg(model: ThrustmasterModel, deg: number | null | undefined): number | null {
  if (typeof deg !== "number" || !Number.isFinite(deg)) return null;
  return Math.min(model.maxRangeDeg, Math.max(model.minRangeDeg, Math.round(deg)));
}

/**
 * What the base gets when the page lets go of it (teardown, emergency stop, a failed setup): level 0 and the effect
 * stopped (when it was loaded), the model's full range back if a range command went out, then close
 */
function releaseCommands(model: ThrustmasterModel, effectLoaded: boolean, rangeChanged: boolean): ThrustmasterCommand[] {
  return [
    ...(effectLoaded ? [forceCommand(0), stopCommand()] : []),
    ...(rangeChanged ? [rangeCommand(model.maxRangeDeg)] : []),
    ...closeCommands(model),
  ];
}

export function thrustmasterReleaseCommands(session: ThrustmasterSession): ThrustmasterCommand[] {
  return releaseCommands(session.model, true, session.rangeChanged);
}

/**
 * Connect-time setup of a listed base: the setup packets (T248 family), gain and range, open, then the constant force
 * loaded at level 0 and started. A setup that fails after the device opened sends the release commands for what it had
 * done, close included.
 */
export async function setupThrustmasterDevice(
  device: HidDeviceLike,
  model: ThrustmasterModel,
  options: ThrustmasterSetupOptions = {}
): Promise<SetupResult<ThrustmasterSession>> {
  const deps = options.deps ?? defaultFfbDeps;
  if (!thrustmasterInterfaceFits(device.collections, model)) {
    return {
      ok: false,
      unsupported: true,
      code: "unsupported-interface",
      message: `This ${model.name} interface has no ${model.reportBytes}-byte output report for force feedback`,
    };
  }
  const send = (c: ThrustmasterCommand) => {
    const declared = thrustmasterOutputReportBytes(device.collections, c.reportId);
    const data = new Uint8Array(Math.max(model.reportBytes, declared));
    for (let i = 0; i < c.bytes.length && i < data.length; i++) data[i] = (c.bytes[i] as number) & 0xff;
    return device.sendReport(c.reportId, data);
  };
  /** A streamed write, then the rest of the update period before the writer may send again */
  const spaced = async (c: ThrustmasterCommand) => {
    const started = deps.now();
    await send(c);
    const wait = THRUSTMASTER_WRITE_SPACING_MS - (deps.now() - started);
    if (wait > 0) await deps.sleep(wait);
  };

  let opened = false;
  let written = 0;
  let rangeChanged = false;
  let effectLoaded = false;
  const write = async (c: ThrustmasterCommand) => {
    await send(c);
    written++;
  };
  try {
    if (!device.opened) await device.open();
    opened = true;
    if (model.family === "t248") for (const c of setupPackets()) await write(c);
    await write(gainCommand(THRUSTMASTER_GAIN));
    const range = rangeDeg(model, options.rotationDeg);
    if (range !== null) {
      await write(rangeCommand(range));
      rangeChanged = true;
    }
    for (const c of openCommands(model)) await write(c);
    await write(loadForceCommand(0));
    effectLoaded = true;
    await write(playCommand());

    const writer = new ForceWriter(LEVEL_FIELD, (level) => spaced(forceCommand(level)), deps, options.onFail);
    const session: ThrustmasterSession = { kind: "thrustmaster", device, model, writer, send, rangeChanged, setRange: () => {} };
    const queueRange = writer.addChannel({
      toRaw: (deg) => deg,
      threshold: 1,
      initialRaw: range,
      send: (deg) => {
        session.rangeChanged = true;
        return spaced(rangeCommand(deg));
      },
    });
    session.setRange = (deg) => {
      const r = rangeDeg(model, deg);
      if (r !== null) queueRange(r);
    };
    return { ok: true, session };
  } catch (e) {
    if (opened) for (const c of releaseCommands(model, effectLoaded, rangeChanged)) await bestEffort(() => send(c));
    // The very first write failed: most likely the system refuses a report the descriptor does not list, which no
    // retry changes, so it is final at once
    if (opened && written === 0) {
      return {
        ok: false,
        unsupported: true,
        code: "write-refused",
        message: `The browser could not send the ${model.name} its force-feedback commands (${errorMessage(e)}); Windows may refuse them`,
      };
    }
    const message = errorMessage(e);
    return { ok: false, unsupported: false, code: failureCode(message), message };
  }
}

/** Best-effort shutdown: level 0, the effect stopped, the full range back if it was changed, then close. Never throws. */
export async function teardownThrustmasterSession(session: ThrustmasterSession): Promise<void> {
  await session.writer.close();
  for (const c of thrustmasterReleaseCommands(session)) await bestEffort(() => session.send(c));
}

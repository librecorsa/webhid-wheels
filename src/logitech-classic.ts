// SPDX-License-Identifier: LicenseRef-MIT-Credit
/**
 * The classic Logitech wheels (G25, G27, Driving Force GT, G29, G923 for PlayStation in PC mode). Every command is
 * seven bytes in one output report:
 *
 *   11 08 LL 80 00 00 00   constant force in slot 1, LL = level (0x80 is the middle)
 *   13 00 00 00 00 00 00   slot 1 off
 *   f8 81 LO HI 00 00 00   rotation range in degrees
 *   f8 12 MM 00 00 00 00   rev lights, one bit per light
 *   f5 00 00 00 00 00 00   centring spring off
 *   fe 0d K  K  C  00 00   centring spring strength: slope K each side, clip C
 *   14 00 00 00 00 00 00   centring spring on
 *
 * The bytes are facts about the wheels, learned from the Linux drivers hid-lg4ff and new-lg4ff. Apart from what
 * {@link LOGITECH_CLASSIC_WHEELS} says about the G923, none of it has been checked on a wheel.
 */
import {
  LOGITECH_CLASSIC_MAX_RANGE_DEG,
  LOGITECH_CLASSIC_MIN_RANGE_DEG,
  type LogitechClassicModel,
} from "./models.js";
import { gatherReports } from "./hid-report.js";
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

const sevenBytes = (...head: number[]): number[] => [...head, 0, 0, 0, 0, 0, 0, 0].slice(0, 7);

/** The middle of the level byte: no force */
const NO_FORCE = 0x80;

const forceCommand = (level: number) => (level === NO_FORCE ? sevenBytes(0x13) : sevenBytes(0x11, 0x08, level, 0x80));
const rangeCommand = (deg: number) => sevenBytes(0xf8, 0x81, deg & 0xff, (deg >> 8) & 0xff);
const revLightCommand = (mask: number) => sevenBytes(0xf8, 0x12, mask & 0x1f);

const SPRING_OFF: readonly (readonly number[])[] = [sevenBytes(0xf5)];
/**
 * The centring spring at full strength (slope 7, clip 255), given back when the page lets go of the wheel so it is not
 * left limp. Whether that matches the spring the wheel powers up with is not known
 */
const SPRING_FULL: readonly (readonly number[])[] = [sevenBytes(0xfe, 0x0d, 0x07, 0x07, 0xff), sevenBytes(0x14)];

/**
 * −1..1 over 0..255, 0 → 0x80. `setForce` takes a PID magnitude along +X; on these wheels that is a level above 0x80.
 * Unverified on a wheel: a direction test with an invert switch settles it.
 */
const LEVEL_FIELD: PidFieldLayout = { bitOffset: 0, bitSize: 8, min: 0, max: 255, signed: false };

/**
 * The output report the commands go out on: the first one of the wheel's Generic Desktop collections (where its
 * joystick is), which must carry at least 7 bytes. The browser can hand each interface of a wheel as its own device,
 * and another one can carry a long output report of its own on a vendor page, so only Generic Desktop counts.
 */
export function classicOutputReport(collections: readonly HidCollectionLike[]): { reportId: number; bytes: number } | null {
  const first = gatherReports(collections.filter((c) => c.usagePage === 0x01), "outputReports").entries().next();
  if (first.done) return null;
  const [reportId, { bits }] = first.value;
  return bits >= 7 * 8 ? { reportId, bytes: Math.ceil(bits / 8) } : null;
}

/** A rotation the wheel takes; null for anything else (the wheel keeps its own range) */
function classicRangeDeg(deg: number | null | undefined): number | null {
  if (typeof deg !== "number" || !Number.isFinite(deg)) return null;
  const r = Math.round(deg);
  return r >= LOGITECH_CLASSIC_MIN_RANGE_DEG && r <= LOGITECH_CLASSIC_MAX_RANGE_DEG ? r : null;
}

export interface LogitechClassicSession extends SessionBase {
  kind: "logitech-classic";
  model: LogitechClassicModel;
  /** Writes one 7-byte command; called directly only at setup and teardown, else through `writer` */
  send: (bytes: readonly number[]) => Promise<void>;
  /** Rotation lock to lock (degrees), a stream of `writer`; values outside 40..900 are ignored */
  setRange: (deg: number) => void;
  /** A range command went out, so teardown puts 900 degrees back */
  rangeChanged: boolean;
  /** Rev light mask (bit 0 = the first light … bit 4 = the fifth), a stream of `writer`; absent without them */
  setLeds?: (mask: number, urgent?: boolean) => void;
}

export interface LogitechClassicSetupOptions {
  deps?: FfbDeps;
  onFail?: (message: string, fatal: boolean) => void;
  /** Rotation to set, lock to lock (degrees); null or outside 40..900 leaves the wheel's own range */
  rotationDeg?: number | null;
}

/** Connect-time setup: centring spring off, then the range. No force is sent until the page sends one. */
export async function setupLogitechClassicDevice(
  device: HidDeviceLike,
  model: LogitechClassicModel,
  options: LogitechClassicSetupOptions = {}
): Promise<SetupResult<LogitechClassicSession>> {
  const deps = options.deps ?? defaultFfbDeps;
  const report = classicOutputReport(device.collections);
  if (!report) {
    return {
      ok: false,
      unsupported: true,
      code: "unsupported-interface",
      message: `This ${model.name} interface has no 7-byte output report for force feedback`,
    };
  }
  const send = (bytes: readonly number[]) => {
    const data = new Uint8Array(report.bytes);
    for (let i = 0; i < bytes.length && i < data.length; i++) data[i] = (bytes[i] as number) & 0xff;
    return device.sendReport(report.reportId, data);
  };
  let springOff = false;
  try {
    if (!device.opened) await device.open();
    for (const c of SPRING_OFF) await send(c);
    springOff = true;
    const range = classicRangeDeg(options.rotationDeg);
    if (range !== null) await send(rangeCommand(range));
    const writer = new ForceWriter(LEVEL_FIELD, (level) => send(forceCommand(level)), deps, options.onFail);
    const session: LogitechClassicSession = {
      kind: "logitech-classic",
      device,
      model,
      writer,
      send,
      rangeChanged: range !== null,
      setRange: () => {},
    };
    const queueRange = writer.addChannel({
      toRaw: (deg) => deg,
      threshold: 1,
      initialRaw: range,
      send: (deg) => {
        session.rangeChanged = true;
        return send(rangeCommand(deg));
      },
    });
    session.setRange = (deg) => {
      const r = classicRangeDeg(deg);
      if (r !== null) queueRange(r);
    };
    if (model.revLeds) {
      // What the lights show before the first value is not known (another program may have left them lit): it always goes out
      session.setLeds = writer.addChannel({
        toRaw: (mask) => (Number.isFinite(mask) ? Math.round(mask) & 0x1f : 0),
        threshold: 1,
        zeroRaw: 0,
        initialRaw: null,
        send: (mask) => send(revLightCommand(mask)),
      });
    }
    return { ok: true, session };
  } catch (e) {
    if (springOff) for (const c of SPRING_FULL) await bestEffort(() => send(c));
    const message = errorMessage(e);
    return { ok: false, unsupported: false, code: failureCode(message), message };
  }
}

/** What the wheel gets when the page lets go: force off, lights off, the range back if changed, centring spring on */
export function logitechClassicReleaseCommands(session: LogitechClassicSession): number[][] {
  return [
    forceCommand(NO_FORCE),
    ...(session.model.revLeds ? [revLightCommand(0)] : []),
    ...(session.rangeChanged ? [rangeCommand(LOGITECH_CLASSIC_MAX_RANGE_DEG)] : []),
    ...SPRING_FULL.map((c) => [...c]),
  ];
}

/** Best-effort shutdown with {@link logitechClassicReleaseCommands}. Never throws. */
export async function teardownLogitechClassicSession(session: LogitechClassicSession): Promise<void> {
  await session.writer.close();
  for (const bytes of logitechClassicReleaseCommands(session)) await bestEffort(() => session.send(bytes));
}

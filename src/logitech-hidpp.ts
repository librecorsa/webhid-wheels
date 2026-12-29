// SPDX-License-Identifier: LicenseRef-MIT-Credit
/**
 * Force feedback for the Logitech wheels that speak HID++ 2.0: the G920 and the G923 for Xbox. None of it has been
 * checked on a wheel.
 *
 * A HID++ message is an output report 0x11 ("long", 16 parameters) or 0x12 ("very long", length from the report
 * descriptor): device index (0xff for a wheel on USB), feature index, function number << 4 | software id, parameters.
 * The wheel answers each one with an input report carrying the same feature index and function byte, or with an error
 * report naming them. A feature is looked up by its number through the root feature (always index 0). Force feedback
 * is feature 0x8123, at whatever index the wheel puts it.
 *
 * One constant-force effect is downloaded into an effect slot the wheel hands out and played. Its level is streamed by
 * downloading it again into the same slot. Each message waits for its reply before the next goes out.
 *
 * The page only sees these wheels in their PC mode (USB ids c262 / c26e). Out of the box they start in Xbox mode, a
 * vendor-specific USB device, until Logitech G HUB switches them. Nothing here switches the mode.
 *
 * The protocol facts were learned from the Linux driver hid-logitech-hidpp.
 */
import {
  LOGITECH_HIDPP_MAX_RANGE_DEG,
  LOGITECH_HIDPP_MIN_RANGE_DEG,
  type LogitechHidppModel,
} from "./models.js";
import {
  defaultFfbDeps,
  errorMessage,
  failureCode,
  type FfbDeps,
  type HidCollectionLike,
  type HidDeviceLike,
  type HidInputReportEventLike,
  type SetupResult,
} from "./types.js";
import type { PidFieldLayout } from "./pid-descriptor.js";
import { ForceWriter, type SessionBase } from "./writer.js";

/* ------------------------------------------------------------------------------------------------------------ */
/* Protocol constants                                                                                            */
/* ------------------------------------------------------------------------------------------------------------ */

const REPORT_SHORT = 0x10;
export const HIDPP_LONG_REPORT = 0x11;
export const HIDPP_VERY_LONG_REPORT = 0x12;
/** Parameters a long report carries; more goes out as very long */
const LONG_PARAMS = 16;
/** Data bytes of a long report after its id */
const LONG_DATA_BYTES = 19;
/** Most data bytes of a very long report after its id */
const VERY_LONG_MAX_DATA_BYTES = 63;
/** The device index of a device on USB */
const DEVICE_INDEX = 0xff;
/**
 * Software id, the low nibble of the function byte. Not 1, which the Linux kernel uses, so where its driver is bound
 * too a reply to it is never taken for one of ours
 */
export const HIDPP_SOFTWARE_ID = 0x0a;
/** The root feature is always at index 0; its function 0 looks a feature up */
const ROOT_INDEX = 0x00;
const ROOT_GET_FEATURE = 0;
export const HIDPP_FEATURE_FORCE_FEEDBACK = 0x8123;

/** Function numbers of feature 0x8123 */
const FN = {
  GET_INFO: 0,
  RESET_ALL: 1,
  DOWNLOAD_EFFECT: 2,
  SET_EFFECT_STATE: 3,
  DESTROY_EFFECT: 4,
  GET_APERTURE: 5,
  SET_APERTURE: 6,
  GET_GLOBAL_GAINS: 7,
} as const;
const STATE_STOP = 0x01;
const STATE_PLAY = 0x02;
/** Effect types, and the bit that starts an effect as it is downloaded */
const EFFECT_CONSTANT = 0x00;
const EFFECT_SPRING = 0x06;
const EFFECT_AUTOSTART = 0x80;
/** GET_INFO counts one slot more than effects can use */
const RESERVED_SLOTS = 1;
/** The feature index that marks an HID++ 2.0 error report, and the sub id that marks a 1.0 one */
const ERROR_HIDPP20 = 0xff;
const ERROR_HIDPP10 = 0x8f;
/** A busy wheel gets a command up to three times in all */
const ERROR_BUSY = 0x08;
const BUSY_ATTEMPTS = 3;

/** Wait for a reply at setup and teardown (ms): a wheel that answers at all answers in a few ms */
export const HIDPP_REPLY_TIMEOUT_MS = 500;
/**
 * Wait for the reply to a streamed force level or range (ms). It bounds how long an urgent zero waits behind the write
 * in flight; a level whose reply does not come in time counts as sent (the next level, or the keepalive, follows)
 */
export const HIDPP_STREAM_REPLY_MS = 30;

/** Full-strength centring spring, given back when the page lets go of the wheel (this driver's choice) */
const SPRING_RELEASE = { saturation: 0x7fff, coefficient: 0x1fff };
const SPRING_NONE = { saturation: 0, coefficient: 0 };

/** The level is signed 16-bit, big-endian on the wire; ±0x7fff keeps both sides equal */
const LEVEL_FIELD: PidFieldLayout = { bitOffset: 0, bitSize: 16, min: -0x7fff, max: 0x7fff, signed: true };

/* ------------------------------------------------------------------------------------------------------------ */
/* Messages                                                                                                      */
/* ------------------------------------------------------------------------------------------------------------ */

const be16 = (v: number) => [(v >> 8) & 0xff, v & 0xff];
const readBe16 = (b: Uint8Array, at: number) => (((b[at] ?? 0) << 8) | (b[at + 1] ?? 0)) >>> 0;

/**
 * A constant-force effect for DOWNLOAD_EFFECT (14 parameters): slot (0 asks for a new one), type, duration 0 (until
 * stopped) and delay 0, the level, then an empty envelope
 */
function constantForceParams(slot: number, level: number): number[] {
  return [slot, EFFECT_CONSTANT, 0, 0, 0, 0, ...be16(level & 0xffff), 0, 0, 0, 0, 0, 0];
}

/**
 * A centred spring that starts at once, for DOWNLOAD_EFFECT (18 parameters, so a very long report): slot, type,
 * duration and delay 0, left saturation and coefficient, dead band and centre 0, right coefficient and saturation
 */
function springParams(slot: number, spring: { saturation: number; coefficient: number }): number[] {
  const saturation = be16(spring.saturation);
  const coefficient = be16(spring.coefficient);
  return [slot, EFFECT_SPRING | EFFECT_AUTOSTART, 0, 0, 0, 0, ...saturation, ...coefficient, 0, 0, 0, 0, ...coefficient, ...saturation];
}

/** A rotation the wheel takes (clamped to 180..900 degrees); null for no number */
function hidppRangeDeg(deg: number | null | undefined): number | null {
  if (typeof deg !== "number" || !Number.isFinite(deg)) return null;
  return Math.min(LOGITECH_HIDPP_MAX_RANGE_DEG, Math.max(LOGITECH_HIDPP_MIN_RANGE_DEG, Math.round(deg)));
}

/* ------------------------------------------------------------------------------------------------------------ */
/* Reports                                                                                                       */
/* ------------------------------------------------------------------------------------------------------------ */

/** The HID++ output reports of an interface: data bytes after the report id */
export interface HidppReports {
  long: number;
  /** null when the interface has no very long report */
  veryLong: number | null;
}

/** Bits of each output report, by id, over the whole collection tree (the most complete listing of a report wins) */
function outputReportBits(collections: readonly HidCollectionLike[], out = new Map<number, number>()): Map<number, number> {
  for (const c of collections) {
    for (const r of c.outputReports ?? []) {
      const bits = (r.items ?? []).reduce((s, i) => s + Math.max(0, i.reportSize ?? 0) * Math.max(0, i.reportCount ?? 0), 0);
      const id = r.reportId ?? 0;
      if (bits > (out.get(id) ?? -1)) out.set(id, bits);
    }
    outputReportBits(c.children ?? [], out);
  }
  return out;
}

/**
 * The interface's HID++ reports, found by report id and size: a long report of at least 20 bytes is required, a very
 * long one of 20..64 bytes is used when present. Null without a usable long report. The usage page is not looked at.
 */
export function hidppReports(collections: readonly HidCollectionLike[]): HidppReports | null {
  const bits = outputReportBits(collections);
  const bytes = (id: number) => Math.ceil((bits.get(id) ?? 0) / 8);
  const long = bytes(HIDPP_LONG_REPORT);
  if (long < LONG_DATA_BYTES) return null;
  const veryLong = bytes(HIDPP_VERY_LONG_REPORT);
  return { long, veryLong: veryLong >= LONG_DATA_BYTES && veryLong <= VERY_LONG_MAX_DATA_BYTES ? veryLong : null };
}

/* ------------------------------------------------------------------------------------------------------------ */
/* Request / reply                                                                                               */
/* ------------------------------------------------------------------------------------------------------------ */

/** An error report from the wheel (HID++ 2.0 error codes: 0x05 not allowed, 0x08 busy, 0x09 unsupported, …) */
export class HidppError extends Error {
  readonly code: number;
  constructor(code: number, what: string) {
    super(`The wheel refused ${what} (HID++ error 0x${code.toString(16).padStart(2, "0")})`);
    this.code = code;
  }
}

class HidppTimeout extends Error {
  constructor(what: string) {
    super(`The wheel did not answer ${what}`);
  }
}

interface Pending {
  featureIndex: number;
  fnByte: number;
  what: string;
  /** A streamed value: a timeout or close counts as sent, not as a failure */
  stream: boolean;
  resolve: (params: Uint8Array | null) => void;
  reject: (e: Error) => void;
  timer: unknown;
}

const fnByte = (fn: number) => ((fn << 4) | HIDPP_SOFTWARE_ID) & 0xff;

/** Messages to one wheel and the replies to them, one command in flight, matched by feature index and function byte */
export class HidppLink {
  private pending: Pending | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private listening = false;
  private readonly onReport = (e: HidInputReportEventLike) => {
    const v = e.data;
    this.receive(e.reportId, new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
  };

  readonly device: HidDeviceLike;
  readonly reports: HidppReports;
  private readonly deps: FfbDeps;

  constructor(device: HidDeviceLike, reports: HidppReports, deps: FfbDeps) {
    this.device = device;
    this.reports = reports;
    this.deps = deps;
  }

  /** Starts listening for replies; false when the device cannot deliver input reports */
  open(): boolean {
    if (this.listening) return true;
    if (!this.device.addEventListener) return false;
    this.device.addEventListener("inputreport", this.onReport);
    this.listening = true;
    return true;
  }

  /** Stops listening; a command still waiting gives up (a streamed one counts as sent) */
  close(): void {
    if (this.listening) this.device.removeEventListener?.("inputreport", this.onReport);
    this.listening = false;
    const p = this.pending;
    if (p) this.settle(p, (q) => (q.stream ? q.resolve(null) : q.reject(new HidppTimeout(q.what))));
  }

  /** One message as sendReport takes it: long for up to 16 parameters, very long past that, zero-padded */
  message(featureIndex: number, fn: number, params: readonly number[]): { reportId: number; data: Uint8Array } {
    const veryLong = params.length > LONG_PARAMS;
    if (veryLong && (this.reports.veryLong === null || params.length + 3 > this.reports.veryLong)) {
      throw new Error("This wheel has no HID++ report long enough for the message");
    }
    const data = new Uint8Array(veryLong ? (this.reports.veryLong as number) : this.reports.long);
    data[0] = DEVICE_INDEX;
    data[1] = featureIndex & 0xff;
    data[2] = fnByte(fn);
    params.forEach((p, i) => (data[3 + i] = p & 0xff));
    return { reportId: veryLong ? HIDPP_VERY_LONG_REPORT : HIDPP_LONG_REPORT, data };
  }

  /** Sends a message without waiting for its reply (the page is going away); the write is handed over before this returns */
  post(featureIndex: number, fn: number, params: readonly number[]): Promise<void> {
    const m = this.message(featureIndex, fn, params);
    return this.device.sendReport(m.reportId, m.data);
  }

  /**
   * Sends a command and resolves to the reply's parameters, after the command before it has its reply. A busy wheel
   * gets the command up to three times; an error report rejects with {@link HidppError}, no reply in `timeoutMs` with a
   * timeout error
   */
  request(featureIndex: number, fn: number, params: readonly number[], what: string, timeoutMs = HIDPP_REPLY_TIMEOUT_MS): Promise<Uint8Array> {
    return this.serial(async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          return (await this.exchange(featureIndex, fn, params, what, timeoutMs, false)) as Uint8Array;
        } catch (e) {
          if (!(e instanceof HidppError && e.code === ERROR_BUSY) || attempt >= BUSY_ATTEMPTS) throw e;
        }
      }
    });
  }

  /**
   * A streamed value (force level, range): resolves once the wheel answers, or after {@link HIDPP_STREAM_REPLY_MS}
   * without an answer. A busy wheel gets the value again, up to three times, since a zero it never took would not be
   * sent again; rejects on a failed write, a wheel still busy after that, or another error report
   */
  stream(featureIndex: number, fn: number, params: readonly number[], what: string): Promise<void> {
    return this.serial(async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          await this.exchange(featureIndex, fn, params, what, HIDPP_STREAM_REPLY_MS, true);
          return;
        } catch (e) {
          if (!(e instanceof HidppError && e.code === ERROR_BUSY) || attempt >= BUSY_ATTEMPTS) throw e;
        }
      }
    });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /** The reply is waited for from before the write, so one that comes back at once is not missed */
  private exchange(
    featureIndex: number,
    fn: number,
    params: readonly number[],
    what: string,
    timeoutMs: number,
    stream: boolean
  ): Promise<Uint8Array | null> {
    let m: { reportId: number; data: Uint8Array };
    try {
      m = this.message(featureIndex, fn, params);
    } catch (e) {
      return Promise.reject(e);
    }
    return new Promise<Uint8Array | null>((resolve, reject) => {
      const p: Pending = { featureIndex: featureIndex & 0xff, fnByte: fnByte(fn), what, stream, resolve, reject, timer: null };
      p.timer = this.deps.setTimer(() => {
        p.timer = null;
        this.settle(p, (q) => (q.stream ? q.resolve(null) : q.reject(new HidppTimeout(q.what))));
      }, timeoutMs);
      this.pending = p;
      let sent: Promise<void>;
      try {
        sent = this.device.sendReport(m.reportId, m.data);
      } catch (e) {
        sent = Promise.reject(e);
      }
      sent.catch((e: unknown) => this.settle(p, (q) => q.reject(e instanceof Error ? e : new Error(String(e)))));
    });
  }

  private settle(p: Pending, how: (p: Pending) => void): void {
    if (this.pending !== p) return;
    this.pending = null;
    if (p.timer !== null) this.deps.clearTimer(p.timer);
    p.timer = null;
    how(p);
  }

  /** A reply or an error for the command in flight, on the HID++ report ids only */
  private receive(reportId: number, b: Uint8Array): void {
    const p = this.pending;
    if (!p || reportId < REPORT_SHORT || reportId > HIDPP_VERY_LONG_REPORT) return;
    if (b[1] === p.featureIndex && b[2] === p.fnByte) {
      this.settle(p, (q) => q.resolve(b.slice(3)));
    } else if ((b[1] === ERROR_HIDPP20 || b[1] === ERROR_HIDPP10) && b[2] === p.featureIndex && b[3] === p.fnByte) {
      const code = b[4] ?? 0;
      this.settle(p, (q) => q.reject(new HidppError(code, q.what)));
    }
  }
}

/* ------------------------------------------------------------------------------------------------------------ */
/* Session                                                                                                       */
/* ------------------------------------------------------------------------------------------------------------ */

export interface LogitechHidppSession extends SessionBase {
  kind: "logitech-hidpp";
  model: LogitechHidppModel;
  link: HidppLink;
  /** Index the wheel gave feature 0x8123 */
  featureIndex: number;
  /** Effect slots the wheel offers, the reserved one not counted */
  slotCount: number;
  /** Slot of the constant-force effect */
  forceSlot: number;
  /** Slot of the centring spring */
  autocentreSlot: number;
  /** Rotation the wheel reported at setup (degrees); null when it did not answer */
  initialRangeDeg: number | null;
  /** A rotation went out, so teardown puts the one read at setup back (900 if none was read) */
  rangeChanged: boolean;
  /** Rotation lock to lock (degrees), a stream of `writer`, clamped to 180..900 */
  setRange: (deg: number) => void;
  /** Global gain the wheel reported at setup (0..0xffff), for diagnostics; null when it did not answer */
  gain: number | null;
}

export interface LogitechHidppSetupOptions {
  deps?: FfbDeps;
  onFail?: (message: string, fatal: boolean) => void;
  /** Rotation to set, lock to lock (degrees); null leaves the wheel's own */
  rotationDeg?: number | null;
}

/** Runs a command whose failure must not stop a cleanup, or is not worth stopping the setup for */
async function tolerate<T>(p: () => Promise<T>): Promise<T | null> {
  try {
    return await p();
  } catch {
    return null;
  }
}

const unsupported = (
  message: string,
  code: "unsupported-interface" | "no-force-feedback" = "unsupported-interface"
): SetupResult<LogitechHidppSession> => ({ ok: false, unsupported: true, code, message });

/**
 * Connect-time setup of a listed HID++ wheel: find feature 0x8123, read the slot count, reset all forces, read the
 * rotation and the global gain, set a zero centring spring, then the rotation asked for and one constant-force effect
 * at level 0, downloaded and played. A wheel that does not list the feature is unsupported; one that does not answer is
 * a failure a reconnect tries again. A setup that fails part-way gives back what it took.
 */
export async function setupLogitechHidppDevice(
  device: HidDeviceLike,
  model: LogitechHidppModel,
  options: LogitechHidppSetupOptions = {}
): Promise<SetupResult<LogitechHidppSession>> {
  const deps = options.deps ?? defaultFfbDeps;
  const reports = hidppReports(device.collections);
  if (!reports) return unsupported(`This ${model.name} interface has no HID++ long report (output report 0x11) for force feedback`);
  if (reports.veryLong === null) {
    return unsupported(`This ${model.name} interface has no HID++ very long report (output report 0x12), which the centring spring needs`);
  }
  if (!device.addEventListener) return unsupported(`The browser does not hand this ${model.name}'s replies to the page`);
  const link = new HidppLink(device, reports, deps);

  // What a failure part-way through has to undo
  let featureIndex: number | null = null;
  let autocentreSlot: number | null = null;
  let forceSlot: number | null = null;
  let initialRangeDeg: number | null = null;
  let rangeChanged = false;
  try {
    if (!device.opened) await device.open();
    link.open();

    let lookup: Uint8Array;
    try {
      lookup = await link.request(ROOT_INDEX, ROOT_GET_FEATURE, be16(HIDPP_FEATURE_FORCE_FEEDBACK), "the feature lookup");
    } catch (e) {
      // A wheel that answers with an error does not speak HID++ 2.0 here; one that does not answer may still be starting
      if (e instanceof HidppError) {
        link.close();
        return unsupported(
          `This ${model.name} did not answer the HID++ feature lookup (error 0x${e.code.toString(16).padStart(2, "0")})`,
          "no-force-feedback"
        );
      }
      throw e;
    }
    const index = lookup[0] ?? 0;
    if (index === 0) {
      link.close();
      return unsupported(`This ${model.name} does not list HID++ force feedback (feature 0x8123)`, "no-force-feedback");
    }
    featureIndex = index;

    const info = await link.request(index, FN.GET_INFO, [], "the force-feedback info request");
    const slotCount = (info[0] ?? 0) - RESERVED_SLOTS;
    if (slotCount < 1) {
      link.close();
      return unsupported(`This ${model.name} offers no effect slot for force feedback`, "no-force-feedback");
    }
    // The setup goes on when any of these fails
    await tolerate(() => link.request(index, FN.RESET_ALL, [], "the force reset"));
    const aperture = await tolerate(() => link.request(index, FN.GET_APERTURE, [], "the rotation request"));
    initialRangeDeg = aperture ? readBe16(aperture, 0) : null;
    const gains = await tolerate(() => link.request(index, FN.GET_GLOBAL_GAINS, [], "the gain request"));
    const gain = gains ? readBe16(gains, 0) : null;

    const spring = await link.request(index, FN.DOWNLOAD_EFFECT, springParams(0, SPRING_NONE), "the centring spring");
    autocentreSlot = spring[0] ?? 0;

    const range = hidppRangeDeg(options.rotationDeg);
    if (range !== null && range !== initialRangeDeg) {
      rangeChanged = true;
      await link.request(index, FN.SET_APERTURE, be16(range), "the rotation");
    }

    const created = await link.request(index, FN.DOWNLOAD_EFFECT, constantForceParams(0, 0), "the constant-force effect");
    const slot = created[0] ?? 0;
    if (slot < 1 || slot > slotCount) throw new Error(`The wheel put the constant-force effect in slot ${slot}, outside 1..${slotCount}`);
    forceSlot = slot;
    await link.request(index, FN.SET_EFFECT_STATE, [slot, STATE_PLAY], "starting the constant-force effect");

    const writer = new ForceWriter(
      LEVEL_FIELD,
      (level) => link.stream(index, FN.DOWNLOAD_EFFECT, constantForceParams(slot, level), "a force level"),
      deps,
      options.onFail
    );
    const session: LogitechHidppSession = {
      kind: "logitech-hidpp",
      device,
      model,
      writer,
      link,
      featureIndex: index,
      slotCount,
      forceSlot: slot,
      autocentreSlot,
      initialRangeDeg,
      rangeChanged,
      setRange: () => {},
      gain,
    };
    const queueRange = writer.addChannel({
      toRaw: (deg) => deg,
      threshold: 1,
      initialRaw: range ?? initialRangeDeg,
      send: (deg) => {
        session.rangeChanged = true;
        return link.stream(index, FN.SET_APERTURE, be16(deg), "the rotation");
      },
    });
    session.setRange = (deg) => {
      const r = hidppRangeDeg(deg);
      if (r !== null) queueRange(r);
    };
    return { ok: true, session };
  } catch (e) {
    if (featureIndex !== null) {
      const index = featureIndex;
      if (forceSlot !== null) {
        const slot = forceSlot;
        await tolerate(() => link.request(index, FN.DESTROY_EFFECT, [slot], "removing the constant-force effect"));
      }
      if (rangeChanged) {
        const back = initialRangeDeg ?? LOGITECH_HIDPP_MAX_RANGE_DEG;
        await tolerate(() => link.request(index, FN.SET_APERTURE, be16(back), "the rotation"));
      }
      if (autocentreSlot !== null) {
        const a = autocentreSlot;
        await tolerate(() => link.request(index, FN.DOWNLOAD_EFFECT, springParams(a, SPRING_RELEASE), "the centring spring"));
      }
    }
    link.close();
    const message = errorMessage(e);
    return { ok: false, unsupported: false, code: failureCode(message), message };
  }
}

/**
 * What the wheel gets when the page lets go of it (teardown, emergency stop), most urgent first: level 0, then the
 * effect stopped and removed, the rotation put back if it was changed, and the centring spring given back
 */
function releaseCommands(s: LogitechHidppSession): { fn: number; params: number[]; what: string }[] {
  return [
    { fn: FN.DOWNLOAD_EFFECT, params: constantForceParams(s.forceSlot, 0), what: "a force level" },
    { fn: FN.SET_EFFECT_STATE, params: [s.forceSlot, STATE_STOP], what: "stopping the constant-force effect" },
    { fn: FN.DESTROY_EFFECT, params: [s.forceSlot], what: "removing the constant-force effect" },
    ...(s.rangeChanged
      ? [{ fn: FN.SET_APERTURE, params: be16(s.initialRangeDeg ?? LOGITECH_HIDPP_MAX_RANGE_DEG), what: "the rotation" }]
      : []),
    { fn: FN.DOWNLOAD_EFFECT, params: springParams(s.autocentreSlot, SPRING_RELEASE), what: "the centring spring" },
  ];
}

/** Best-effort shutdown, each command after the reply to the one before. Never throws */
export async function teardownLogitechHidppSession(session: LogitechHidppSession): Promise<void> {
  await session.writer.close();
  for (const c of releaseCommands(session)) {
    await tolerate(() => session.link.request(session.featureIndex, c.fn, c.params, c.what));
  }
  session.link.close();
}

/**
 * The page is going away: the release commands all handed to the browser at once, in order, without waiting for a
 * reply (no later promise may get to run). The caller has killed the writer
 */
export function emergencyStopLogitechHidppSession(session: LogitechHidppSession): void {
  for (const c of releaseCommands(session)) {
    try {
      session.link.post(session.featureIndex, c.fn, c.params).catch(() => {});
    } catch {
      // device already gone
    }
  }
  session.link.close();
}

/* ------------------------------------------------------------------------------------------------------------ */
/* Diagnostics                                                                                                   */
/* ------------------------------------------------------------------------------------------------------------ */

const hex2 = (n: number) => `0x${n.toString(16).padStart(2, "0")}`;

/** How a listed HID++ wheel's interface would be driven */
export function describeLogitechHidppInterface(device: HidDeviceLike, model: LogitechHidppModel): string {
  const r = hidppReports(device.collections);
  if (!r) return `HID PID: none. Logitech ${model.name}, but this interface has no HID++ long report (output report 0x11)`;
  const veryLong = r.veryLong === null ? "no very long report (0x12), which the centring spring needs" : `very long report 0x12 (${r.veryLong + 1} bytes)`;
  return `HID PID: none. Logitech ${model.name}: driven with HID++ force feedback (feature 0x8123) on long report 0x11 (${r.long + 1} bytes), ${veryLong}`;
}

/** One line on a running HID++ session */
export function describeLogitechHidppSession(s: LogitechHidppSession): string {
  const range = s.initialRangeDeg === null ? "rotation not read" : `rotation ${s.initialRangeDeg}° at setup`;
  const gain = s.gain === null ? "gain not read" : `global gain ${s.gain.toString(16).padStart(4, "0")}`;
  return (
    `logitech-hidpp driver (HID++ 2.0), ${s.model.name}, feature 0x8123 at index ${hex2(s.featureIndex)}, ` +
    `constant force in slot ${s.forceSlot} of ${s.slotCount}, centring spring in slot ${s.autocentreSlot}, ${range}` +
    `${s.rangeChanged ? " (changed from the rotation setting)" : ""}, ${gain}`
  );
}

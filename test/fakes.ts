// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** A fake descriptor, fake HID devices and a manual clock */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildReport,
  buildSetEffectReport,
  conditionReportValues,
  describeHidDevice,
  HID_TRACE_SIZE,
  forceToRaw,
  FORCE_KEEPALIVE_MS,
  GENERIC_PID_PROFILE,
  ForceWriter,
  HidTrace,
  HOTPLUG_DELAY_MS,
  isFatalStatus,
  PAIR_MESSAGE,
  ordinalUsage,
  parsePidLayout,
  PID,
  pidUsageOrderFor,
  RESTART_LIMIT,
  RESTART_WINDOW_MS,
  selectorValue,
  SETUP_ATTEMPTS,
  SETUP_RETRY_MS,
  HID_STREAM_TRACE_SIZE,
  setupPidDevice,
  teardownPidSession,
  THRUSTMASTER_PID_PROFILE,
  THRUSTMASTER_PID_PRODUCT_IDS,
  THRUSTMASTER_WHEELS,
  HIDPP_REPLY_TIMEOUT_MS,
  HIDPP_STREAM_REPLY_MS,
  tracedDevice,
  unpackReport,
  WheelDriver,
  WRITE_TIMEOUT_MS,
  IDLE_ZERO_MS,
  type FfbDeps,
  type HidApiLike,
  type HidCollectionLike,
  type HidDeviceLike,
  type HidInputReportEventLike,
  type HidReportItemLike,
  type PidFieldLayout,
  type PidLayout,
  type PidReportLayout,
} from "../dist/protocol.js";
import { hidPlatform, isHidOpenRefusal, UDEV_RULE_FILE, udevCommands, type WheelStatus } from "../dist/index.js";

export const pid = (id: number) => (0x0f << 16) | id;
export const X = (0x01 << 16) | 0x30;
export const Y = (0x01 << 16) | 0x31;

export const variable = (usages: number[], size: number, count: number, min: number, max: number): HidReportItemLike => ({
  usages,
  reportSize: size,
  reportCount: count,
  logicalMinimum: min,
  logicalMaximum: max,
  isArray: false,
  isConstant: false,
});
export const selector = (usages: number[], size = 8): HidReportItemLike => ({
  usages,
  reportSize: size,
  reportCount: 1,
  logicalMinimum: 1,
  logicalMaximum: usages.length,
  isArray: true,
  isConstant: false,
});
export const padding = (bits: number): HidReportItemLike => ({ reportSize: 1, reportCount: bits, isConstant: true, isArray: false });

export const ET_LIST = [0x26, 0x27, 0x30, 0x31].map(pid); // constant, ramp, square, sine
export const DC_LIST = [0x97, 0x98, 0x99, 0x9a, 0x9b, 0x9c].map(pid);
export const OP_LIST = [0x79, 0x7a, 0x7b].map(pid);
export const BL_LIST = [0x8c, 0x8d, 0x8e].map(pid);

export interface DescriptorOptions {
  /** Set Constant Force magnitude field */
  magnitude?: HidReportItemLike;
  duration?: HidReportItemLike;
  triggerButton?: HidReportItemLike;
  /** Put the PID reports in a nested child collection instead of the top level one */
  nested?: boolean;
  noCreateNewEffect?: boolean;
}

export function pidCollections(o: DescriptorOptions = {}): HidCollectionLike[] {
  const index = variable([pid(0x22)], 8, 1, 1, 40);
  const outputReports = [
    {
      reportId: 1, // Set Effect
      items: [
        index,
        selector(ET_LIST),
        o.duration ?? variable([pid(0x50)], 16, 1, 0, 32767),
        variable([pid(0x54)], 16, 1, 0, 32767),
        variable([pid(0x51)], 16, 1, 0, 32767),
        variable([pid(0x52)], 8, 1, 0, 255),
        o.triggerButton ?? variable([pid(0x53)], 8, 1, 0, 255),
        variable([X, Y], 1, 2, 0, 1), // Axes Enable: X, Y
        variable([pid(0x56)], 1, 1, 0, 1), // Direction Enable
        padding(5),
        variable([ordinalUsage(1), ordinalUsage(2)], 8, 2, 0, 255), // Direction
        variable([pid(0xa7)], 16, 1, 0, 32767),
      ],
    },
    {
      reportId: 5, // Set Constant Force
      items: [index, o.magnitude ?? variable([pid(0x70)], 16, 1, -10000, 10000)],
    },
    {
      reportId: 6, // Set Periodic: must not be mistaken for Constant Force
      items: [index, variable([pid(0x70)], 16, 1, 0, 10000), variable([pid(0x6f)], 16, 1, -10000, 10000), variable([pid(0x71)], 8, 1, 0, 255), variable([pid(0x72)], 16, 1, 0, 32767)],
    },
    { reportId: 10, items: [index, selector(OP_LIST), variable([pid(0x7c)], 8, 1, 0, 255)] }, // Effect Operation
    { reportId: 11, items: [index] }, // Block Free
    { reportId: 12, items: [selector(DC_LIST)] }, // Device Control
    { reportId: 13, items: [variable([pid(0x7e)], 8, 1, 0, 255)] }, // Device Gain
  ];
  const featureReports = o.noCreateNewEffect
    ? []
    : [
        { reportId: 17, items: [selector(ET_LIST), variable([pid(0xac)], 16, 1, 0, 511)] }, // Create New Effect
        { reportId: 18, items: [index, selector(BL_LIST), variable([pid(0xad)], 16, 1, 0, 65535)] }, // PID Block Load
      ];
  const body = { outputReports, featureReports };
  return [
    { usagePage: 0x01, usage: 0x04, inputReports: [{ reportId: 2, items: [variable([X], 16, 1, 0, 65535)] }] },
    o.nested
      ? { usagePage: 0x0f, usage: 0x92, children: [{ usagePage: 0x0f, usage: 0x21, ...body }] }
      : { usagePage: 0x0f, usage: 0x92, ...body },
  ];
}

/**
 * pidCollections plus the Damper effect type and a Set Condition report (id 3); `types` lists other effect types (by
 * default constant force, spring, damper: the damper selects as 3)
 */
export function damperCollections(o: { noCreateNewEffect?: boolean; types?: number[] } = {}): HidCollectionLike[] {
  const base = pidCollections(o);
  const pidNode = base[1] as HidCollectionLike;
  const types = (o.types ?? [0x26, 0x40, 0x41]).map(pid);
  const index = variable([pid(0x22)], 8, 1, 1, 40);
  return [
    base[0] as HidCollectionLike,
    {
      ...pidNode,
      outputReports: [
        {
          reportId: 1,
          items: [
            index,
            selector(types),
            variable([pid(0x50)], 16, 1, 0, 65535),
            variable([pid(0x52)], 8, 1, 0, 255),
            variable([X, Y], 1, 2, 0, 1),
            variable([pid(0x56)], 1, 1, 0, 1),
            padding(5),
            variable([ordinalUsage(1), ordinalUsage(2)], 8, 2, 0, 255),
          ],
        },
        {
          reportId: 3, // Set Condition: block, parameter block offset, CP offset, +/- coefficient, +/- saturation, dead band
          items: [
            index,
            variable([pid(0x23)], 8, 1, 0, 1),
            variable([pid(0x60)], 16, 1, -10000, 10000),
            variable([pid(0x61)], 16, 1, -10000, 10000),
            variable([pid(0x62)], 16, 1, -10000, 10000),
            variable([pid(0x63)], 16, 1, 0, 10000),
            variable([pid(0x64)], 16, 1, 0, 10000),
            variable([pid(0x65)], 16, 1, 0, 10000),
          ],
        },
        ...(pidNode.outputReports ?? []).slice(1),
      ],
      featureReports: o.noCreateNewEffect
        ? []
        : [
            { reportId: 17, items: [selector(types), variable([pid(0xac)], 16, 1, 0, 511)] },
            { reportId: 18, items: [index, selector(BL_LIST), variable([pid(0xad)], 16, 1, 0, 65535)] },
          ],
    },
  ];
}

/* ---- fake device ---- */

export interface Logged {
  kind: "out" | "feature";
  id: number;
  data: number[];
}

export class FakeHidDevice implements HidDeviceLike {
  opened = false;
  vendorId = 0x1234;
  productId = 0x5678;
  productName = "Fake DD Base";
  log: Logged[] = [];
  /** Block index the fake hands out (then the next ones in `laterBlocks`); status 1 = success, 2 = full, 3 = error */
  blockIndex = 3;
  laterBlocks: number[] = [];
  blockStatus = 1;
  /**
   * How Block Load comes back: "bare" (just the report), "withId" (report id in byte 0), "withIdPadded" (id in byte 0,
   * zero-padded to 64 bytes, as Chrome sizes the buffer to the largest feature report)
   */
  blockLoadReply: "bare" | "withId" | "withIdPadded" = "bare";
  /** When true sendReport stays pending until `release()` */
  hold = false;
  failSends = false;
  /** open() throws this many more times (a base that was just switched on) */
  failOpens = 0;
  private waiters: (() => void)[] = [];
  collections: readonly HidCollectionLike[];
  private readonly blockLoad: PidReportLayout | null;
  constructor(collections: readonly HidCollectionLike[], blockLoad: PidReportLayout | null = null) {
    this.collections = collections;
    this.blockLoad = blockLoad;
  }
  async open() {
    if (this.failOpens > 0) {
      this.failOpens--;
      throw new Error("Failed to open the device");
    }
    this.opened = true;
  }
  async close() {
    this.opened = false;
  }
  async sendReport(reportId: number, data: Uint8Array) {
    this.log.push({ kind: "out", id: reportId, data: [...data] });
    if (this.failSends) throw new Error("device vanished");
    if (this.hold) await new Promise<void>((resolve) => this.waiters.push(resolve));
  }
  async sendFeatureReport(reportId: number, data: Uint8Array) {
    this.log.push({ kind: "feature", id: reportId, data: [...data] });
  }
  /** Every feature report read back: its id, and how many writes the log held when it was read */
  reads: { id: number; at: number }[] = [];
  async receiveFeatureReport(reportId: number) {
    this.reads.push({ id: reportId, at: this.log.length });
    const layout = this.blockLoad;
    if (!layout) throw new Error("no block load layout");
    const { data } = buildReport(layout, { [PID.EFFECT_BLOCK_INDEX]: this.blockIndex, [PID.BLOCK_LOAD_STATUS]: this.blockStatus });
    if (this.blockStatus === 1 && this.laterBlocks.length > 0) this.blockIndex = this.laterBlocks.shift() as number;
    if (this.blockLoadReply === "bare") return new DataView(data.buffer, data.byteOffset, data.byteLength);
    const out = new Uint8Array(this.blockLoadReply === "withIdPadded" ? 64 : data.length + 1);
    out[0] = layout.reportId;
    out.set(data, 1);
    return new DataView(out.buffer);
  }
  release() {
    const w = this.waiters;
    this.waiters = [];
    for (const r of w) r();
  }
  get forceWrites() {
    return this.log.filter((l) => l.kind === "out" && l.id === 5);
  }
}

/** Manual clock + timers so rate limiting is tested without waiting */
export class FakeClock {
  t = 1000;
  timers: { fn: () => void; at: number; ms: number }[] = [];
  /** Every sleep the driver asked for, in order */
  sleeps: number[] = [];
  deps: FfbDeps = {
    now: () => this.t,
    setTimer: (fn, ms) => {
      const h = { fn, at: this.t + ms, ms };
      this.timers.push(h);
      return h;
    },
    clearTimer: (h) => {
      this.timers = this.timers.filter((x) => x !== h);
    },
    sleep: async (ms) => {
      this.sleeps.push(ms);
    },
  };
  /** Advances time and fires due timers */
  advance(ms: number) {
    this.t += ms;
    const due = this.timers.filter((x) => x.at <= this.t);
    this.timers = this.timers.filter((x) => x.at > this.t);
    for (const d of due) d.fn();
  }
}

export const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
/** Lets a chain of awaits (getDevices, setup, …) run to its next timer */
export const settle = async () => {
  for (let i = 0; i < 30; i++) await flush();
};
export const asLayout = (cols: HidCollectionLike[]) => {
  const l = parsePidLayout(cols);
  assert.ok(l, "layout parses");
  return l;
};
export const field = (l: PidReportLayout, key: number): PidFieldLayout => {
  const f = l.fields[key];
  assert.ok(f, `field 0x${key.toString(16)} present`);
  return f;
};

export function fakeHid(devices: FakeHidDevice[], granted: FakeHidDevice[] = []) {
  type Listener = (e: { device: HidDeviceLike }) => void;
  /** "disconnect" listeners (as `listeners`) and "connect" ones */
  const listeners: Listener[] = [];
  const connectListeners: Listener[] = [];
  /** The filters each requestDevice call was given */
  const requests: Parameters<HidApiLike["requestDevice"]>[0][] = [];
  const of = (t: "connect" | "disconnect") => (t === "connect" ? connectListeners : listeners);
  const api: HidApiLike = {
    requestDevice: async (options) => {
      requests.push(options);
      return devices;
    },
    getDevices: async () => granted,
    addEventListener: (t, l) => void of(t).push(l),
    removeEventListener: (t, l) => {
      const list = of(t);
      const i = list.indexOf(l);
      if (i >= 0) list.splice(i, 1);
    },
  };
  return { api, listeners, connectListeners, requests };
}
export const wheel = () => {
  const cols = pidCollections();
  return new FakeHidDevice(cols, asLayout(cols).blockLoad);
};

/** The classic commands as bytes, written by hand and not from the driver: 7-byte writes to report id 0 */
export const CLASSIC = {
  /** Centring spring off */
  springOff: [0xf5, 0, 0, 0, 0, 0, 0],
  /** Rotation: f8 81, low byte, high byte. 540 = 0x021c, 900 = 0x0384 */
  range540: [0xf8, 0x81, 0x1c, 0x02, 0, 0, 0],
  range900: [0xf8, 0x81, 0x84, 0x03, 0, 0, 0],
  /** Force in slot 1: level 0x80 is off, else 11 08 level 80 */
  forceOff: [0x13, 0, 0, 0, 0, 0, 0],
  forceMax: [0x11, 0x08, 0xff, 0x80, 0, 0, 0],
  forceMin: [0x11, 0x08, 0x00, 0x80, 0, 0, 0],
  /** Centring spring strength: slope 7 on each side, clip 255; then 14 turns it on */
  springParamsFull: [0xfe, 0x0d, 0x07, 0x07, 0xff, 0, 0],
  springOn: [0x14, 0, 0, 0, 0, 0, 0],
  /** Rev lights: f8 12, then the 5-bit mask, the first light is bit 0 */
  ledsOff: [0xf8, 0x12, 0, 0, 0, 0, 0],
  leds3: [0xf8, 0x12, 0x07, 0, 0, 0, 0],
  ledsAll: [0xf8, 0x12, 0x1f, 0, 0, 0, 0],
};
/** A classic wheel's HID interface: no report id, 7 one-byte values out */
export const logitech = (productId: number, name: string) => {
  const dev = new FakeHidDevice([
    {
      usagePage: 0x01,
      usage: 0x04,
      inputReports: [{ reportId: 0, items: [variable([X], 16, 1, 0, 65535)] }],
      outputReports: [{ reportId: 0, items: [variable([(0xff00 << 16) | 1], 8, 7, 0, 255)] }],
    },
  ]);
  dev.vendorId = 0x046d;
  dev.productId = productId;
  dev.productName = name;
  return dev;
};
export const writes = (dev: FakeHidDevice) => dev.log.map((l) => (l.kind === "out" && l.id === 0 ? l.data : ["other", l.kind, l.id]));

/**
 * HID++ messages as bytes, written by hand and not from the driver: the data after the report id (0x11 long: 19 bytes,
 * 0x12 very long: 63 here), zero-padded. Each is device index ff, feature index, function << 4 | software id a, then the
 * parameters. The fake wheel puts feature 0x8123 at index 0b, offers 4 slots, reports 900 degrees and gain ffff, and
 * hands out slot 1 (the centring spring) then 2 (the constant force)
 */
export const msg = (id: 0x11 | 0x12, text: string) => {
  const b = text.split(/\s+/).filter(Boolean).map((h) => parseInt(h, 16));
  const length = id === 0x11 ? 19 : 63;
  assert.ok(b.length <= length);
  return { id, data: [...b, ...new Array<number>(length - b.length).fill(0)] };
};
export const HIDPP = {
  /** Feature lookup: root index 00, function 0, 81 23 */
  lookup: msg(0x11, "ff 00 0a 81 23"),
  /** Setup, in order: get info, reset all, get aperture, get global gains */
  info: msg(0x11, "ff 0b 0a"),
  reset: msg(0x11, "ff 0b 1a"),
  getAperture: msg(0x11, "ff 0b 5a"),
  getGains: msg(0x11, "ff 0b 7a"),
  /** A new slot: spring (06) with autostart (80), every other parameter 0; 18 parameters, so a very long report */
  springZero: msg(0x12, "ff 0b 2a 00 86"),
  /** Set aperture: degrees, big-endian. 540 = 02 1c, 900 = 03 84 */
  aperture540: msg(0x11, "ff 0b 6a 02 1c"),
  aperture900: msg(0x11, "ff 0b 6a 03 84"),
  /** Constant force: slot, type 00, length, delay, level big-endian, empty envelope. Slot 00 asks for a new one */
  constantNew: msg(0x11, "ff 0b 2a 00 00 00 00 00 00 00 00"),
  level: (hi: number, lo: number) => msg(0x11, `ff 0b 2a 02 00 00 00 00 00 ${hi.toString(16)} ${lo.toString(16)}`),
  /** Effect state of slot 02: play 02, stop 01 */
  play: msg(0x11, "ff 0b 3a 02 02"),
  stop: msg(0x11, "ff 0b 3a 02 01"),
  /** Destroy effect, slot 02 */
  destroy: msg(0x11, "ff 0b 4a 02"),
  /** The spring in slot 01 at full: saturation 7f ff, coefficient 1f ff, left then right, no dead band, centre 0 */
  springFull: msg(0x12, "ff 0b 2a 01 86 00 00 00 00 7f ff 1f ff 00 00 00 00 1f ff 7f ff"),
};
/** A G920's HID++ interface: long (0x11) and very long (0x12) reports on a vendor-defined collection */
export const hidppCollections = (o: { veryLong?: boolean } = {}): HidCollectionLike[] => [
  {
    usagePage: 0xff43,
    usage: 0x0602,
    inputReports: [{ reportId: 0x11, items: [variable([(0xff43 << 16) | 0x0602], 8, 19, 0, 255)] }],
    outputReports: [
      { reportId: 0x11, items: [variable([(0xff43 << 16) | 0x0602], 8, 19, 0, 255)] },
      ...(o.veryLong === false ? [] : [{ reportId: 0x12, items: [variable([(0xff43 << 16) | 0x0604], 8, 63, 0, 255)] }]),
    ],
  },
];
export class FakeHidppWheel extends FakeHidDevice {
  /** Index the wheel gives feature 0x8123 (0: it does not list it) */
  featureIndex = 0x0b;
  /** Answers nothing at all */
  silent = false;
  /** Busy replies still to give, by (feature index << 8 | function byte) */
  busy = new Map<number, number>();
  /** Error code to answer with, by (feature index << 8 | function byte) */
  errors = new Map<number, number>();
  private nextSlot = 1;
  private input: ((e: HidInputReportEventLike) => void)[] = [];
  constructor(productId = 0xc262, name = "G920 Driving Force Racing Wheel", collections = hidppCollections()) {
    super(collections);
    this.vendorId = 0x046d;
    this.productId = productId;
    this.productName = name;
  }
  addEventListener(_type: "inputreport", l: (e: HidInputReportEventLike) => void) {
    this.input.push(l);
  }
  removeEventListener(_type: "inputreport", l: (e: HidInputReportEventLike) => void) {
    this.input = this.input.filter((x) => x !== l);
  }
  get inputListeners() {
    return this.input.length;
  }
  override async sendReport(reportId: number, data: Uint8Array) {
    await super.sendReport(reportId, data);
    const reply = this.answer([...data]);
    if (!reply) return;
    setImmediate(() => {
      const view = new DataView(new Uint8Array(reply).buffer);
      for (const l of [...this.input]) l({ reportId: 0x11, data: view });
    });
  }
  /** The wheel's answer to one message, as the data of an input report 0x11 (hand-written, not the driver's builders) */
  private answer(m: number[]): number[] | null {
    if (this.silent) return null;
    const feature = m[1] as number;
    const fn = m[2] as number;
    const pad = (b: number[]) => [...b, ...new Array<number>(19 - b.length).fill(0)];
    const key = (feature << 8) | fn;
    const busy = this.busy.get(key) ?? 0;
    if (busy > 0) {
      this.busy.set(key, busy - 1);
      return pad([0xff, 0xff, feature, fn, 0x08]);
    }
    const error = this.errors.get(key);
    if (error !== undefined) return pad([0xff, 0xff, feature, fn, error]);
    const ok = (params: number[]) => pad([0xff, feature, fn, ...params]);
    if (feature === 0x00 && fn === 0x0a) return ok([this.featureIndex]);
    if (feature !== this.featureIndex) return null;
    if (fn === 0x1a) this.nextSlot = 1; // RESET_ALL frees every slot
    if (fn === 0x0a) return ok([0x04]); // GET_INFO: 4 slots
    if (fn === 0x5a) return ok([0x03, 0x84]); // GET_APERTURE: 900°
    if (fn === 0x7a) return ok([0xff, 0xff, 0x00]); // GET_GLOBAL_GAINS: ffff, no boost
    if (fn === 0x2a) return ok([(m[3] as number) || this.nextSlot++]); // DOWNLOAD_EFFECT: the effect's slot
    return ok([]);
  }
}
export const outs = (dev: FakeHidDevice) => dev.log.filter((l) => l.kind === "out").map((l) => ({ id: l.id, data: l.data }));
/** Lets a write go out and its reply come back, with the 2 ms spacing passed */
export const step = async (clock: FakeClock) => {
  await settle();
  clock.advance(5);
  await settle();
};

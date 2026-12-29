// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** HID PID wheels: the descriptor, the reports, the setup and the streamed force */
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
import {
  asLayout, BL_LIST, damperCollections, DC_LIST, ET_LIST, fakeHid, FakeClock, FakeHidDevice, field, flush, OP_LIST, padding,
  pid, pidCollections, selector, settle, variable, wheel, X, Y, type Logged,
  CLASSIC, FakeHidppWheel, HIDPP, hidppCollections, logitech, msg, outs, step, writes,
} from "./fakes.ts";

await test("the system from the user agent: Windows, macOS, desktop Linux, anything else", () => {
  assert.equal(hidPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/158.0.0.0"), "windows");
  assert.equal(hidPlatform("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"), "linux");
  assert.equal(hidPlatform("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/158.0.0.0 Mobile"), "other");
  assert.equal(hidPlatform("Mozilla/5.0 (X11; CrOS x86_64 16093.0.0) AppleWebKit/537.36 Chrome/158.0.0.0"), "other");
  assert.equal(hidPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/158.0.0.0"), "mac");
  assert.equal(hidPlatform("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148"), "other");
});
await test("Chrome's open refusal is told apart from other setup failures", () => {
  assert.equal(isHidOpenRefusal("Failed to open the device."), true);
  assert.equal(isHidOpenRefusal("Force feedback stopped: write failed"), false);
  assert.equal(isHidOpenRefusal(null), false);
});
await test("the udev lines name the wheel's vendor in four hex digits and reload the rules", () => {
  const lines = udevCommands(0x046d).split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[0], `echo 'KERNEL=="hidraw*", ATTRS{idVendor}=="046d", MODE="0660", TAG+="uaccess"' | sudo tee ${UDEV_RULE_FILE}`);
  assert.equal(lines[1], "sudo udevadm control --reload-rules && sudo udevadm trigger");
  assert.match(udevCommands(0x44f), /idVendor\}=="044f"/);
  // uaccess is applied by 73-seat-late.rules: the rule has to sort before it
  assert.ok(/\/(\d\d)-[^/]+\.rules$/.exec(UDEV_RULE_FILE)![1] < "73");
});

await test("finds the PID reports by content, with ids from the descriptor", () => {
  const l = asLayout(pidCollections());
  assert.equal(l.setEffect?.reportId, 1);
  assert.equal(l.constantForce.reportId, 5); // not the periodic report 6
  assert.equal(l.effectOperation.reportId, 10);
  assert.equal(l.blockFree?.reportId, 11);
  assert.equal(l.deviceControl?.reportId, 12);
  assert.equal(l.deviceGain?.reportId, 13);
  assert.equal(l.createNewEffect?.reportId, 17);
  assert.equal(l.blockLoad?.reportId, 18);
});
await test("PID reports nested in a child collection are found too", () => {
  assert.equal(asLayout(pidCollections({ nested: true })).constantForce.reportId, 5);
});
await test("bit offsets: 16-bit signed magnitude after an 8-bit block index", () => {
  const l = asLayout(pidCollections());
  assert.equal(l.constantForce.bitLength, 24);
  const m = field(l.constantForce, PID.MAGNITUDE);
  assert.deepEqual([m.bitOffset, m.bitSize, m.min, m.max, m.signed], [8, 16, -10000, 10000, true]);
  assert.equal(field(l.constantForce, PID.EFFECT_BLOCK_INDEX).bitOffset, 0);
});
await test("Set Effect: offsets, 3 non-aligned axis bits, padding, ordinals", () => {
  const set = asLayout(pidCollections()).setEffect as PidReportLayout;
  assert.equal(set.bitLength, 120);
  assert.equal(field(set, PID.DURATION).bitOffset, 16);
  assert.equal(field(set, PID.GAIN).bitOffset, 64);
  assert.equal(field(set, X).bitOffset, 80);
  assert.equal(field(set, Y).bitOffset, 81);
  assert.equal(field(set, PID.DIRECTION_ENABLE).bitOffset, 82);
  assert.equal(field(set, ordinalUsage(1)).bitOffset, 88);
  assert.equal(field(set, ordinalUsage(2)).bitOffset, 96);
  assert.equal(field(set, PID.START_DELAY).bitOffset, 104);
});
await test("selectors: value = min + index of the usage", () => {
  const l = asLayout(pidCollections());
  const type = field(l.setEffect as PidReportLayout, PID.EFFECT_TYPE);
  assert.equal(selectorValue(type, PID.ET_CONSTANT_FORCE), 1);
  const dc = field(l.deviceControl as PidReportLayout, PID.DEVICE_CONTROL);
  assert.equal(selectorValue(dc, PID.DC_DEVICE_RESET), 4);
  assert.equal(selectorValue(dc, PID.DC_ENABLE_ACTUATORS), 1);
  assert.equal(selectorValue(field(l.effectOperation, PID.EFFECT_OPERATION), PID.OP_EFFECT_STOP), 3);
  assert.equal(selectorValue(dc, PID.OP_EFFECT_START), null);
});
await test("a sign-extended logical maximum (0..-1 on 8 bits) is repaired to 0..255", () => {
  const cols = pidCollections({ magnitude: variable([pid(0x70)], 8, 1, 0, -1) });
  const m = field(asLayout(cols).constantForce, PID.MAGNITUDE);
  assert.deepEqual([m.min, m.max, m.signed], [0, 255, false]);
});
await test("no usable PID: gamepad only, or Constant Force without Effect Operation", () => {
  assert.equal(parsePidLayout([{ usagePage: 0x01, usage: 0x05, inputReports: [{ reportId: 1, items: [variable([X], 16, 1, 0, 65535)] }] }]), null);
  assert.equal(parsePidLayout([]), null);
  const noOp = [{ usagePage: 0x0f, usage: 1, outputReports: [{ reportId: 5, items: [variable([pid(0x22)], 8, 1, 1, 40), variable([pid(0x70)], 16, 1, -10000, 10000)] }] }];
  assert.equal(parsePidLayout(noOp), null);
});

await test("Set Constant Force: little-endian signed 16-bit", () => {
  const l = asLayout(pidCollections()).constantForce;
  const r = buildReport(l, { [PID.EFFECT_BLOCK_INDEX]: 3, [PID.MAGNITUDE]: -10000 });
  assert.equal(r.reportId, 5);
  assert.deepEqual([...r.data], [3, 0xf0, 0xd8]); // -10000 = 0xD8F0
  assert.deepEqual([...buildReport(l, { [PID.EFFECT_BLOCK_INDEX]: 3, [PID.MAGNITUDE]: 258 }).data], [3, 0x02, 0x01]);
  assert.equal(unpackReport(l, r.data)[PID.MAGNITUDE], -10000);
});
await test("values are rounded and clamped into the logical range", () => {
  const l = asLayout(pidCollections()).constantForce;
  assert.deepEqual([...buildReport(l, { [PID.EFFECT_BLOCK_INDEX]: 3, [PID.MAGNITUDE]: 99999 }).data], [3, 0x10, 0x27]); // 10000
  assert.deepEqual([...buildReport(l, { [PID.EFFECT_BLOCK_INDEX]: 99, [PID.MAGNITUDE]: 0 }).data], [40, 0, 0]); // index max 40
});
await test("non-byte-aligned fields: 6-bit index then 12-bit signed magnitude straddle the byte boundary", () => {
  const layout: PidReportLayout = {
    reportId: 0,
    bitLength: 20,
    fields: {
      [PID.EFFECT_BLOCK_INDEX]: { bitOffset: 0, bitSize: 6, min: 0, max: 63, signed: false },
      [PID.MAGNITUDE]: { bitOffset: 6, bitSize: 12, min: -2047, max: 2047, signed: true },
    },
    fieldList: [],
  };
  const r = buildReport(layout, { [PID.EFFECT_BLOCK_INDEX]: 0b101011, [PID.MAGNITUDE]: -3 });
  // -3 in 12 bits = 0xFFD = 1111 1111 1101; bits 6.. of the stream: low 2 bits (01) land in byte 0 bits 6-7
  assert.deepEqual([...r.data], [0b01101011, 0b11111111, 0b00000011]);
  const back = unpackReport(layout, r.data);
  assert.equal(back[PID.EFFECT_BLOCK_INDEX], 0b101011);
  assert.equal(back[PID.MAGNITUDE], -3);
});
await test("axes-enable bits pack at offsets 80/81/82 of Set Effect", () => {
  const set = asLayout(pidCollections()).setEffect as PidReportLayout;
  const r = buildReport(set, { [X]: 1, [PID.DIRECTION_ENABLE]: 1 });
  assert.equal(r.data[10], 0b101);
  assert.equal(r.data.length, 15);
});
await test("8-bit unsigned magnitude: -1 -> 0, +1 -> 255, 0 -> midpoint 128", () => {
  const l = asLayout(pidCollections({ magnitude: variable([pid(0x70)], 8, 1, 0, 255) })).constantForce;
  const m = field(l, PID.MAGNITUDE);
  assert.equal(l.bitLength, 16);
  assert.equal(forceToRaw(m, -1), 0);
  assert.equal(forceToRaw(m, 1), 255);
  assert.equal(forceToRaw(m, 0), 128);
  assert.deepEqual([...buildReport(l, { [PID.EFFECT_BLOCK_INDEX]: 1, [PID.MAGNITUDE]: forceToRaw(m, 1) }).data], [1, 255]);
});
await test("signed range: 0 is exactly 0 and each side reaches its own end", () => {
  const m: PidFieldLayout = { bitOffset: 0, bitSize: 16, min: -32768, max: 32767, signed: true };
  assert.equal(forceToRaw(m, 0), 0);
  assert.equal(forceToRaw(m, 1), 32767);
  assert.equal(forceToRaw(m, -1), -32768);
  assert.equal(forceToRaw(m, 5), 32767); // clamped
  assert.equal(forceToRaw(m, Number.NaN), 0);
  const ten: PidFieldLayout = { bitOffset: 0, bitSize: 16, min: -10000, max: 10000, signed: true };
  assert.equal(forceToRaw(ten, 0.25), 2500);
});

await test("reset, stop all, enable, gain, create effect (block from Block Load), set effect, zero force, start", async () => {
  const cols = pidCollections();
  const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
  const clock = new FakeClock();
  const res = await setupPidDevice(dev, { deps: clock.deps });
  assert.ok(res.ok);
  if (!res.ok) return;
  assert.equal(dev.opened, true);
  assert.equal(res.session.blockIndex, 3);
  assert.deepEqual(dev.log, [
    { kind: "out", id: 12, data: [4] }, // device reset
    { kind: "out", id: 12, data: [3] }, // stop all effects (pidff_reset)
    { kind: "out", id: 12, data: [1] }, // enable actuators
    { kind: "out", id: 13, data: [255] }, // device gain 100 %
    { kind: "feature", id: 17, data: [1, 0, 0] }, // create: constant force, byte count 0
    {
      kind: "out",
      id: 1,
      data: [
        3, // block index from Block Load
        1, // constant force
        0xff, 0xff, // duration = 0xFFFF (infinite on 16-bit field, even when LogicalMax = 32767)
        0, 0, // trigger repeat
        0, 0, // sample period
        255, // gain
        0, // trigger button: none (0)
        0b100, // no axis flag, Direction Enable set (pidff_set_effect_direction)
        64, 0, // direction ordinal 1 = 90 degrees (X), ordinal 2 = 0
        0, 0, // start delay
      ],
    },
    { kind: "out", id: 5, data: [3, 0, 0] }, // zero force
    { kind: "out", id: 10, data: [3, 1, 255] }, // Op Effect Start, loop 255
  ]);
  assert.deepEqual(clock.sleeps, [60], "60 ms after the reset, no other pause");
});
await test("Block Load read with Chrome's report-id byte, padded or not, or without it", async () => {
  for (const reply of ["bare", "withId", "withIdPadded"] as const) {
    const cols = pidCollections();
    const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
    dev.blockLoadReply = reply;
    dev.blockIndex = 7;
    const res = await setupPidDevice(dev, { deps: new FakeClock().deps });
    assert.ok(res.ok, `${reply}: setup ok`);
    if (!res.ok) continue;
    assert.equal(res.session.blockIndex, 7, `${reply}: block index`);
  }
});
await test("no Create New Effect report: block index 1", async () => {
  const cols = pidCollections({ noCreateNewEffect: true });
  const dev = new FakeHidDevice(cols);
  const res = await setupPidDevice(dev, { deps: new FakeClock().deps });
  assert.ok(res.ok);
  if (res.ok) assert.equal(res.session.blockIndex, 1);
  assert.ok(!dev.log.some((l) => l.kind === "feature"));
  assert.deepEqual(dev.log.at(-1), { kind: "out", id: 10, data: [1, 1, 255] });
});
await test("Block Load 'full' / 'error' fail the setup with a message", async () => {
  for (const [status, text] of [[2, /no free effect memory/], [3, /refused/]] as const) {
    const cols = pidCollections();
    const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
    dev.blockStatus = status;
    const res = await setupPidDevice(dev, { deps: new FakeClock().deps });
    assert.ok(!res.ok);
    if (!res.ok) {
      assert.equal(res.unsupported, false);
      assert.match(res.message, text);
    }
  }
});
await test("a device without PID is reported unsupported and never opened", async () => {
  const dev = new FakeHidDevice([{ usagePage: 0x01, usage: 0x04 }]);
  const res = await setupPidDevice(dev, { deps: new FakeClock().deps });
  assert.ok(!res.ok);
  if (!res.ok) assert.equal(res.unsupported, true);
  assert.equal(dev.opened, false);
  assert.equal(dev.log.length, 0);
});
await test("8-bit unsigned device: zero force is written as the midpoint", async () => {
  const cols = pidCollections({ magnitude: variable([pid(0x70)], 8, 1, 0, 255) });
  const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
  const res = await setupPidDevice(dev, { deps: new FakeClock().deps });
  assert.ok(res.ok);
  assert.deepEqual(dev.forceWrites[0], { kind: "out", id: 5, data: [3, 128] });
});
await test("MOZA R9 Base descriptor (Trigger Button 1..8, Duration 0..32767) writes 0 (no trigger) and 0xFFFF (infinite)", async () => {
  const cols = pidCollections({
    triggerButton: variable([pid(0x53)], 8, 1, 1, 8),
    duration: variable([pid(0x50)], 16, 1, 0, 32767),
  });
  const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
  const res = await setupPidDevice(dev, { deps: new FakeClock().deps });
  assert.ok(res.ok);
  const setEffect = dev.log.find((l) => l.kind === "out" && l.id === 1);
  assert.ok(setEffect, "Set Effect report sent");
  assert.equal(setEffect!.data[2], 0xff, "Duration low byte is 0xFF");
  assert.equal(setEffect!.data[3], 0xff, "Duration high byte is 0xFF (0xFFFF = infinite, not 32767 ms)");
  assert.equal(setEffect!.data[9], 0, "Trigger Button byte is 0 (no button), not clamped to 1");
});
await test("MOZA R9 Base as Chrome on Windows reports it: Device Control flags found, the plain PID values (trigger 0, Direction Enable, no axis flag)", async () => {
  // From the diagnostics of a real R9 (346e:0002): X, Y and Direction Enable are 1-bit fields with a logical range of
  // 0..0, and Device Control is one 1-bit flag per command (logical 0..0) instead of an array
  const cols = pidCollections({
    triggerButton: variable([pid(0x53)], 8, 1, 1, 8),
    duration: variable([pid(0x50)], 16, 1, 0, 32767),
  });
  const node = cols[1] as HidCollectionLike;
  const index = variable([pid(0x22)], 8, 1, 1, 10);
  const flag = (u: number) => variable([u], 1, 1, 0, 0);
  const outs = (node.outputReports ?? []).map((r) => {
    if (r.reportId === 1) {
      return {
        reportId: 1,
        items: [
          index,
          selector(ET_LIST),
          variable([pid(0x50)], 16, 1, 0, 32767),
          variable([pid(0x54)], 16, 1, 0, 32767),
          variable([pid(0x51)], 16, 1, 0, 32767),
          variable([pid(0xa7)], 16, 1, 0, 32767),
          variable([pid(0x52)], 8, 1, 0, 255),
          variable([pid(0x53)], 8, 1, 1, 8),
          flag(X),
          flag(Y),
          flag(pid(0x56)),
          padding(5),
          variable([ordinalUsage(1), ordinalUsage(2)], 16, 2, 0, 36000),
        ],
      };
    }
    if (r.reportId === 12) return { reportId: 12, items: [0x97, 0x98, 0x99, 0x9a, 0x9b, 0x9c].map((u) => flag(pid(u))) };
    return r;
  });
  // PID Pool (feature 19): RAM Pool Size, Simultaneous Effects Max, Device Managed Pool, Shared Parameter Blocks
  const poolReport = {
    reportId: 19,
    items: [variable([pid(0x80)], 16, 1, 0, 65535), variable([pid(0x83)], 8, 1, 0, 255), flag(pid(0xa9)), flag(pid(0xaa)), padding(6)],
  };
  const moza: HidCollectionLike[] = [
    cols[0] as HidCollectionLike,
    { ...node, outputReports: outs, featureReports: [...(node.featureReports ?? []), poolReport] },
  ];
  const layout = asLayout(moza);
  assert.ok(layout.deviceControl, "the 1-bit Device Control flags are found");
  const dev = new FakeHidDevice(moza, layout.blockLoad);
  dev.vendorId = 0x346e;
  dev.productId = 0x0002;
  const res = await setupPidDevice(dev, { deps: new FakeClock().deps });
  assert.ok(res.ok);
  const dc = dev.log.filter((l) => l.kind === "out" && l.id === 12).map((l) => l.data[0]);
  assert.deepEqual(dc, [0x08, 0x04, 0x01], "Device Reset (4th flag), Stop All (3rd), then Enable Actuators (1st), as pidff_reset");
  assert.ok(layout.pool, "the PID Pool feature report is found");
  const order = dev.log.map((l) => `${l.kind}:${l.id}`);
  const poolRead = dev.reads.find((r) => r.id === 19);
  assert.ok(poolRead, "the pool is read once at setup");
  assert.equal(poolRead!.at, order.lastIndexOf("out:12") + 1, "right after Enable Actuators");
  assert.equal(order[poolRead!.at], "out:13", "and before the device gain");
  const setEffect = dev.log.find((l) => l.kind === "out" && l.id === 1);
  assert.ok(setEffect);
  assert.equal(setEffect!.data[11], 0, "Trigger Button 0");
  // Bits 96.. of Set Effect: X = 0, Y = 0, Direction Enable = 1
  assert.equal((setEffect!.data[12] as number) & 0x07, 0b100, "Direction Enable set, no axis flag");
  assert.equal((setEffect!.data[13] as number) | ((setEffect!.data[14] as number) << 8), 9000, "direction 90°");
  dev.log.length = 0;
  if (res.ok) await teardownPidSession(res.session);
  // A 0..0 range takes the field's full width: a profile that sets the X flag (PXN V99) gets it written as 1
  const pxn = new FakeHidDevice(moza, layout.blockLoad);
  pxn.vendorId = 0x11ff;
  pxn.productId = 0x3245;
  assert.ok((await setupPidDevice(pxn, { deps: new FakeClock().deps })).ok);
  const pxnSet = pxn.log.find((l) => l.kind === "out" && l.id === 1);
  assert.equal((pxnSet!.data[12] as number) & 0x07, 0b101, "X flag and Direction Enable written as 1");
  const down = dev.log.filter((l) => l.kind === "out" && l.id === 12).map((l) => l.data[0]);
  assert.deepEqual(down, [0x04, 0x02], "teardown: Stop All Effects, then Disable Actuators");
});
await test("Chrome on Windows (MOZA R9 Base): shuffled selector lists are put back into the PID spec's order", async () => {
  // As Chrome on Windows listed the R9's arrays: the 11 effect types reversed, Effect Operation as Start, Stop, Start
  // Solo, Block Load as Success, Error, Full. On the wheel, 0x01 is Constant Force, 0x09 Damper and 0x03 Stop
  const types = [0x43, 0x42, 0x41, 0x40, 0x34, 0x33, 0x32, 0x31, 0x30, 0x27, 0x26];
  const base = damperCollections({ types });
  const node = base[1] as HidCollectionLike;
  const index = variable([pid(0x22)], 8, 1, 1, 10);
  const cols: HidCollectionLike[] = [
    base[0] as HidCollectionLike,
    {
      ...node,
      outputReports: (node.outputReports ?? []).map((r) =>
        r.reportId === 10 ? { reportId: 10, items: [index, selector([0x79, 0x7b, 0x7a].map(pid)), variable([pid(0x7c)], 8, 1, 0, 255)] } : r
      ),
      featureReports: (node.featureReports ?? []).map((r) =>
        r.reportId === 18
          ? { reportId: 18, items: [index, selector([0x8c, 0x8e, 0x8d].map(pid)), variable([pid(0xad)], 16, 1, 0, 65535)] }
          : r
      ),
    },
  ];
  const asIs = parsePidLayout(cols, "descriptor");
  assert.ok(asIs);
  assert.equal(selectorValue(field(asIs.setEffect!, PID.EFFECT_TYPE), PID.ET_CONSTANT_FORCE), 11, "descriptor order: taken as listed");
  const fixed = parsePidLayout(cols, "unordered");
  assert.ok(fixed);
  assert.equal(selectorValue(field(fixed.setEffect!, PID.EFFECT_TYPE), PID.ET_CONSTANT_FORCE), 1);
  assert.equal(selectorValue(field(fixed.setEffect!, PID.EFFECT_TYPE), PID.ET_DAMPER), 9);
  assert.equal(selectorValue(field(fixed.setEffect!, PID.EFFECT_TYPE), PID.ET_FRICTION), 11);
  assert.equal(selectorValue(field(fixed.createNewEffect!, PID.EFFECT_TYPE), PID.ET_CONSTANT_FORCE), 1);
  assert.equal(selectorValue(field(fixed.effectOperation, PID.EFFECT_OPERATION), PID.OP_EFFECT_START), 1);
  assert.equal(selectorValue(field(fixed.effectOperation, PID.EFFECT_OPERATION), PID.OP_EFFECT_STOP), 3);
  assert.equal(selectorValue(field(fixed.blockLoad!, PID.BLOCK_LOAD_STATUS), PID.BLOCK_LOAD_FULL), 2);
  // Through setup and teardown: Create New Effect and Set Effect name 0x01 and 0x09, Stop is 0x03
  const dev = new FakeHidDevice(cols, fixed.blockLoad);
  dev.laterBlocks = [4];
  const res = await setupPidDevice(dev, { deps: new FakeClock().deps, layout: fixed });
  assert.ok(res.ok);
  assert.deepEqual(dev.log.filter((l) => l.kind === "feature" && l.id === 17).map((l) => l.data[0]), [0x01, 0x09]);
  assert.deepEqual(dev.log.filter((l) => l.kind === "out" && l.id === 1).map((l) => l.data[1]), [0x01, 0x09]);
  dev.log.length = 0;
  if (res.ok) await teardownPidSession(res.session);
  const stops = dev.log.filter((l) => l.kind === "out" && l.id === 10).map((l) => l.data[1]);
  assert.deepEqual(stops, [0x03, 0x03], "Effect Operation Stop for both blocks");
});
await test("the PID spec's order puts ET Custom Force Data after the conditions", () => {
  const cols = damperCollections({ types: [0x41, 0x28, 0x26, 0x43, 0x30, 0x27, 0x40, 0x42, 0x31, 0x34, 0x32, 0x33] });
  const l = parsePidLayout(cols, "unordered");
  assert.ok(l);
  const et = field(l.setEffect!, PID.EFFECT_TYPE);
  assert.equal(selectorValue(et, PID.ET_CONSTANT_FORCE), 1);
  assert.equal(selectorValue(et, PID.ET_FRICTION), 11);
  assert.equal(selectorValue(et, pid(0x28)), 12);
});
// Every Thrustmaster wheel WebHID lists: the command-set bases, then the T150 and TMX. Then one it does not list, the
// direct-drive T598 (B6A1, docs/WHEEL-HARDWARE.md): the PID driver takes it wherever Chrome shows its PID reports
for (const productId of [...THRUSTMASTER_WHEELS.map((m) => m.productId), ...THRUSTMASTER_PID_PRODUCT_IDS, 0xb6a1]) await test(`Thrustmaster 044f:${productId.toString(16)} on Windows: selectors in the order Thrustmaster's driver declares, not the PID spec's`, async () => {
  // As Chrome 158 on Windows lists the TS-PC's arrays under Thrustmaster's driver 2.11.57 (Copy diagnostics, 21 Dec
  // 2026). The values asserted below are what Windows' own HID parser (HidP_SetUsages) encodes for each usage on that
  // wheel, and the wheel moved with them and stayed still with the PID spec's: Effect Operation 1 is Stop there
  // (the same base in Advanced Mode, B696, lists and encodes them alike: Copy diagnostics and HidP_SetUsages, 26 Dec
  // 2026). A T150 lists them alike too; it was limp with the PID spec's values and works with these
  const types = [0x41, 0x40, 0x34, 0x33, 0x31, 0x32, 0x30, 0x26].map(pid);
  const block = variable([pid(0x22)], 8, 1, 0, 255);
  const flag = (u: number) => variable([u], 1, 1, 0, 0);
  const cols: HidCollectionLike[] = [
    {
      usagePage: 0x01,
      usage: 0x04,
      inputReports: [{ reportId: 7, items: [variable([X], 16, 1, 0, 65535)] }],
      outputReports: [
        {
          reportId: 20,
          items: [
            block,
            selector(types),
            variable([pid(0x2c)], 4, 1, 0, 15),
            flag(pid(0x29)),
            flag(pid(0x56)),
            flag(X),
            flag(Y),
            variable([pid(0x50)], 16, 1, 0, 65534),
            variable([pid(0x57)], 16, 1, 0, 65535),
            variable([pid(0xa7)], 16, 1, 0, 65534),
            variable([pid(0x53)], 7, 1, 0, 127),
            flag(pid(0x2a)),
            variable([pid(0x54)], 16, 1, 0, 65534),
            padding(408),
          ],
        },
        { reportId: 22, items: [block, variable([pid(0x70)], 16, 1, -32767, 32767), padding(480)] },
        {
          reportId: 24,
          items: [
            block,
            variable([pid(0x23)], 8, 1, 0, 1),
            variable([pid(0x61)], 16, 1, -32767, 32767),
            variable([pid(0x62)], 16, 1, -32767, 32767),
            variable([pid(0x60)], 16, 1, -32767, 32767),
            variable([pid(0x65)], 16, 1, 0, 65535),
            variable([pid(0x63)], 16, 1, 0, 32767),
            variable([pid(0x64)], 16, 1, 0, 32767),
            padding(392),
          ],
        },
        { reportId: 67, items: [variable([pid(0x7e)], 8, 1, 0, 255), padding(496)] },
        { reportId: 81, items: [block, selector([0x7a, 0x79, 0x7b].map(pid)), variable([pid(0x7c)], 8, 1, 0, 254), padding(480)] },
        { reportId: 82, items: [selector([0x9c, 0x9b, 0x98, 0x97, 0x99, 0x9a].map(pid)), padding(496)] },
        { reportId: 88, items: [block, padding(496)] },
      ],
      featureReports: [
        { reportId: 21, items: [selector(types), padding(176)] },
        { reportId: 22, items: [selector([0x8e, 0x8d, 0x8c].map(pid)), block, padding(168)] },
      ],
    },
  ];
  const tspc = { vendorId: 0x044f, productId };
  const l = parsePidLayout(cols, pidUsageOrderFor(tspc, "unordered"));
  assert.ok(l);
  const et = field(l.setEffect!, PID.EFFECT_TYPE);
  const want: [number, number][] = [
    [PID.ET_CONSTANT_FORCE, 1],
    [pid(0x30), 2], // square
    [pid(0x32), 3], // triangle
    [pid(0x31), 4], // sine
    [pid(0x33), 5],
    [pid(0x34), 6],
    [pid(0x40), 7],
    [PID.ET_DAMPER, 8],
  ];
  for (const [u, v] of want) {
    assert.equal(selectorValue(et, u), v, `Set Effect type 0x${(u & 0xffff).toString(16)}`);
    assert.equal(selectorValue(field(l.createNewEffect!, PID.EFFECT_TYPE), u), v, `Create New Effect type 0x${(u & 0xffff).toString(16)}`);
  }
  const op = field(l.effectOperation, PID.EFFECT_OPERATION);
  assert.equal(selectorValue(op, PID.OP_EFFECT_STOP), 1);
  assert.equal(selectorValue(op, PID.OP_EFFECT_START), 2);
  assert.equal(selectorValue(op, pid(0x7a)), 3, "Start Solo");
  const dc = field(l.deviceControl!, PID.DEVICE_CONTROL);
  assert.deepEqual(
    [0x9a, 0x99, 0x97, 0x98, 0x9b, 0x9c].map((u) => selectorValue(dc, pid(u))),
    [1, 2, 3, 4, 5, 6],
    "Device Control: Reset, Stop All, Enable, Disable, Pause, Continue"
  );
  const bl = field(l.blockLoad!, PID.BLOCK_LOAD_STATUS);
  assert.equal(selectorValue(bl, PID.BLOCK_LOAD_SUCCESS), 1);
  assert.equal(selectorValue(bl, PID.BLOCK_LOAD_FULL), 2);

  // Only where the browser lists arrays unordered, and only for Thrustmaster
  assert.equal(pidUsageOrderFor(tspc, "descriptor"), "descriptor", "a browser that reads the descriptor keeps its order");
  assert.equal(pidUsageOrderFor({ vendorId: 0x1234, productId: 0x5678 }, "unordered"), "unordered");

  // Through setup and teardown as Chrome on Windows runs it: the driver parses the layout itself
  const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36" },
    configurable: true,
    writable: true,
  });
  try {
    const dev = new FakeHidDevice(cols, l.blockLoad);
    dev.vendorId = 0x044f;
    dev.productId = productId;
    dev.productName = productId.toString(16).toUpperCase();
    dev.blockLoadReply = "withIdPadded";
    dev.blockIndex = 1;
    dev.laterBlocks = [2];
    const res = await setupPidDevice(dev, { deps: new FakeClock().deps });
    assert.ok(res.ok);
    const dcs = dev.log.filter((x) => x.kind === "out" && x.id === 82).map((x) => x.data[0]);
    assert.deepEqual(dcs, [0x01, 0x02, 0x03], "setup: Reset, Stop All, Enable Actuators");
    assert.deepEqual(dev.log.filter((x) => x.kind === "feature" && x.id === 21).map((x) => x.data[0]), [0x01, 0x08], "creates Constant Force, Damper");
    const starts = dev.log.filter((x) => x.kind === "out" && x.id === 81).map((x) => x.data[1]);
    assert.deepEqual(starts, [0x02, 0x02], "Effect Operation Start (0x02) for both blocks, not Stop (0x01)");
    assert.match(describeHidDevice(dev), /Selector order: Thrustmaster Windows driver's/);
    dev.log.length = 0;
    if (res.ok) await teardownPidSession(res.session);
    const stops = dev.log.filter((x) => x.kind === "out" && x.id === 81).map((x) => x.data[1]);
    assert.deepEqual(stops, [0x01, 0x01], "teardown: Effect Operation Stop (0x01) for both blocks");
  } finally {
    if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
});
await test("PXN V10 / V99 (11ff:3245) quirk: trigger 0, Direction Enable set, Stop All, loop 1, 30 / 20 ms pauses", async () => {
  const cols = pidCollections({ triggerButton: variable([pid(0x53)], 8, 1, 1, 8) });
  const run = async (vendorId: number, productId: number) => {
    const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
    dev.vendorId = vendorId;
    dev.productId = productId;
    const clock = new FakeClock();
    assert.ok((await setupPidDevice(dev, { deps: clock.deps })).ok);
    return { log: dev.log, sleeps: clock.sleeps };
  };
  const pxn = await run(0x11ff, 0x3245);
  assert.deepEqual(pxn.log, [
    { kind: "out", id: 12, data: [4] }, // device reset
    { kind: "out", id: 12, data: [3] }, // stop all effects
    { kind: "out", id: 12, data: [1] }, // enable actuators
    { kind: "out", id: 13, data: [255] },
    { kind: "feature", id: 17, data: [1, 0, 0] },
    // trigger button 0 although its LogicalMin is 1; X enabled with Direction Enable set
    { kind: "out", id: 1, data: [3, 1, 0xff, 0xff, 0, 0, 0, 0, 255, 0, 0b101, 64, 0, 0, 0] },
    { kind: "out", id: 5, data: [3, 0, 0] },
    { kind: "out", id: 10, data: [3, 1, 1] }, // loop 1
  ]);
  assert.deepEqual(pxn.sleeps, [30, 20]);
  // another product of the same vendor gets the generic profile: no axis flag, loop 255, a 60 ms pause
  const other = await run(0x11ff, 0x1212);
  const set = other.log.find((l) => l.kind === "out" && l.id === 1);
  assert.deepEqual([set?.data[9], set?.data[10]], [0, 0b100]);
  assert.deepEqual(other.log.at(-1), { kind: "out", id: 10, data: [3, 1, 255] });
  assert.deepEqual(other.sleeps, [60]);
});
await test("duplicate Generic Desktop X/Y usages in Set Effect (1-bit Axes Enable + 8-bit Direction) do not collide", () => {
  const cols: HidCollectionLike[] = [
    {
      usagePage: 0x0f,
      usage: 0x92,
      outputReports: [
        {
          reportId: 1,
          items: [
            variable([pid(0x22)], 8, 1, 1, 40),
            selector(ET_LIST),
            variable([pid(0x50)], 16, 1, 0, 65535),
            variable([pid(0x52)], 8, 1, 0, 255),
            variable([X, Y], 1, 2, 0, 1), // 1-bit X, Y in Axes Enable
            variable([pid(0x56)], 1, 1, 0, 1), // Direction Enable
            padding(5),
            variable([X, Y], 8, 2, 0, 255), // 8-bit X, Y in Direction (same usages!)
          ],
        },
        { reportId: 5, items: [variable([pid(0x22)], 8, 1, 1, 40), variable([pid(0x70)], 16, 1, -10000, 10000)] },
        { reportId: 10, items: [variable([pid(0x22)], 8, 1, 1, 40), selector(OP_LIST), variable([pid(0x7c)], 8, 1, 0, 255)] },
      ],
    },
  ];
  const layout = asLayout(cols);
  // A profile that sets the X flag, so the 1-bit X (Axes Enable) and the 8-bit X (Direction) both get written
  const rep = buildSetEffectReport(layout.setEffect!, 2, PID.ET_CONSTANT_FORCE, { ...GENERIC_PID_PROFILE, axisFlags: "x" });
  // block 2, constant force, duration 0xFFFF, gain 255, Axes Enable X=1 Y=0 with Direction Enable set, Direction X=90° Y=0
  assert.deepEqual([...rep.data], [2, 1, 0xff, 0xff, 255, 0b101, 64, 0]);
});
await test("Set Condition: an unsigned coefficient (0..10000) starts at 0, not the midpoint", () => {
  const f = (bitOffset: number, min: number, max: number): PidFieldLayout => ({ bitOffset, bitSize: 16, min, max, signed: min < 0 });
  const cond: PidReportLayout = {
    reportId: 3,
    bitLength: 8 + 16 * 4,
    fields: {
      [PID.EFFECT_BLOCK_INDEX]: { bitOffset: 0, bitSize: 8, min: 1, max: 40, signed: false },
      [PID.CP_OFFSET]: f(8, 0, 10000),
      [PID.POSITIVE_COEFFICIENT]: f(24, 0, 10000),
      [PID.NEGATIVE_COEFFICIENT]: f(40, -10000, 10000),
      [PID.POSITIVE_SATURATION]: f(56, 0, 10000),
    },
    fieldList: [],
  };
  const off = conditionReportValues(cond, 2, 0, 1);
  assert.equal(off[PID.POSITIVE_COEFFICIENT], 0, "unsigned: 0 is the minimum");
  assert.equal(off[PID.NEGATIVE_COEFFICIENT], 0, "signed: 0 stays 0");
  assert.equal(off[PID.CP_OFFSET], 5000, "an unsigned centre offset keeps the midpoint");
  const half = conditionReportValues(cond, 2, 0.35, 1);
  assert.equal(half[PID.POSITIVE_COEFFICIENT], 3500);
  assert.equal(half[PID.NEGATIVE_COEFFICIENT], 3500);
});
await test("hardware Damper: its own block from Block Load, Set Effect + Set Condition 0 + start", async () => {
  const cols = damperCollections();
  const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
  dev.laterBlocks = [4];
  const res = await setupPidDevice(dev, { deps: new FakeClock().deps });
  assert.ok(res.ok);
  if (!res.ok) return;
  assert.equal(res.session.damperBlockIndex, 4);
  assert.ok(res.session.setDamper);
  assert.deepEqual(dev.log.slice(-4), [
    { kind: "feature", id: 17, data: [3, 0, 0] }, // create: damper
    { kind: "out", id: 1, data: [4, 3, 0xff, 0xff, 255, 0b100, 64, 0] }, // Set Effect for block 4, type damper
    { kind: "out", id: 3, data: [4, 0, 0, 0, 0, 0, 0, 0, 0x10, 0x27, 0x10, 0x27, 0, 0] }, // coefficient 0, full saturation
    { kind: "out", id: 10, data: [4, 1, 255] }, // started like the constant force
  ]);
});
await test("no hardware Damper on a guessed block: none without Create New Effect, none on the constant force's block", async () => {
  for (const [cols, blocks] of [
    [damperCollections({ noCreateNewEffect: true }), []],
    [damperCollections(), []], // Block Load hands out block 3 again
  ] as const) {
    const dev = new FakeHidDevice(cols, parsePidLayout(cols)?.blockLoad ?? null);
    dev.laterBlocks = [...blocks];
    const res = await setupPidDevice(dev, { deps: new FakeClock().deps });
    assert.ok(res.ok);
    if (!res.ok) return;
    assert.equal(res.session.setDamper, undefined);
    assert.equal(res.session.damperBlockIndex, null);
    assert.ok(!dev.log.some((l) => l.kind === "out" && (l.id === 3 || l.id === 11)), "no Set Condition, no block freed");
  }
});
await test("a damper setup that fails part-way frees its block and leaves the constant force running", async () => {
  const cols = damperCollections();
  const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
  dev.laterBlocks = [4];
  const send = dev.sendReport.bind(dev);
  dev.sendReport = async (id, data) => {
    if (id === 3) throw new Error("stalled");
    return send(id, data);
  };
  const res = await setupPidDevice(dev, { deps: new FakeClock().deps });
  assert.ok(res.ok);
  if (!res.ok) return;
  assert.equal(res.session.setDamper, undefined);
  assert.deepEqual(dev.log.at(-1), { kind: "out", id: 11, data: [4] });
  assert.ok(!dev.log.some((l) => l.kind === "out" && l.id === 10 && l.data[0] === 4), "damper never started");
});
await test("T150 under Windows: Block Load names block 0, so the force runs on block 0 and the damper on block 1", async () => {
  // The T150's PID reports as Chrome on Windows listed them in the issue's diagnostics (arrays shuffled; the last two
  // effect types were cut off there). Its block index fields run 0..255 and Block Load answered 01 00, then 01 01
  const P = pid;
  const types = [0x41, 0x40, 0x34, 0x33, 0x31, 0x32, 0x30, 0x26].map(P);
  const block8 = variable([P(0x22)], 8, 1, 0, 255);
  const block16 = variable([P(0x22)], 16, 1, 0, 255);
  const flag = (u: number) => variable([u], 1, 1, 0, 0);
  const cols: HidCollectionLike[] = [
    {
      usagePage: 0x01,
      usage: 0x04,
      inputReports: [{ reportId: 7, items: [variable([X], 16, 1, 0, 65535)] }],
      outputReports: [
        {
          reportId: 11, // Set Effect
          items: [
            block8,
            selector(types),
            variable([P(0x53)], 5, 1, 1, 8),
            flag(P(0x56)),
            flag(X),
            flag(Y),
            variable([P(0x50)], 16, 1, 0, 65534),
            variable([P(0x57)], 8, 1, 0, 255),
            variable([P(0x54)], 16, 1, 0, 65534),
            variable([ordinalUsage(1)], 16, 1, 0, -1),
            variable([ordinalUsage(2)], 16, 1, 0, -1),
            variable([P(0xa7)], 16, 1, 0, 65534),
            padding(392),
          ],
        },
        { reportId: 13, items: [block16, variable([P(0x70)], 8, 1, -127, 127), padding(480)] }, // Set Constant Force
        {
          reportId: 14, // Set Periodic
          items: [block16, variable([P(0x70)], 8, 1, 0, 127), variable([P(0x6f)], 8, 1, -127, 127), variable([P(0x71)], 8, 1, 0, 255), variable([P(0x72)], 16, 1, 0, 10000), padding(448)],
        },
        {
          reportId: 15, // Set Condition
          items: [
            block8,
            variable([P(0x23)], 8, 1, 0, 1),
            variable([P(0x61)], 8, 1, -100, 100),
            variable([P(0x62)], 8, 1, -100, 100),
            variable([P(0x60)], 16, 1, -500, 500),
            variable([P(0x65)], 16, 1, 0, 1000),
            variable([P(0x63)], 8, 1, 0, 100),
            variable([P(0x64)], 8, 1, 0, 100),
            padding(424),
          ],
        },
        { reportId: 67, items: [variable([P(0x7e)], 8, 1, 0, 128), padding(496)] }, // Device Gain
        { reportId: 81, items: [block8, selector([0x7a, 0x79, 0x7b].map(P)), variable([P(0x7c)], 8, 1, 0, 254), padding(480)] },
        { reportId: 82, items: [selector([0x9c, 0x9b, 0x98, 0x97, 0x99, 0x9a].map(P)), padding(496)] }, // Device Control
        { reportId: 88, items: [block8, padding(496)] }, // Block Free
      ],
      featureReports: [
        { reportId: 21, items: [selector(types), padding(176)] }, // Create New Effect
        { reportId: 22, items: [selector([0x8e, 0x8d, 0x8c].map(P)), block8, padding(168)] }, // PID Block Load
      ],
    },
  ];
  const layout = parsePidLayout(cols, pidUsageOrderFor({ vendorId: 0x044f, productId: 0xb677 }, "unordered"));
  assert.ok(layout);
  /**
   * A T150-like wheel: Block Load (Chrome's id byte first, Success = 1) answers for the creates so far. "zero": the
   * newest effect's block, counting from 0. "stale": the first read after a create still shows the earlier answer
   * (blocks counted from 1), a second read the new one
   */
  const t150 = (blocks: "zero" | "stale") => {
    const dev = new FakeHidDevice(cols, layout.blockLoad);
    let readsSinceCreate = 0;
    let creates = 0;
    const send = dev.sendFeatureReport.bind(dev);
    dev.sendFeatureReport = async (id, data) => {
      if (id === 21) {
        creates++;
        readsSinceCreate = 0;
      }
      return send(id, data);
    };
    dev.receiveFeatureReport = async (id) => {
      dev.reads.push({ id, at: dev.log.length });
      const index = blocks === "zero" ? creates - 1 : readsSinceCreate === 0 ? creates - 1 : creates;
      readsSinceCreate++;
      return new DataView(new Uint8Array([22, 1, index, ...new Array<number>(21).fill(0)]).buffer);
    };
    return dev;
  };
  const dev = t150("zero");
  const clock = new FakeClock();
  const res = await setupPidDevice(dev, { deps: clock.deps, layout });
  assert.ok(res.ok);
  if (!res.ok) return;
  assert.equal(res.session.blockIndex, 0, "the constant force on the block the wheel named");
  assert.equal(res.session.damperBlockIndex, 1);
  assert.equal(dev.reads.length, 3, "Block Load read twice for block 0, once for block 1");
  assert.ok(clock.sleeps.includes(20), "a pause before the second read");
  const head = (l: Logged) => [l.kind, l.id, ...l.data.slice(0, 6)];
  // The issue's trace, with the constant force on block 0 instead of 1 and the selectors in the driver's order
  assert.deepEqual(dev.log.map(head), [
    ["out", 82, 1, 0, 0, 0, 0, 0], // reset
    ["out", 82, 2, 0, 0, 0, 0, 0], // stop all
    ["out", 82, 3, 0, 0, 0, 0, 0], // enable actuators
    ["out", 67, 128, 0, 0, 0, 0, 0], // gain
    ["feature", 21, 1, 0, 0, 0, 0, 0], // create: constant force
    ["out", 11, 0, 1, 0x20, 0xff, 0xff, 0x40], // Set Effect, block 0
    ["out", 13, 0, 0, 0, 0, 0, 0], // zero force, block 0
    ["out", 81, 0, 2, 0xfe, 0, 0, 0], // start block 0
    ["feature", 21, 8, 0, 0, 0, 0, 0], // create: damper
    ["out", 11, 1, 8, 0x20, 0xff, 0xff, 0x40], // Set Effect, block 1
    ["out", 15, 1, 0, 0, 0, 0, 0], // Set Condition, block 1
    ["out", 81, 1, 2, 0xfe, 0, 0, 0], // start block 1
  ]);
  // ORDINAL_1 (bytes 8..9 of Set Effect report 11) must be 0x4000 (90° = +X), not left at 0x0000 because PID.DIRECTION (byte 5) came first
  const setEffectConst = dev.log.find((l) => l.kind === "out" && l.id === 11 && l.data[0] === 0);
  assert.ok(setEffectConst, "Set Effect for constant force logged");
  assert.deepEqual(setEffectConst.data.slice(8, 12), [0x00, 0x40, 0x00, 0x00], "ORDINAL_1 = 0x4000 (+X), ORDINAL_2 = 0");
  // The force stream goes to block 0
  dev.log.length = 0;
  res.session.writer.setForce(0.5, true);
  await settle();
  assert.deepEqual(dev.log.filter((l) => l.id === 13).map((l) => l.data.slice(0, 3)), [[0, 0, 64]]);
  // A wheel whose first answer is the earlier one: the second read names block 1 and the force goes there; the
  // damper's stale answer (block 1 again) is not taken
  const stale = t150("stale");
  const res2 = await setupPidDevice(stale, { deps: new FakeClock().deps, layout });
  assert.ok(res2.ok);
  if (!res2.ok) return;
  assert.equal(res2.session.blockIndex, 1);
  assert.equal(res2.session.damperBlockIndex, null);
});
await test("T150 / TMX under Windows: selectors in the driver's order, so setup enables the motor and starts both effects", async () => {
  // Every report of the T150 as Chrome 159 on Windows lists it in the issue's diagnostics (14 Dec 2026; the last two
  // effect types were cut off there), and the Block Load replies of its setup trace. The selector order is inferred
  // from these arrays being listed as the TS-PC's are, not measured on a T150
  const P = pid;
  const types = [0x41, 0x40, 0x34, 0x33, 0x31, 0x32, 0x30, 0x26].map(P);
  const block8 = variable([P(0x22)], 8, 1, 0, 255);
  const block16 = variable([P(0x22)], 16, 1, 0, 255);
  const flag = (u: number) => variable([u], 1, 1, 0, 0);
  const vendor = (id: number) => (0xff << 16) | id;
  const vendorBlock = (usage: number) => variable([usage], 8, 63, 0, 255);
  const ordinals = selector(Array.from({ length: 23 }, (_, i) => ordinalUsage(i + 1)));
  const cols: HidCollectionLike[] = [
    {
      usagePage: 0x01,
      usage: 0x04,
      inputReports: [{ reportId: 7, items: [variable([X], 16, 1, 0, 65535)] }],
      outputReports: [
        { reportId: 10, items: [variable([(0xff00 << 16) | 0x0a], 8, 14, 0, 255), padding(392)] },
        {
          reportId: 11,
          items: [
            block8,
            selector(types),
            variable([P(0x53)], 5, 1, 1, 8),
            flag(P(0x56)),
            flag(X),
            flag(Y),
            variable([P(0x50)], 16, 1, 0, 65534),
            variable([P(0x57)], 8, 1, 0, 255),
            variable([P(0x54)], 16, 1, 0, 65534),
            variable([ordinalUsage(1)], 16, 1, 0, -1),
            variable([ordinalUsage(2)], 16, 1, 0, -1),
            variable([P(0xa7)], 16, 1, 0, 65534),
            padding(392),
          ],
        },
        {
          reportId: 12,
          items: [block16, variable([P(0x5c)], 16, 1, 0, 10000), variable([P(0x5b)], 8, 1, 0, 127), variable([P(0x5e)], 16, 1, 0, 10000), variable([P(0x5d)], 8, 1, 0, 127), padding(440)],
        },
        { reportId: 13, items: [block16, variable([P(0x70)], 8, 1, -127, 127), padding(480)] },
        {
          reportId: 14,
          items: [block16, variable([P(0x70)], 8, 1, 0, 127), variable([P(0x6f)], 8, 1, -127, 127), variable([P(0x71)], 8, 1, 0, 255), variable([P(0x72)], 16, 1, 0, 10000), padding(448)],
        },
        {
          reportId: 15,
          items: [
            block8,
            variable([P(0x23)], 8, 1, 0, 1),
            variable([P(0x61)], 8, 1, -100, 100),
            variable([P(0x62)], 8, 1, -100, 100),
            variable([P(0x60)], 16, 1, -500, 500),
            variable([P(0x65)], 16, 1, 0, 1000),
            variable([P(0x63)], 8, 1, 0, 100),
            variable([P(0x64)], 8, 1, 0, 100),
            padding(424),
          ],
        },
        { reportId: 64, items: [selector(Array.from({ length: 17 }, (_, i) => vendor(0x311 + i))), variable([vendor(0x303)], 16, 1, 0, 65535), padding(480)] },
        { reportId: 66, items: [vendorBlock(vendor(0x309))] },
        { reportId: 67, items: [variable([P(0x7e)], 8, 1, 0, 128), padding(496)] },
        { reportId: 81, items: [block8, selector([0x7a, 0x79, 0x7b].map(P)), variable([P(0x7c)], 8, 1, 0, 254), padding(480)] },
        { reportId: 82, items: [selector([0x9c, 0x9b, 0x98, 0x97, 0x99, 0x9a].map(P)), padding(496)] },
        { reportId: 88, items: [block8, padding(496)] },
        { reportId: 89, items: [vendorBlock(vendor(0x30c))] },
        { reportId: 95, items: [vendorBlock(vendor(0x305))] },
        { reportId: 129, items: [variable([X], 8, 1, -127, 127), variable([Y], 8, 1, -127, 127), padding(488)] },
      ],
      featureReports: [
        // PID Pool, declared constant: the driver does not read it (the diagnostics say "MISSING")
        { reportId: 11, items: [...[variable([P(0x80)], 15, 1, 0, 32767), variable([P(0xa9)], 1, 1, 0, 0), variable([P(0x83)], 8, 1, 0, 255)].map((i) => ({ ...i, isConstant: true })), padding(160)] },
        { reportId: 21, items: [selector(types), padding(176)] },
        { reportId: 22, items: [selector([0x8e, 0x8d, 0x8c].map(P)), block8, padding(168)] },
        { reportId: 80, items: [block8, padding(176)] },
        { reportId: 239, items: [{ ...ordinals, reportCount: 23 }] },
        { reportId: 240, items: [{ ...ordinals, reportCount: 23 }] },
      ],
    },
  ];
  for (const productId of [0xb677, 0xb67f]) {
    const wheel = { vendorId: 0x044f, productId };
    assert.equal(pidUsageOrderFor(wheel, "descriptor"), "descriptor", "a browser that reads the descriptor keeps its order");
    const l = parsePidLayout(cols, pidUsageOrderFor(wheel, "unordered"));
    assert.ok(l);
    const op = field(l.effectOperation, PID.EFFECT_OPERATION);
    assert.deepEqual([PID.OP_EFFECT_STOP, PID.OP_EFFECT_START, P(0x7a)].map((u) => selectorValue(op, u)), [1, 2, 3], "Stop, Start, Start Solo");
    const dc = field(l.deviceControl!, PID.DEVICE_CONTROL);
    assert.deepEqual([0x9a, 0x99, 0x97, 0x98, 0x9b, 0x9c].map((u) => selectorValue(dc, P(u))), [1, 2, 3, 4, 5, 6], "Reset, Stop All, Enable, Disable, Pause, Continue");
  }

  // Through setup, the force stream and teardown as Chrome on Windows runs them: the driver parses the layout itself
  const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36" },
    configurable: true,
    writable: true,
  });
  try {
    for (const productId of [0xb677, 0xb67f]) {
      const dev = new FakeHidDevice(cols);
      dev.vendorId = 0x044f;
      dev.productId = productId;
      // As the trace read them: block 0, then "Full, block 255" from the second read of it, then block 1
      const replies = [
        [1, 0],
        [2, 0xff],
        [1, 1],
      ];
      dev.receiveFeatureReport = async (id) => {
        dev.reads.push({ id, at: dev.log.length });
        const [status, block] = replies.shift() ?? [3, 0];
        return new DataView(new Uint8Array([22, status!, block!, ...new Array<number>(21).fill(0)]).buffer);
      };
      const res = await setupPidDevice(dev, { deps: new FakeClock().deps });
      assert.ok(res.ok);
      if (!res.ok) return;
      assert.deepEqual([res.session.blockIndex, res.session.damperBlockIndex], [0, 1]);
      const out = (id: number) => dev.log.filter((x) => x.kind === "out" && x.id === id);
      assert.deepEqual(out(82).map((x) => x.data[0]), [0x01, 0x02, 0x03], "setup: Reset, Stop All, Enable Actuators");
      assert.deepEqual(out(11).map((x) => x.data.slice(0, 3)), [[0, 0x01, 0x40], [1, 0x08, 0x40]], "Constant Force, Damper, X alone");
      assert.deepEqual(out(81).map((x) => x.data.slice(0, 2)), [[0, 0x02], [1, 0x02]], "Start (0x02) for both blocks, not Stop (0x01)");
      assert.match(describeHidDevice(dev), /PID profile: Thrustmaster\s+Selector order: Thrustmaster Windows driver's/);
      dev.log.length = 0;
      res.session.writer.setForce(0.5, true);
      await settle();
      assert.deepEqual(out(13).map((x) => x.data.slice(0, 3)), [[0, 0, 64]], "16-bit block index, 8-bit magnitude");
      dev.log.length = 0;
      await teardownPidSession(res.session);
      assert.deepEqual(out(81).map((x) => x.data.slice(0, 2)), [[0, 0x01], [1, 0x01]], "teardown: Stop (0x01) for both blocks");
      assert.deepEqual(out(82).map((x) => x.data[0]), [0x02, 0x04], "teardown: Stop All, Disable Actuators");
    }
  } finally {
    if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
});
await test("block 0 stays no block where the index field starts at 1, or Block Load gives no Success", async () => {
  const reply = (bytes: number[]) => async () => new DataView(new Uint8Array(bytes).buffer);
  // pidCollections: Block Load = index (1..40), status, byte count
  const cols = pidCollections();
  const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
  dev.receiveFeatureReport = reply([0, 1, 0, 0]);
  const res = await setupPidDevice(dev, { deps: new FakeClock().deps });
  assert.ok(res.ok);
  if (res.ok) assert.equal(res.session.blockIndex, 1, "1..40: a 0 names no block, block 1 is guessed");
  // A 0..255 index with the status left blank (0, no usage) is a blank report, not block 0
  const zeroBased = pidCollections();
  const node = zeroBased[1] as HidCollectionLike & { featureReports: { reportId: number; items: HidReportItemLike[] }[] };
  node.featureReports[1] = { reportId: 18, items: [variable([pid(0x22)], 8, 1, 0, 255), selector(BL_LIST), variable([pid(0xad)], 16, 1, 0, 65535)] };
  const blank = new FakeHidDevice(zeroBased, asLayout(zeroBased).blockLoad);
  blank.receiveFeatureReport = reply([0, 0, 0, 0]);
  const res2 = await setupPidDevice(blank, { deps: new FakeClock().deps });
  assert.ok(res2.ok);
  if (res2.ok) assert.equal(res2.session.blockIndex, 1, "blank Block Load: block 1 is guessed");
});

async function ready() {
  const cols = pidCollections();
  const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
  const clock = new FakeClock();
  const res = await setupPidDevice(dev, { deps: clock.deps });
  assert.ok(res.ok);
  if (!res.ok) throw new Error("setup failed");
  dev.log.length = 0;
  clock.advance(10);
  return { dev, clock, writer: res.session.writer, session: res.session };
}
/** Signed 16-bit magnitude of a Set Constant Force write */
const mag = (w: Logged | undefined) => {
  assert.ok(w);
  const v = (w.data[1] as number) | ((w.data[2] as number) << 8);
  return v >= 0x8000 ? v - 0x10000 : v;
};

await test("first write goes out at once, scaled to the logical range", async () => {
  const { dev, writer } = await ready();
  writer.setForce(0.5);
  await flush();
  assert.equal(dev.forceWrites.length, 1);
  assert.equal(mag(dev.forceWrites[0]), 5000);
});
await test("only one write in flight: intermediate values are dropped, the latest wins", async () => {
  const { dev, clock, writer } = await ready();
  dev.hold = true;
  writer.setForce(0.1);
  writer.setForce(0.2);
  writer.setForce(0.3);
  writer.setForce(0.4);
  await flush();
  assert.equal(dev.forceWrites.length, 1, "second write waits for the first");
  assert.equal(mag(dev.forceWrites[0]), 1000);
  dev.hold = false;
  dev.release();
  await flush();
  assert.equal(dev.forceWrites.length, 1, "2 ms spacing not elapsed yet");
  assert.equal(clock.timers.length, 1);
  assert.ok(clock.timers[0] && clock.timers[0].ms <= 2 && clock.timers[0].ms > 0);
  clock.advance(2);
  await flush();
  assert.equal(dev.forceWrites.length, 2);
  assert.equal(mag(dev.forceWrites[1]), 4000, "latest value, 0.2 and 0.3 never sent");
});
await test("at least 2 ms between writes", async () => {
  const { dev, clock, writer } = await ready();
  writer.setForce(0.1);
  await flush();
  writer.setForce(0.2); // same instant
  await flush();
  assert.equal(dev.forceWrites.length, 1);
  clock.advance(1);
  await flush();
  assert.equal(dev.forceWrites.length, 1, "1 ms is too soon");
  clock.advance(1);
  await flush();
  assert.equal(dev.forceWrites.length, 2);
  assert.equal(mag(dev.forceWrites[1]), 2000);
});
await test("changes below 1/1000 of the range are skipped; larger ones go out", async () => {
  const { dev, clock, writer } = await ready();
  writer.setForce(0.4);
  await flush();
  clock.advance(5);
  writer.setForce(0.4005); // +5 of 20000
  writer.setForce(0.3995);
  await flush();
  assert.equal(dev.forceWrites.length, 1);
  writer.setForce(0.401); // +10... still below 20
  await flush();
  assert.equal(dev.forceWrites.length, 1);
  writer.setForce(0.403); // +30
  await flush();
  assert.equal(dev.forceWrites.length, 2);
  assert.equal(mag(dev.forceWrites[1]), 4030);
});
await test("a small value dropped by the threshold cancels an older queued one", async () => {
  const { dev, clock, writer } = await ready();
  writer.setForce(0.5);
  await flush();
  writer.setForce(0.9); // queued behind the 2 ms spacing
  writer.setForce(0.5004); // back to (almost) what the wheel holds
  clock.advance(5);
  await flush();
  assert.equal(dev.forceWrites.length, 1);
});
await test(`an unchanged force is written again after ${FORCE_KEEPALIVE_MS} ms (keepalive), not before`, async () => {
  const { dev, clock, writer } = await ready();
  writer.setForce(0.4);
  await flush();
  const n = dev.forceWrites.length;
  for (let t = 0; t < FORCE_KEEPALIVE_MS - 20; t += 10) {
    clock.advance(10);
    writer.setForce(0.4);
    writer.setForce(0.40002); // inside the dead band
    await flush();
  }
  assert.equal(dev.forceWrites.length, n, "no resend inside the keepalive window");
  clock.advance(30);
  writer.setForce(0.4);
  await flush();
  assert.equal(dev.forceWrites.length, n + 1, "resent once the window has passed");
  assert.equal(mag(dev.forceWrites.at(-1)), 4000);
});
await test("going to zero is never swallowed by the threshold", async () => {
  const { dev, clock, writer } = await ready();
  writer.setForce(0.001); // raw 10, within threshold of... first write always goes
  await flush();
  clock.advance(5);
  writer.setForce(0);
  await flush();
  assert.equal(dev.forceWrites.length, 2);
  assert.equal(mag(dev.forceWrites[1]), 0);
});
await test("stop(): urgent zero skips the spacing and the older queued value", async () => {
  const dev = wheel();
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([dev]).api, clock.deps);
  await ffb.connect();
  dev.log.length = 0;
  dev.hold = true;
  ffb.setForce(0.6);
  await flush();
  ffb.setForce(0.7); // queued behind the write in flight
  ffb.stop();
  dev.hold = false;
  dev.release();
  await flush();
  assert.equal(dev.forceWrites.length, 2);
  assert.equal(mag(dev.forceWrites[0]), 6000);
  assert.equal(mag(dev.forceWrites[1]), 0, "zero sent right after the write in flight, 0.7 dropped");
  assert.ok(!clock.timers.some((t) => t.ms <= 2), "no spacing timer was needed");
});
await test("3 failing writes in a row are fatal and stop further writing", async () => {
  const cols = pidCollections();
  const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
  const clock = new FakeClock();
  const events: [string, boolean][] = [];
  const res = await setupPidDevice(dev, { deps: clock.deps, onFail: (m, f) => events.push([m, f]) });
  assert.ok(res.ok);
  if (!res.ok) return;
  dev.log.length = 0;
  dev.failSends = true;
  for (let i = 1; i <= 5; i++) {
    res.session.writer.setForce(i / 10);
    await flush();
    clock.advance(5);
    await flush();
  }
  assert.deepEqual(events, [
    ["device vanished", false],
    ["device vanished", false],
    ["device vanished", true],
  ]);
  assert.equal(dev.forceWrites.length, 3);
});
await test("ForceWriter alone: zero threshold edge, 8-bit steps always pass", async () => {
  const f: PidFieldLayout = { bitOffset: 0, bitSize: 8, min: 0, max: 255, signed: false };
  const sent: number[] = [];
  const clock = new FakeClock();
  const w = new ForceWriter(f, async (raw) => void sent.push(raw), clock.deps);
  w.setForce(0.5);
  await flush();
  clock.advance(3);
  w.setForce(0.5 + 1 / 255); // one raw step is above 255/1000
  await flush();
  assert.deepEqual(sent, [191, 192]);
});

async function damperDriver() {
  const cols = damperCollections();
  const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
  dev.laterBlocks = [4];
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([dev]).api, clock.deps);
  assert.ok(await ffb.connect());
  assert.equal(ffb.hasHardwareDamper(), true);
  dev.log.length = 0;
  clock.advance(10);
  return { dev, clock, ffb };
}
/** Coefficient of a Set Condition write, -10000..10000 */
const coeff = (w: Logged | undefined) => {
  assert.ok(w);
  const v = (w.data[4] as number) | ((w.data[5] as number) << 8);
  return v >= 0x8000 ? v - 0x10000 : v;
};
const conditions = (dev: FakeHidDevice) => dev.log.filter((l) => l.kind === "out" && l.id === 3);

await test("setDamper: changes under 0.025 are skipped, larger ones go out", async () => {
  const { dev, clock, ffb } = await damperDriver();
  ffb.setDamper(0.01);
  await flush();
  assert.equal(conditions(dev).length, 0);
  ffb.setDamper(0.5);
  await flush();
  clock.advance(5);
  ffb.setDamper(0.51);
  await flush();
  assert.equal(conditions(dev).length, 1);
  assert.equal(coeff(conditions(dev)[0]), 5000);
});
await test("damper and force share one write in flight and take turns", async () => {
  const { dev, clock, ffb } = await damperDriver();
  dev.hold = true;
  ffb.setForce(0.5);
  ffb.setDamper(0.5);
  ffb.setForce(0.6);
  await flush();
  assert.equal(dev.log.length, 1, "the damper waits for the force write in flight");
  dev.hold = false;
  dev.release();
  await flush();
  clock.advance(2);
  await flush();
  clock.advance(2);
  await flush();
  assert.deepEqual(
    dev.log.map((l) => l.id),
    [5, 3, 5],
    "force, then the damper, then the newer force"
  );
});
await test("stop() zeroes the hardware damper with the force", async () => {
  const { dev, clock, ffb } = await damperDriver();
  ffb.setForce(0.5);
  ffb.setDamper(0.5);
  await flush();
  clock.advance(5);
  await flush();
  ffb.stop();
  await flush();
  await flush();
  assert.equal(coeff(conditions(dev).at(-1)), 0);
  assert.equal(mag(dev.forceWrites.at(-1)), 0);
});
await test(`no setForce / setDamper call for ${IDLE_ZERO_MS} ms: the driver zeroes force and damper itself`, async () => {
  const { dev, clock, ffb } = await damperDriver();
  for (let i = 0; i < 5; i++) {
    ffb.setForce(0.4 + i / 100);
    ffb.setDamper(0.5);
    await flush();
    clock.advance(100); // the app still calls every 100 ms: nothing is zeroed
    await flush();
  }
  assert.ok(dev.forceWrites.every((w) => mag(w) !== 0));
  clock.advance(IDLE_ZERO_MS - 100 - 1);
  await flush();
  assert.ok(dev.forceWrites.every((w) => mag(w) !== 0), "not before the interval");
  clock.advance(1);
  await flush();
  await flush();
  assert.equal(mag(dev.forceWrites.at(-1)), 0);
  assert.equal(coeff(conditions(dev).at(-1)), 0);
});
await test("failed damper writes count toward the fatal limit", async () => {
  const { dev, clock, ffb } = await damperDriver();
  dev.failSends = true;
  for (let i = 0; i < 3; i++) {
    ffb.setDamper(i % 2 === 0 ? 0.6 : 0.3);
    await flush();
    clock.advance(10);
    await flush();
  }
  assert.equal(ffb.status.state, "error");
  assert.match(ffb.status.message ?? "", /Force feedback stopped/);
});
await test("the force keepalive counts the force's own writes: a busy damper stream does not hold it off", async () => {
  const { dev, clock, ffb } = await damperDriver();
  ffb.setForce(0.4);
  await flush();
  const n = dev.forceWrites.length;
  for (let t = 0; t < FORCE_KEEPALIVE_MS + 20; t += 10) {
    clock.advance(10);
    ffb.setDamper(t % 20 === 0 ? 0.2 : 0.8); // a damper write every 10 ms
    ffb.setForce(0.4);
    await flush();
  }
  assert.ok(conditions(dev).length > 10, "the damper kept writing");
  assert.equal(dev.forceWrites.length, n + 1, "the unchanged force went out once more");
  assert.equal(mag(dev.forceWrites.at(-1)), 4000);
});
await test("the keepalive is the force's alone: an unchanged damper coefficient is not resent", async () => {
  const { dev, clock, ffb } = await damperDriver();
  ffb.setDamper(0.5);
  await flush();
  assert.equal(conditions(dev).length, 1);
  clock.advance(FORCE_KEEPALIVE_MS + 20); // still inside the idle backstop
  ffb.setDamper(0.5);
  await flush();
  clock.advance(5);
  await flush();
  assert.equal(conditions(dev).length, 1);
});
await test("emergencyStop(): the hardware damper is zeroed with the force, before Stop All", async () => {
  const { dev, clock, ffb } = await damperDriver();
  ffb.setForce(0.5);
  ffb.setDamper(0.6);
  await flush();
  clock.advance(5);
  await flush();
  assert.equal(coeff(conditions(dev).at(-1)), 6000);
  dev.log.length = 0;
  ffb.emergencyStop();
  assert.deepEqual(dev.log, [
    { kind: "out", id: 5, data: [3, 0, 0] },
    { kind: "out", id: 3, data: [4, 0, 0, 0, 0, 0, 0, 0, 0x10, 0x27, 0x10, 0x27, 0, 0] }, // damper block 4, coefficient 0
    { kind: "out", id: 12, data: [3] },
  ]);
});
await test("dispose(): the damper block is stopped and freed with the constant force", async () => {
  const { dev, ffb } = await damperDriver();
  await ffb.dispose();
  assert.deepEqual(dev.log, [
    { kind: "out", id: 5, data: [3, 0, 0] },
    { kind: "out", id: 10, data: [3, 3, 0] },
    { kind: "out", id: 10, data: [4, 3, 0] }, // damper stopped
    { kind: "out", id: 11, data: [3] },
    { kind: "out", id: 11, data: [4] }, // damper freed
    { kind: "out", id: 12, data: [3] },
    { kind: "out", id: 12, data: [2] },
  ]);
});

/** Constant force, spring, damper, inertia, friction: every condition type the driver knows */
const allConditionCols = () => damperCollections({ types: [0x26, 0x40, 0x41, 0x42, 0x43] });
const creates = (dev: FakeHidDevice) => dev.log.filter((l) => l.kind === "feature" && l.id === 17);
/** Positive saturation of a Set Condition write, 0..10000 */
const saturation = (w: Logged) => (w.data[8] as number) | ((w.data[9] as number) << 8);

await test("a wheel offering friction and inertia: set up as before (constant force + damper) until they are asked for", async () => {
  const cols = allConditionCols();
  assert.deepEqual(asLayout(cols).conditions, ["damper", "friction", "inertia"]);
  const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
  dev.laterBlocks = [4, 5, 6];
  const ffb = new WheelDriver(fakeHid([dev]).api, new FakeClock().deps);
  await ffb.connect();
  assert.equal(creates(dev).length, 2, "Create New Effect for the constant force and the damper only");
  assert.equal(ffb.offersCondition("friction"), true);
  assert.equal(ffb.hasHardwareCondition("friction"), false);
  assert.equal(ffb.hasHardwareCondition("inertia"), false);
  // The same traffic a damper-only wheel gets
  const plainCols = damperCollections();
  const plain = new FakeHidDevice(plainCols, asLayout(plainCols).blockLoad);
  plain.laterBlocks = [4, 5, 6];
  await new WheelDriver(fakeHid([plain]).api, new FakeClock().deps).connect();
  const strip = (d: FakeHidDevice) => d.log.map((l) => `${l.kind}:${l.id}:${l.kind === "feature" && l.id === 17 ? "" : l.data.join(",")}`);
  assert.deepEqual(strip(dev), strip(plain));
});
await test("friction and inertia asked for: own blocks, saturation 30 %, their own streams; stop, emergency stop and dispose cover them", async () => {
  const cols = allConditionCols();
  const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
  dev.laterBlocks = [4, 5, 6];
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([dev], [dev]).api, clock.deps);
  ffb.setWantedConditions({ friction: true, inertia: true });
  await ffb.connect();
  assert.equal(creates(dev).length, 4);
  assert.equal(ffb.hasHardwareCondition("friction"), true);
  assert.equal(ffb.hasHardwareCondition("inertia"), true);
  const setup = conditions(dev);
  assert.deepEqual(setup.map((w) => w.data[0]), [4, 5, 6], "damper, friction, inertia each on their own block");
  assert.deepEqual(setup.map(saturation), [10000, 3000, 3000]);
  assert.ok(setup.every((w) => coeff(w) === 0), "all start at coefficient 0");
  dev.log.length = 0;
  clock.advance(10);
  ffb.setCondition("friction", 0.5);
  await flush();
  clock.advance(5);
  await flush();
  ffb.setCondition("inertia", 1);
  await flush();
  clock.advance(5);
  await flush();
  const live = conditions(dev);
  // The coefficient is scaled by the 30 % cap too: 0.5 → 0.15, 1 → 0.3
  assert.deepEqual(live.map((w) => [w.data[0], coeff(w), saturation(w)]), [[5, 1500, 3000], [6, 3000, 3000]]);
  dev.log.length = 0;
  ffb.stop();
  await settle();
  clock.advance(10);
  await settle();
  const zeroed = new Set(conditions(dev).filter((w) => coeff(w) === 0).map((w) => w.data[0]));
  assert.ok(zeroed.has(5) && zeroed.has(6), "stop() zeroes friction and inertia");
  ffb.setCondition("friction", 0.5);
  await flush();
  clock.advance(5);
  await flush();
  dev.log.length = 0;
  ffb.emergencyStop();
  const em = conditions(dev);
  assert.deepEqual(em.map((w) => [w.data[0], coeff(w)]), [[4, 0], [5, 0], [6, 0]], "emergency stop zeroes every condition");
  dev.laterBlocks = [7, 8, 9, 10];
  assert.equal(await ffb.resume(), "Fake DD Base");
  assert.equal(ffb.hasHardwareCondition("inertia"), true, "set up again with what was asked for");
  dev.log.length = 0;
  await ffb.dispose();
  const ops = dev.log.filter((l) => l.kind === "out" && l.id === 10).map((l) => l.data[0]);
  const frees = dev.log.filter((l) => l.kind === "out" && l.id === 11).map((l) => l.data[0]);
  assert.equal(ops.length, 4, "stop for the constant force and each condition");
  assert.equal(frees.length, 4, "every block freed");
});
await test("friction switched on while the wheel runs sets it up again with friction; switching it off does not", async () => {
  const cols = allConditionCols();
  const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
  dev.laterBlocks = [4, 5, 6, 7, 8, 9];
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([dev], [dev]).api, clock.deps);
  await ffb.connect();
  assert.equal(ffb.hasHardwareCondition("friction"), false);
  const seen: boolean[] = [];
  ffb.subscribe(() => seen.push(ffb.offersCondition("friction")));
  ffb.setWantedConditions({ friction: true });
  await settle();
  assert.ok(seen.length > 0 && seen.every(Boolean), "the friction setting stays offered through the new setup");
  assert.equal(ffb.status.state, "ready");
  assert.equal(ffb.hasHardwareCondition("friction"), true);
  assert.equal(ffb.hasHardwareCondition("inertia"), false);
  const before = creates(dev).length;
  ffb.setWantedConditions({ friction: false });
  await settle();
  assert.equal(creates(dev).length, before, "no new setup to drop it: it stays at the coefficient the page sends (0)");
  ffb.setWantedConditions({ friction: true });
  await settle();
  assert.equal(creates(dev).length, before, "already running: no new setup");
});
await test("a wheel without friction / inertia ignores the request: no new setup, no stream", async () => {
  const cols = damperCollections();
  const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
  dev.laterBlocks = [4];
  const ffb = new WheelDriver(fakeHid([dev], [dev]).api, new FakeClock().deps);
  await ffb.connect();
  const before = dev.log.length;
  ffb.setWantedConditions({ friction: true, inertia: true });
  await settle();
  ffb.setCondition("friction", 1);
  await settle();
  assert.equal(dev.log.length, before);
  assert.equal(ffb.offersCondition("friction"), false);
});

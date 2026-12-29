// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** Thrustmaster wheels, the picker and the writer timeout */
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

/**
 * The Thrustmaster commands as bytes, written by hand and not from the driver. Protocol facts from hid-tmff2 and its
 * captures of the Windows driver. Every command is output report 0x60 with 63 data bytes (31 in PS4 mode), zero-padded
 */
const TM = {
  /** Gain: 02, then the high byte of 0xffff */
  gain: [0x02, 0xff],
  /** Rotation: 08 11, then degrees x 0x3c little-endian. 540 = 0x7e90, 1080 = 0xfd20, 900 = 0xd2f0, 140 = 0x20d0 */
  range540: [0x08, 0x11, 0x90, 0x7e],
  range1080: [0x08, 0x11, 0x20, 0xfd],
  range900: [0x08, 0x11, 0xf0, 0xd2],
  range140: [0x08, 0x11, 0xd0, 0x20],
  /** Open and close */
  open: [0x01, 0x05],
  close: [0x01, 0x00],
  /** The T248 family: open is 01 04 then 01 05, close is 01 05 then 01 00 */
  open04: [0x01, 0x04],
  /**
   * Load a constant force: effect slot 0 (id byte 1), level 0, no envelope, infinite: 00 01 6a, level 00 00, eight
   * envelope bytes, 00, then 4f, duration ff ff, 00 00, offset 00 00, 00, ff ff
   */
  upload0: [0x00, 0x01, 0x6a, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0x00, 0x4f, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xff],
  /** Play once: 00 01 89 41 01 00 */
  play: [0x00, 0x01, 0x89, 0x41, 0x01, 0x00],
  /** Stop: 00 01 89 00 */
  stop: [0x00, 0x01, 0x89, 0x00],
  /**
   * Change the level: 00 01 6a, level (little-endian, signed), eight envelope bytes, 00 45, ff ff, 00 00.
   * +16381 = 3f fd (the Windows driver's top), −16381 = c0 03, 8191 = 1f ff
   */
  update: (lo: number, hi: number) => [0x00, 0x01, 0x6a, lo, hi, 0, 0, 0, 0, 0, 0, 0, 0, 0x00, 0x45, 0xff, 0xff, 0x00, 0x00],
  /** The T248 family's seven setup packets; the first byte of each is the report id */
  burst: [
    [0x42, 0x01],
    [0x0a, 0x04, 0x90, 0x03],
    [0x0a, 0x04, 0x00, 0x0c],
    [0x0a, 0x04, 0x12, 0x10],
    [0x0a, 0x04, 0x00, 0x06],
    [0x0a, 0x04, 0x00, 0x0e],
    [0x0a, 0x04, 0x00, 0x0e, 0x01],
  ],
  /** Time (ms) between updates of a playing effect */
  spacingMs: 8,
};
/** A report as written: id, then its data zero-padded to `len` */
const tmOut = (bytes: readonly number[], len = 63, id = 0x60) => [id, ...bytes, ...new Array<number>(len - bytes.length).fill(0)];
const tmBurst = (packet: readonly number[]) => tmOut(packet.slice(1), 63, packet[0]);
/**
 * A base's HID interface as its own descriptor gives it: input report 7, and the vendor output report 0x0a of 63
 * bytes (a T300RS lists report 0x0a, not 0x60); PS4 mode: report 5, 31 bytes
 */
const thrustmaster = (productId: number, name: string, outBytes = 63, outId = 0x0a) => {
  const dev = new FakeHidDevice([
    {
      usagePage: 0x01,
      usage: 0x04,
      inputReports: [{ reportId: 7, items: [variable([X], 16, 1, 0, 65535)] }],
      outputReports: [{ reportId: outId, items: [variable([(0xff00 << 16) | outId], 8, outBytes, 0, 255)] }],
    },
  ]);
  dev.vendorId = 0x044f;
  dev.productId = productId;
  dev.productName = name;
  return dev;
};
const tmWrites = (dev: FakeHidDevice) => dev.log.map((l) => (l.kind === "out" ? [l.id, ...l.data] : ["feature", l.id]));

await test("T300RS: connect = gain, range, open, then the constant force loaded at 0 and started, all as report 0x60", async () => {
  const t300 = thrustmaster(0xb66e, "Thrustmaster T300RS Racing wheel");
  const ffb = new WheelDriver(fakeHid([t300]).api, new FakeClock().deps);
  ffb.setRotationDeg(540);
  assert.equal(await ffb.connect(), "Thrustmaster T300RS Racing wheel");
  assert.equal(ffb.status.state, "ready");
  assert.deepEqual(tmWrites(t300), [TM.gain, TM.range540, TM.open, TM.upload0, TM.play].map((c) => tmOut(c)));
  assert.equal(ffb.hasHardwareDamper(), false);
  assert.equal(ffb.hasRevLeds(), false);
  assert.equal(ffb.hasHardwareCondition("friction"), false);
});
await test("T300RS: force bytes are the level change command, + force is + level, each write holds the writer 8 ms", async () => {
  const t300 = thrustmaster(0xb66e, "T300RS");
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([t300]).api, clock.deps);
  await ffb.connect();
  t300.log.length = 0;
  clock.sleeps.length = 0;
  for (const f of [1, -1, 0.5, 0]) {
    ffb.setForce(f);
    await flush();
    clock.advance(10);
    await flush();
  }
  assert.deepEqual(tmWrites(t300), [
    tmOut(TM.update(0xfd, 0x3f)),
    tmOut(TM.update(0x03, 0xc0)),
    tmOut(TM.update(0xff, 0x1f)),
    tmOut(TM.update(0x00, 0x00)),
  ]);
  assert.deepEqual(clock.sleeps, [TM.spacingMs, TM.spacingMs, TM.spacingMs, TM.spacingMs]);
  ffb.setForce(1);
  await flush();
  clock.advance(10);
  await flush();
  t300.log.length = 0;
  ffb.stop();
  await flush();
  assert.deepEqual(tmWrites(t300), [tmOut(TM.update(0x00, 0x00))], "stop() zeroes the level at once");
});
await test("T248: the setup packets, gain, range clamped to 900, the two-step open, load, start", async () => {
  const t248 = thrustmaster(0xb696, "Thrustmaster T248");
  const ffb = new WheelDriver(fakeHid([t248]).api, new FakeClock().deps);
  ffb.setRotationDeg(1080); // past the T248's 900: clamped
  assert.equal(await ffb.connect(), "Thrustmaster T248");
  assert.deepEqual(tmWrites(t248), [
    ...TM.burst.map(tmBurst),
    ...[TM.gain, TM.range900, TM.open04, TM.open, TM.upload0, TM.play].map((c) => tmOut(c)),
  ]);
});
await test("TX: a range change while running is clamped (140..900) and sent; dispose puts 900° back and closes in two steps", async () => {
  const tx = thrustmaster(0xb669, "Thrustmaster TX");
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([tx]).api, clock.deps);
  await ffb.connect();
  assert.ok(!tmWrites(tx).some((w) => w[1] === 0x08), "no range at connect without a rotation setting");
  tx.log.length = 0;
  ffb.setRotationDeg(100);
  await flush();
  clock.advance(10);
  await flush();
  ffb.setRotationDeg(Number.NaN);
  await flush();
  clock.advance(10);
  await flush();
  assert.deepEqual(tmWrites(tx), [tmOut(TM.range140)]);
  tx.log.length = 0;
  await ffb.dispose();
  assert.deepEqual(
    tmWrites(tx),
    [TM.update(0x00, 0x00), TM.stop, TM.range900, TM.open, TM.close].map((c) => tmOut(c)),
    "level 0, stop, full range, then the T248 close (01 05, 01 00)"
  );
  assert.equal(tx.opened, false);
});
await test("T300RS teardown: level 0, stop, 1080° back only when it was changed, close", async () => {
  const t300 = thrustmaster(0xb66e, "T300RS");
  const ffb = new WheelDriver(fakeHid([t300]).api, new FakeClock().deps);
  ffb.setRotationDeg(540);
  await ffb.connect();
  t300.log.length = 0;
  await ffb.dispose();
  assert.deepEqual(tmWrites(t300), [TM.update(0x00, 0x00), TM.stop, TM.range1080, TM.close].map((c) => tmOut(c)));
  assert.equal(t300.opened, false);
  const t300b = thrustmaster(0xb66e, "T300RS");
  const plain = new WheelDriver(fakeHid([t300b]).api, new FakeClock().deps);
  await plain.connect();
  t300b.log.length = 0;
  await plain.dispose();
  assert.deepEqual(tmWrites(t300b), [TM.update(0x00, 0x00), TM.stop, TM.close].map((c) => tmOut(c)));
});
await test("T300RS emergency stop: the release commands go out at once, and a queued force never after them", async () => {
  const t300 = thrustmaster(0xb66e, "T300RS");
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([t300]).api, clock.deps);
  ffb.setRotationDeg(540);
  await ffb.connect();
  t300.log.length = 0;
  t300.hold = true;
  ffb.setForce(1); // in flight
  ffb.setForce(-1); // queued behind it
  ffb.emergencyStop();
  assert.deepEqual(tmWrites(t300), [
    tmOut(TM.update(0xfd, 0x3f)),
    ...[TM.update(0x00, 0x00), TM.stop, TM.range1080, TM.close].map((c) => tmOut(c)),
  ]);
  t300.release();
  await settle();
  clock.advance(20);
  await settle();
  t300.release();
  await settle();
  assert.equal(t300.log.length, 5, "nothing after the release commands");
  assert.equal(ffb.status.state, "idle");
});
await test("T300RS in PS4 mode (b66d): every command is 31 bytes", async () => {
  const ps4 = thrustmaster(0xb66d, "T300RS PS4", 31, 5);
  const ffb = new WheelDriver(fakeHid([ps4]).api, new FakeClock().deps);
  assert.equal(await ffb.connect(), "T300RS PS4");
  assert.deepEqual(tmWrites(ps4), [TM.gain, TM.open, TM.upload0, TM.play].map((c) => tmOut(c, 31)));
});
await test("T150, TMX, T500RS and other Thrustmaster ids with no command-set model or HID PID are refused and never opened", async () => {
  for (const [productId, name, message] of [
    [0xb677, "T150", /HID PID force-feedback reports, and this interface shows none/],
    [0xb67f, "TMX", /HID PID force-feedback reports, and this interface shows none/],
    [0xb65e, "T500RS", /Only the Thrustmaster .* web page/],
    [0xb668, "Thrustmaster device", /Only the Thrustmaster .* web page/],
  ] as const) {
    const dev = thrustmaster(productId, name);
    const ffb = new WheelDriver(fakeHid([dev]).api, new FakeClock().deps);
    assert.equal(await ffb.connect(), null, name);
    assert.equal(ffb.status.state, "unsupported", name);
    assert.match(ffb.status.message ?? "", message, name);
    assert.equal(dev.opened, false, name);
    assert.equal(dev.log.length, 0, name);
  }
});
await test("a T150 or TMX that shows a HID PID collection is driven by the HID PID driver", async () => {
  for (const [productId, name] of [
    [0xb677, "B677"],
    [0xb67f, "B67F"],
  ] as const) {
    const cols = pidCollections();
    const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
    dev.vendorId = 0x044f;
    dev.productId = productId;
    dev.productName = name;
    const ffb = new WheelDriver(fakeHid([dev]).api, new FakeClock().deps);
    assert.equal(await ffb.connect(), name, `${name} connect`);
    assert.equal(ffb.status.state, "ready", `${name} status`);
    assert.equal(dev.opened, true, `${name} opened`);
    assert.ok(dev.log.some((l) => l.kind === "out" && l.id === 10 && l.data[1] === 1), `${name} constant force started`);
    assert.doesNotMatch(describeHidDevice(dev), /Refused \(HID PID/, `${name} diagnostics`);
    await ffb.dispose();
  }
});
await test("the T500RS and start-up ids stay refused even if the browser shows a HID PID collection", async () => {
  for (const [productId, name] of [
    [0xb65e, "T500RS"],
    [0xb65d, "Thrustmaster FFB Wheel"],
  ] as const) {
    const dev = new FakeHidDevice(pidCollections());
    dev.vendorId = 0x044f;
    dev.productId = productId;
    dev.productName = name;
    const ffb = new WheelDriver(fakeHid([dev], [dev]).api, new FakeClock().deps);
    assert.equal(await ffb.connect(), null, `${name} connect`);
    assert.equal(ffb.status.state, "unsupported", `${name} status`);
    assert.match(ffb.status.message ?? "", /web page/, `${name} message`);
    assert.equal(dev.opened, false, `${name} never opened`);
    assert.equal(dev.log.length, 0, `${name} no writes`);
    // Reconnect must not hijack an already-granted device either
    const again = new WheelDriver(fakeHid([], [dev]).api, new FakeClock().deps);
    assert.equal(await again.reconnect(), null, `${name} reconnect`);
    assert.equal(again.status.state, "idle", `${name} stays idle on reconnect`);
    assert.equal(dev.opened, false, `${name} never opened on reconnect`);
    // Direct setupPidDevice also refuses
    const direct = await setupPidDevice(dev);
    assert.equal(direct.ok, false, `${name} direct setup`);
    assert.equal(dev.opened, false, `${name} direct never opened`);
    // Diagnostics still show the PID layout while explaining the refusal
    assert.match(describeHidDevice(dev), /Refused \(HID PID ignored\):/);
  }
});
await test("a wheel still on a start-up id (b65d, b664, b69c) is refused with its own message", async () => {
  for (const productId of [0xb65d, 0xb664, 0xb69c]) {
    const startup = thrustmaster(productId, "Thrustmaster FFB Wheel");
    const ffb = new WheelDriver(fakeHid([startup]).api, new FakeClock().deps);
    assert.equal(await ffb.connect(), null);
    assert.equal(ffb.status.state, "unsupported");
    assert.match(ffb.status.message ?? "", new RegExp(`start-up mode \\(044f:${productId.toString(16)}\\).*web page cannot`));
    assert.equal(startup.opened, false);
    assert.equal(startup.log.length, 0);
  }
});
await test("T300RS: with no force call for IDLE_ZERO_MS the level goes to 0 by itself", async () => {
  const t300 = thrustmaster(0xb66e, "T300RS");
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([t300]).api, clock.deps);
  await ffb.connect();
  ffb.setForce(1);
  await flush();
  t300.log.length = 0;
  clock.advance(IDLE_ZERO_MS + 10);
  await flush();
  assert.deepEqual(tmWrites(t300), [tmOut(TM.update(0x00, 0x00))]);
});
await test("a listed base's interface without an output report long enough for its commands is refused", async () => {
  const t300 = thrustmaster(0xb66e, "T300RS", 8);
  const ffb = new WheelDriver(fakeHid([t300]).api, new FakeClock().deps);
  assert.equal(await ffb.connect(), null);
  assert.equal(ffb.status.state, "unsupported");
  assert.match(ffb.status.message ?? "", /no 63-byte output report/);
  assert.equal(t300.opened, false);
});
await test("a first write the system refuses: final at once; close still tried, device closed", async () => {
  const t300 = thrustmaster(0xb66e, "T300RS");
  t300.failSends = true;
  const ffb = new WheelDriver(fakeHid([t300]).api, new FakeClock().deps);
  assert.equal(await ffb.connect(), null);
  assert.equal(ffb.status.state, "unsupported");
  assert.ok(isFatalStatus(ffb.status), "fatal, so the app can tell");
  assert.match(ffb.status.message ?? "", /could not send the T300RS or T-GT II its force-feedback commands .*Windows may refuse/);
  assert.deepEqual(tmWrites(t300), [tmOut(TM.gain), tmOut(TM.close)]);
  assert.equal(t300.opened, false);
  // On page load: one attempt, not SETUP_ATTEMPTS of "connecting"
  const granted = thrustmaster(0xb66e, "T300RS");
  granted.failSends = true;
  const clock = new FakeClock();
  const again = new WheelDriver(fakeHid([], [granted]).api, clock.deps);
  assert.equal(await again.reconnect(), null);
  assert.equal(again.status.state, "unsupported");
  assert.deepEqual(tmWrites(granted), [tmOut(TM.gain), tmOut(TM.close)]);
  assert.ok(!clock.timers.some((t) => t.ms === SETUP_RETRY_MS), "no retry scheduled");
});
await test("a setup that fails part-way undoes what it did: the range back, then close", async () => {
  const t300 = thrustmaster(0xb66e, "T300RS");
  const send = t300.sendReport.bind(t300);
  let n = 0;
  t300.sendReport = async (id, data) => {
    await send(id, data);
    if (++n === 4) throw new Error("device vanished"); // the effect load
  };
  const ffb = new WheelDriver(fakeHid([t300]).api, new FakeClock().deps);
  ffb.setRotationDeg(540);
  assert.equal(await ffb.connect(), null);
  assert.equal(ffb.status.state, "error");
  assert.equal(ffb.status.message, "device vanished");
  assert.deepEqual(
    tmWrites(t300),
    [TM.gain, TM.range540, TM.open, TM.upload0, TM.range1080, TM.close].map((c) => tmOut(c))
  );
});
await test("reconnect(): a granted listed Thrustmaster base reopens; describeHidDevice and diagnose() name the driver", async () => {
  const t300 = thrustmaster(0xb66e, "T300RS");
  assert.match(describeHidDevice(t300), /HID PID: none\. Thrustmaster T300RS or T-GT II: driven with the Thrustmaster commands as report 0x60 \(63 bytes\)/);
  assert.match(describeHidDevice(thrustmaster(0xb677, "T150")), /HID PID: none\. The browser drives this Thrustmaster wheel through its HID PID/);
  assert.match(describeHidDevice(thrustmaster(0xb65e, "T500RS")), /HID PID: none\. Only the Thrustmaster .* web page/);
  assert.match(describeHidDevice(thrustmaster(0xb65d, "FFB Wheel")), /HID PID: none\. This Thrustmaster wheel is still in its start-up mode/);
  const ffb = new WheelDriver(fakeHid([], [t300]).api, new FakeClock().deps);
  ffb.setRotationDeg(540);
  assert.equal(await ffb.reconnect(), "T300RS");
  assert.equal(ffb.status.state, "ready");
  const report = await ffb.diagnose();
  assert.match(report, /Session: thrustmaster driver \(report 0x60 commands\), T300RS or T-GT II, range set from the rotation setting/);
  assert.match(report, /setup T300RS \[044f:b66e\] with the Thrustmaster driver \(T300RS or T-GT II\)/);
  assert.match(report, /out\s+id\s+96\s+02 ff 00/, "gain traced");
  await ffb.dispose();
  assert.match(await ffb.diagnose(), /teardown[\s\S]*out\s+id\s+96\s+01 00 00/, "teardown traffic (close)");
});
await test("T300RS B66E under Windows HID PID: Thrustmaster profile sets X alone with Direction Enable cleared + ORDINAL_1 90°, retries blank Block Load, ignores separate USB pedals", async () => {
  const P = pid;
  const makeTmCols = (shuffled: boolean): HidCollectionLike[] => {
    const types = (shuffled ? [0x41, 0x40, 0x34, 0x33, 0x31, 0x32, 0x30, 0x26] : [0x26, 0x30, 0x31, 0x32, 0x33, 0x34, 0x40, 0x41]).map(P);
    const ops = (shuffled ? [0x7a, 0x79, 0x7b] : [0x79, 0x7a, 0x7b]).map(P);
    const dcs = (shuffled ? [0x9c, 0x9b, 0x98, 0x97, 0x99, 0x9a] : [0x97, 0x98, 0x99, 0x9a, 0x9b, 0x9c]).map(P);
    const bls = (shuffled ? [0x8e, 0x8d, 0x8c] : [0x8c, 0x8d, 0x8e]).map(P);
    const block8 = variable([P(0x22)], 8, 1, 0, 255);
    const block16 = variable([P(0x22)], 16, 1, 0, 255);
    const flag = (u: number) => variable([u], 1, 1, 0, 0);
    return [
      {
        usagePage: 0x01,
        usage: 0x04,
        inputReports: [{ reportId: 7, items: [variable([X], 16, 1, 0, 65535)] }],
        outputReports: [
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
          { reportId: 13, items: [block16, variable([P(0x70)], 8, 1, -127, 127), padding(480)] },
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
          { reportId: 67, items: [variable([P(0x7e)], 8, 1, 0, 128), padding(496)] },
          { reportId: 81, items: [block8, selector(ops), variable([P(0x7c)], 8, 1, 0, 254), padding(480)] },
          { reportId: 82, items: [selector(dcs), padding(496)] },
          { reportId: 88, items: [block8, padding(496)] },
        ],
        featureReports: [
          { reportId: 21, items: [selector(types), padding(176)] },
          { reportId: 22, items: [selector(bls), block8, padding(168)] },
        ],
      },
    ];
  };
  const makeB66e = (cols: HidCollectionLike[], layout: PidLayout) => {
    const dev = new FakeHidDevice(cols, layout.blockLoad);
    dev.vendorId = 0x044f;
    dev.productId = 0xb66e;
    dev.productName = "B66E";
    let creates = 0;
    let readsForCreate = 0;
    const origFeature = dev.sendFeatureReport.bind(dev);
    dev.sendFeatureReport = async (id, data) => {
      if (id === 21) {
        creates++;
        readsForCreate = 0;
      }
      return origFeature(id, data);
    };
    dev.receiveFeatureReport = async (id) => {
      dev.reads.push({ id, at: dev.log.length });
      readsForCreate++;
      // Simulate Chrome returning a blank Block Load on the very first read after Create New Effect, then Success + block 0
      if (creates === 1 && readsForCreate === 1) {
        return new DataView(new Uint8Array([22, 0, 0, ...new Array<number>(21).fill(0)]).buffer);
      }
      return new DataView(new Uint8Array([22, 1, creates - 1, ...new Array<number>(21).fill(0)]).buffer);
    };
    return dev;
  };

  const winCols = makeTmCols(true);
  const winLayout = parsePidLayout(winCols, pidUsageOrderFor({ vendorId: 0x044f, productId: 0xb66e }, "unordered"));
  assert.ok(winLayout);
  const b66eWin = makeB66e(winCols, winLayout);
  const clock = new FakeClock();
  const res = await setupPidDevice(b66eWin, { deps: clock.deps, layout: winLayout });
  assert.ok(res.ok);
  if (!res.ok) return;
  assert.equal(res.session.blockIndex, 0, "blank Block Load was retried and resolved to real block 0");
  assert.equal(res.session.damperBlockIndex, 1);
  assert.ok(clock.sleeps.includes(THRUSTMASTER_PID_PROFILE.createSettleMs), "waited createSettleMs after Create New Effect");
  const setEffectConst = b66eWin.log.find((l) => l.kind === "out" && l.id === 11 && l.data[0] === 0);
  assert.ok(setEffectConst);
  assert.equal(setEffectConst.data[2], 0x40, "byte 2: Axes Enable X (0x40) alone, Direction Enable (0x20) cleared");
  const setEffectDamper = b66eWin.log.find((l) => l.kind === "out" && l.id === 11 && l.data[0] === 1);
  assert.equal(setEffectDamper?.data[2], 0x40, "the damper's Set Effect too");
  assert.equal(setEffectConst.data[5], 0x40, "byte 5 scalar PID.DIRECTION = 90°");
  assert.deepEqual(setEffectConst.data.slice(8, 12), [0x00, 0x40, 0x00, 0x00], "bytes 8..9 ORDINAL_1 = 0x4000 (90° +X)");
  assert.match(describeHidDevice(b66eWin), /PID profile: Thrustmaster/);

  // Separate USB pedals (PRS 2 Sport) listed before B66E must be ignored by pickFfbDevice
  const pedals = new FakeHidDevice([{ usagePage: 0x01, usage: 0x04, inputReports: [{ reportId: 1, items: [variable([X], 16, 1, 0, 65535)] }] }]);
  pedals.vendorId = 0x1209;
  pedals.productId = 0x9901;
  pedals.productName = "PRS 2 Sport";
  const descCols = makeTmCols(false);
  const descLayout = parsePidLayout(descCols, "descriptor");
  assert.ok(descLayout);
  const b66e = makeB66e(descCols, descLayout);
  const ffb = new WheelDriver(fakeHid([pedals, b66e], [pedals, b66e]).api, new FakeClock().deps);
  assert.equal(await ffb.reconnect(), "B66E");
  assert.equal(ffb.status.state, "ready");
  assert.equal(pedals.opened, false, "separate USB pedals are never opened for FFB");
  b66e.log.length = 0;
  ffb.setForce(-0.75);
  await flush();
  const forceWrite = b66e.log.find((l) => l.kind === "out" && l.id === 13);
  assert.ok(forceWrite, "force report sent to B66E");
  assert.deepEqual(forceWrite.data.slice(0, 3), [0, 0, (-95) & 0xff], "signed 8-bit magnitude streamed to block 0");
  await ffb.dispose();
});
await test("T300RS picker filters include 044f:b66e; multi-interface picking prefers explicit report 0x60 and richer PID layout; declared report size respected", async () => {
  // 1. REQUEST_FILTERS includes 044f:b66e so vendor-page collections are shown in Chrome/Edge
  const t300a = thrustmaster(0xb66e, "B66E", 63, 0x0a);
  const t300b = thrustmaster(0xb66e, "B66E", 64, 0x60);
  let capturedFilters: { vendorId?: number; productId?: number }[] = [];
  const hid = fakeHid([t300a, t300b]);
  const origReq = hid.api.requestDevice;
  hid.api.requestDevice = async (opts) => {
    capturedFilters = opts.filters;
    return origReq(opts);
  };
  const ffb = new WheelDriver(hid.api, new FakeClock().deps);
  assert.equal(await ffb.connect(), "B66E");
  assert.ok(capturedFilters.some((f) => f.vendorId === 0x044f && f.productId === 0xb66e), "T300RS VID:PID is in REQUEST_FILTERS");
  assert.equal(t300a.opened, false, "0x0a-only interface skipped in favour of interface declaring report 0x60");
  assert.equal(t300b.opened, true, "interface declaring report 0x60 picked");
  assert.equal(t300b.log[0]?.data.length, 64, "outgoing report 0x60 padded to descriptor's declared 64 bytes");
  await ffb.dispose();

  // 2. Multi-interface PID: richer PID collection (with Set Effect + Create New Effect) beats a stripped PID collection
  const minimalPid = new FakeHidDevice([
    {
      usagePage: 0x0f,
      usage: 0x92,
      outputReports: [
        { reportId: 5, items: [variable([pid(0x22)], 8, 1, 1, 40), variable([pid(0x70)], 16, 1, -10000, 10000)] },
        { reportId: 10, items: [variable([pid(0x22)], 8, 1, 1, 40), selector(OP_LIST)] },
      ],
    },
  ]);
  minimalPid.productName = "Minimal Interface";
  const fullCols = pidCollections();
  const fullPid = new FakeHidDevice(fullCols, asLayout(fullCols).blockLoad);
  fullPid.productName = "Full PID Interface";
  const ffb2 = new WheelDriver(fakeHid([minimalPid, fullPid]).api, new FakeClock().deps);
  assert.equal(await ffb2.connect(), "Full PID Interface");
  assert.equal(minimalPid.opened, false);
  assert.equal(fullPid.opened, true);
  await ffb2.dispose();
});
await test("ForceWriter times out a hung sendReport after WRITE_TIMEOUT_MS and tracedDevice emits diagnostic warnings on failures", async () => {
  const t300 = thrustmaster(0xb66e, "B66E", 63, 0x60);
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([t300]).api, clock.deps);
  await ffb.connect();
  t300.hold = true; // simulate Chrome WriteFile hanging forever without settling
  for (let i = 1; i <= 3; i++) {
    ffb.setForce(i * 0.25);
    await flush();
    clock.advance(WRITE_TIMEOUT_MS);
    await flush();
    clock.advance(10);
    await flush();
  }
  assert.equal(ffb.status.state, "error", "3 consecutive hung sendReports transition status to fatal error");
  assert.match(ffb.status.message ?? "", /timed out/i);
  t300.hold = false;
  t300.release();
  await settle();

  // tracedDevice logs structured warnings on setup and stream sendReport failures
  const warnings: string[] = [];
  const trace = new HidTrace(clock.deps.now);
  const broken = thrustmaster(0xb66e, "B66E", 63, 0x60);
  broken.failSends = true;
  const wrapped = tracedDevice(broken, trace, (m) => warnings.push(m));
  trace.recording = true;
  await assert.rejects(() => wrapped.sendReport(0x60, new Uint8Array(63)));
  trace.recording = false;
  for (let i = 0; i < 5; i++) {
    await assert.rejects(() => wrapped.sendReport(0x60, new Uint8Array(63)));
  }
  assert.equal(warnings.length, 4, "1 setup warning + first 3 rate-limited stream warnings");
  assert.match(warnings[0] ?? "", /B66E \[044f:b66e\].*0x60 \(63B\) failed/);
  assert.match(warnings[1] ?? "", /stream sendReport id 0x60 \(63B\) failed \(#1\)/);
});

await test("of two granted force-feedback devices, the wheel that steers is set up (preferDevice), else the richest", async () => {
  const pidDevice = (vendorId: number, productId: number, name: string) => {
    const cols = pidCollections();
    const d = new FakeHidDevice(cols, asLayout(cols).blockLoad);
    d.vendorId = vendorId;
    d.productId = productId;
    d.productName = name;
    return d;
  };
  // Active pedals with their own force feedback, granted and listed before the base
  const pedals = pidDevice(0x3670, 0x0905, "Active pedals");
  const base = pidDevice(0x346e, 0x0002, "R9 Base");
  const plain = new WheelDriver(fakeHid([pedals, base], [pedals, base]).api, new FakeClock().deps);
  assert.equal(await plain.reconnect(), "Active pedals", "with no steering wheel known, the first of equal layouts, as before");
  await plain.dispose();
  pedals.opened = false;
  const steering = new WheelDriver(fakeHid([pedals, base], [pedals, base]).api, new FakeClock().deps);
  steering.preferDevice({ vendorId: 0x346e, productId: 0x0002 });
  assert.equal(await steering.reconnect(), "R9 Base", "the base bound to steering");
  assert.equal(pedals.opened, false, "the pedals are left alone");
  assert.match(await steering.diagnose(), /Steering wheel: 346e:0002/);
  await steering.dispose();
  // The steering wheel's own interface cannot be driven (no PID): another granted wheel still is
  const gamepadOnly = new FakeHidDevice([{ usagePage: 0x01, usage: 0x04, inputReports: [{ reportId: 1, items: [variable([X], 16, 1, 0, 65535)] }] }]);
  gamepadOnly.vendorId = 0x3514;
  gamepadOnly.productId = 0x0999;
  const fallback = new WheelDriver(fakeHid([gamepadOnly, base], [gamepadOnly, base]).api, new FakeClock().deps);
  fallback.preferDevice({ vendorId: 0x3514, productId: 0x0999 });
  assert.equal(await fallback.reconnect(), "R9 Base");
  await fallback.dispose();
});

// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** The Logitech command sets: classic 7-byte and HID++ 2.0 */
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


await test("G29: connect = spring off then the wheel rotation ; no force until the page sends one", async () => {
  const g29 = logitech(0xc24f, "Logitech G29 Driving Force Racing Wheel");
  const ffb = new WheelDriver(fakeHid([g29]).api, new FakeClock().deps);
  ffb.setRotationDeg(540);
  assert.equal(await ffb.connect(), "Logitech G29 Driving Force Racing Wheel");
  assert.equal(ffb.status.state, "ready");
  assert.deepEqual(writes(g29), [CLASSIC.springOff, CLASSIC.range540]);
  assert.equal(ffb.hasHardwareDamper(), false);
});
await test("G29: force bytes are the slot 1 commands; zero switches slot 1 off", async () => {
  const g29 = logitech(0xc24f, "G29");
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([g29]).api, clock.deps);
  await ffb.connect();
  g29.log.length = 0;
  for (const f of [1, -1, 0]) {
    ffb.setForce(f);
    await flush();
    clock.advance(5);
    await flush();
  }
  assert.deepEqual(writes(g29), [CLASSIC.forceMax, CLASSIC.forceMin, CLASSIC.forceOff]);
});
await test("G27: a rotation change while running is sent; dispose puts 900° and the full centring spring back", async () => {
  const g27 = logitech(0xc29b, "G27");
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([g27]).api, clock.deps);
  ffb.setRotationDeg(1080); // outside 40..900: ignored, the wheel keeps its own range
  await ffb.connect();
  assert.deepEqual(writes(g27), [CLASSIC.springOff]);
  ffb.setRotationDeg(540);
  await flush();
  assert.deepEqual(writes(g27).at(-1), CLASSIC.range540);
  g27.log.length = 0;
  await ffb.dispose();
  assert.deepEqual(writes(g27), [CLASSIC.forceOff, CLASSIC.ledsOff, CLASSIC.range900, CLASSIC.springParamsFull, CLASSIC.springOn]);
  assert.equal(g27.opened, false);
});
await test("Driving Force GT and G25: no rev LEDs, nothing written for them", async () => {
  for (const [productId, name] of [[0xc29a, "Driving Force GT"], [0xc299, "G25"]] as const) {
    const dev = logitech(productId, name);
    const clock = new FakeClock();
    const ffb = new WheelDriver(fakeHid([dev]).api, clock.deps);
    await ffb.connect();
    assert.equal(ffb.hasRevLeds(), false, name);
    dev.log.length = 0;
    ffb.setRevLeds(0x1f);
    await flush();
    clock.advance(5);
    await flush();
    assert.deepEqual(writes(dev), [], name);
  }
});
await test("Driving Force GT: the range is never restored when it was never set", async () => {
  const dfgt = logitech(0xc29a, "Driving Force GT");
  const ffb = new WheelDriver(fakeHid([dfgt]).api, new FakeClock().deps);
  await ffb.connect();
  dfgt.log.length = 0;
  await ffb.dispose();
  assert.deepEqual(writes(dfgt), [CLASSIC.forceOff, CLASSIC.springParamsFull, CLASSIC.springOn]);
});
/**
 * The G923 for PlayStation in PC mode (c266) as Chrome on macOS showed it (2026-11-30): one device per interface, all
 * with the same ids. The joystick one has the classic output report 0 with 16 one-byte values; the HID++ one reports 0x10
 * (6 bytes) and 0x11 (19 bytes); the 0xfffd one report 1 of 63 bytes.
 */
const g923ps = () => {
  const joystick = logitech(0xc266, "G923 Racing Wheel for PlayStation 4 and PC");
  joystick.collections = [
    {
      usagePage: 0x01,
      usage: 0x04,
      inputReports: [{ reportId: 0, items: [variable([X], 16, 1, 0, 65535)] }],
      outputReports: [{ reportId: 0, items: [variable([(0xff00 << 16) | 1], 8, 16, 0, 255)] }],
    },
  ];
  const hidpp = logitech(0xc266, "G923 Racing Wheel for PlayStation 4 and PC");
  hidpp.collections = [
    { usagePage: 0xff00, usage: 0x01, outputReports: [{ reportId: 0x10, items: [variable([(0xff00 << 16) | 1], 8, 6, 0, 255)] }] },
    { usagePage: 0xff00, usage: 0x02, outputReports: [{ reportId: 0x11, items: [variable([(0xff00 << 16) | 2], 8, 19, 0, 255)] }] },
  ];
  const trueforce = logitech(0xc266, "G923 Racing Wheel for PlayStation 4 and PC");
  trueforce.collections = [
    { usagePage: 0xfffd, usage: 0xfd01, outputReports: [{ reportId: 1, items: [variable([(0xfffd << 16) | 0xfd01], 8, 63, 0, 255)] }] },
  ];
  return { joystick, hidpp, trueforce };
};
/** A 7-byte classic command as it goes out on a 16-byte report: zeros after it */
const pad16 = (cmd: readonly number[]) => [...cmd, ...new Array<number>(16 - cmd.length).fill(0)];

for (const [name, make, pad] of [
  ["G29", () => logitech(0xc24f, "G29"), (cmd: readonly number[]) => [...cmd]],
  ["G923 for PlayStation", () => g923ps().joystick, pad16],
] as const) {
  await test(`${name} rev LEDs: the light bytes, only changes written, stop() and emergency stop turn them off`, async () => {
    const wheel = make();
    const clock = new FakeClock();
    const ffb = new WheelDriver(fakeHid([wheel]).api, clock.deps);
    await ffb.connect();
    assert.equal(ffb.hasRevLeds(), true);
    assert.deepEqual(writes(wheel), [pad(CLASSIC.springOff)], "no LED write at connect");
    wheel.log.length = 0;
    for (const mask of [0x07, 0x07, 0x1f, 0xff]) {
      ffb.setRevLeds(mask);
      await flush();
      clock.advance(5);
      await flush();
    }
    assert.deepEqual(writes(wheel), [pad(CLASSIC.leds3), pad(CLASSIC.ledsAll)], "unchanged masks are not resent; bits past RPM5 are dropped");
    wheel.log.length = 0;
    ffb.stop();
    await flush();
    assert.ok(writes(wheel).some((w) => JSON.stringify(w) === JSON.stringify(pad(CLASSIC.ledsOff))), "stop() turns the LEDs off");
    ffb.setRevLeds(0x07);
    await flush();
    clock.advance(5);
    await flush();
    wheel.log.length = 0;
    ffb.emergencyStop();
    await flush();
    assert.deepEqual(writes(wheel)[1], pad(CLASSIC.ledsOff), "emergency stop: LEDs off right after the force");
  });
}

await test("G923 for PlayStation (c266): connect = spring off then the rotation, each command padded to its 16-byte report", async () => {
  const { joystick } = g923ps();
  const ffb = new WheelDriver(fakeHid([joystick]).api, new FakeClock().deps);
  ffb.setRotationDeg(540);
  assert.equal(await ffb.connect(), "G923 Racing Wheel for PlayStation 4 and PC");
  assert.equal(ffb.status.state, "ready");
  assert.deepEqual(writes(joystick), [pad16(CLASSIC.springOff), pad16(CLASSIC.range540)]);
  assert.equal(ffb.hasRevLeds(), true);
});
await test("G923 for PlayStation: of its three interfaces, in any order, only the joystick one is opened and written to", async () => {
  const orders = [
    ["joystick", "hidpp", "trueforce"],
    ["joystick", "trueforce", "hidpp"],
    ["hidpp", "joystick", "trueforce"],
    ["hidpp", "trueforce", "joystick"],
    ["trueforce", "joystick", "hidpp"],
    ["trueforce", "hidpp", "joystick"],
  ] as const;
  for (const order of orders) {
    const devices = g923ps();
    const clock = new FakeClock();
    const ffb = new WheelDriver(fakeHid(order.map((k) => devices[k])).api, clock.deps);
    assert.equal(await ffb.connect(), "G923 Racing Wheel for PlayStation 4 and PC", order.join(", "));
    ffb.setForce(1);
    await flush();
    clock.advance(5);
    await flush();
    assert.equal(devices.joystick.opened, true, order.join(", "));
    assert.deepEqual(writes(devices.joystick), [pad16(CLASSIC.springOff), pad16(CLASSIC.forceMax)], order.join(", "));
    for (const other of [devices.hidpp, devices.trueforce]) {
      assert.equal(other.opened, false, order.join(", "));
      assert.equal(other.log.length, 0, order.join(", "));
    }
  }
});
await test("G923 for PlayStation: dispose and emergency stop send force off, LEDs off, the range back to 900° and the full centring spring, padded", async () => {
  const release = [CLASSIC.forceOff, CLASSIC.ledsOff, CLASSIC.range900, CLASSIC.springParamsFull, CLASSIC.springOn].map(pad16);
  {
    const { joystick } = g923ps();
    const ffb = new WheelDriver(fakeHid([joystick]).api, new FakeClock().deps);
    ffb.setRotationDeg(540);
    await ffb.connect();
    joystick.log.length = 0;
    await ffb.dispose();
    assert.deepEqual(writes(joystick), release, "dispose");
    assert.equal(joystick.opened, false);
  }
  {
    const { joystick } = g923ps();
    const ffb = new WheelDriver(fakeHid([joystick]).api, new FakeClock().deps);
    ffb.setRotationDeg(540);
    await ffb.connect();
    joystick.log.length = 0;
    ffb.emergencyStop();
    assert.deepEqual(writes(joystick), release, "emergency stop: sent at once, without awaiting");
  }
});
await test("a G923 for PlayStation in its PlayStation mode (c267) is told only its PC mode takes force feedback", async () => {
  const dev = logitech(0xc267, "G923 Racing Wheel for PlayStation and PC");
  const ffb = new WheelDriver(fakeHid([dev]).api, new FakeClock().deps);
  assert.equal(await ffb.connect(), null);
  assert.match(ffb.status.message ?? "", /G923 for PlayStation \(PC mode\)/);
});
await test("a classic wheel whose only long output report is outside a Generic Desktop collection is refused and never opened", async () => {
  const { trueforce } = g923ps();
  const ffb = new WheelDriver(fakeHid([trueforce]).api, new FakeClock().deps);
  assert.equal(await ffb.connect(), null);
  assert.equal(ffb.status.state, "unsupported");
  assert.equal(trueforce.opened, false);
  assert.equal(trueforce.log.length, 0);
});
await test("a Logitech gamepad, the DFP, the G923 for PlayStation in PlayStation mode (c267) and the G PRO are refused and never opened", async () => {
  for (const [productId, name] of [
    [0xc216, "Logitech Dual Action"],
    [0xc298, "Driving Force Pro"],
    [0xc267, "G923 Racing Wheel for PlayStation and PC"],
    [0xc272, "PRO Racing Wheel"],
  ] as const) {
    const dev = logitech(productId, name);
    const ffb = new WheelDriver(fakeHid([dev]).api, new FakeClock().deps);
    assert.equal(await ffb.connect(), null, name);
    assert.equal(ffb.status.state, "unsupported", name);
    assert.match(ffb.status.message ?? "", /web page/, name);
    assert.equal(dev.opened, false, name);
    assert.equal(dev.log.length, 0, name);
  }
});
await test("a listed wheel's interface without the 7-byte output report is refused", async () => {
  const g29 = logitech(0xc24f, "G29");
  g29.collections = [{ usagePage: 0x01, usage: 0x04, outputReports: [{ reportId: 0, items: [variable([(0xff00 << 16) | 1], 8, 2, 0, 255)] }] }];
  const ffb = new WheelDriver(fakeHid([g29]).api, new FakeClock().deps);
  assert.equal(await ffb.connect(), null);
  assert.equal(ffb.status.state, "unsupported");
  assert.equal(g29.opened, false);
});
await test("a Logitech device with a HID PID descriptor takes the PID path", async () => {
  const dev = wheel();
  dev.vendorId = 0x046d;
  dev.productName = "Logitech PID";
  const ffb = new WheelDriver(fakeHid([dev]).api, new FakeClock().deps);
  assert.equal(await ffb.connect(), "Logitech PID");
  assert.ok(dev.forceWrites.length > 0, "PID Set Constant Force sent");
});


await test("G920: feature lookup, then the setup requests in order, the rotation, then the constant force downloaded and played", async () => {
  const g920 = new FakeHidppWheel();
  const { api, requests } = fakeHid([g920]);
  const ffb = new WheelDriver(api, new FakeClock().deps);
  ffb.setRotationDeg(540);
  assert.equal(await ffb.connect(), "G920 Driving Force Racing Wheel");
  assert.equal(ffb.status.state, "ready");
  assert.deepEqual(outs(g920), [
    HIDPP.lookup,
    HIDPP.info,
    HIDPP.reset,
    HIDPP.getAperture,
    HIDPP.getGains,
    HIDPP.springZero,
    HIDPP.aperture540,
    HIDPP.constantNew,
    HIDPP.play,
  ]);
  assert.equal(ffb.hasHardwareDamper(), false);
  assert.equal(ffb.hasRevLeds(), false);
  const filters = requests[0]?.filters ?? [];
  for (const productId of [0xc262, 0xc26e]) {
    assert.ok(filters.some((f) => f.vendorId === 0x046d && f.productId === productId), "every interface of the wheel is offered");
  }
});
await test("the feature index is the one the lookup returns, never a fixed number", async () => {
  const g923 = new FakeHidppWheel(0xc26e, "G923 Racing Wheel for Xbox One and PC");
  g923.featureIndex = 0x05;
  const ffb = new WheelDriver(fakeHid([g923]).api, new FakeClock().deps);
  assert.equal(await ffb.connect(), "G923 Racing Wheel for Xbox One and PC");
  const sent = outs(g923);
  assert.deepEqual(sent[0], HIDPP.lookup);
  assert.deepEqual(sent[1], msg(0x11, "ff 05 0a"));
  assert.ok(sent.slice(1).every((w) => w.data[1] === 0x05));
});
await test("a wheel that does not list feature 0x8123 is unsupported, gets nothing past the lookup and is closed", async () => {
  const g920 = new FakeHidppWheel();
  g920.featureIndex = 0;
  const ffb = new WheelDriver(fakeHid([g920]).api, new FakeClock().deps);
  assert.equal(await ffb.connect(), null);
  assert.equal(ffb.status.state, "unsupported");
  assert.match(ffb.status.message ?? "", /feature 0x8123/);
  assert.deepEqual(outs(g920), [HIDPP.lookup]);
  assert.equal(g920.opened, false);
  assert.equal(g920.inputListeners, 0, "stops listening for replies");
});
await test("force: the level is downloaded again into its slot, big-endian, + force a + level", async () => {
  const g920 = new FakeHidppWheel();
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([g920]).api, clock.deps);
  await ffb.connect();
  g920.log.length = 0;
  for (const f of [1, -1, 0.5, 0]) {
    ffb.setForce(f);
    await step(clock);
  }
  // 0x7fff, -0x7fff = 0x8001, round(0.5 * 0x7fff) = 0x4000, 0
  assert.deepEqual(outs(g920), [HIDPP.level(0x7f, 0xff), HIDPP.level(0x80, 0x01), HIDPP.level(0x40, 0x00), HIDPP.level(0, 0)]);
});
await test("a streamed level waits for the reply to the one before, at most the stream wait", async () => {
  const g920 = new FakeHidppWheel();
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([g920]).api, clock.deps);
  await ffb.connect();
  g920.log.length = 0;
  g920.silent = true;
  ffb.setForce(1);
  await step(clock);
  ffb.setForce(-1);
  await step(clock);
  assert.deepEqual(outs(g920), [HIDPP.level(0x7f, 0xff)], "the second level waits for a reply");
  clock.advance(HIDPP_STREAM_REPLY_MS);
  await step(clock);
  assert.deepEqual(outs(g920), [HIDPP.level(0x7f, 0xff), HIDPP.level(0x80, 0x01)], "no reply in time: counted as sent");
  assert.equal(ffb.status.state, "ready", "a missing reply is not a failure");
});
await test("stop(): the zero goes out at once, and again when the wheel answers busy", async () => {
  const g920 = new FakeHidppWheel();
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([g920]).api, clock.deps);
  await ffb.connect();
  ffb.setForce(1);
  await step(clock);
  g920.log.length = 0;
  g920.busy.set((0x0b << 8) | 0x2a, 1);
  ffb.stop();
  await settle();
  assert.deepEqual(outs(g920), [HIDPP.level(0, 0), HIDPP.level(0, 0)], "a zero the wheel was too busy to take is sent again");
  assert.equal(ffb.status.state, "ready");
});
await test("rotation while running, clamped to the wheel's range; dispose: zero, stop, erase, rotation back, centring spring", async () => {
  const g920 = new FakeHidppWheel();
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([g920]).api, clock.deps);
  ffb.setRotationDeg(540);
  await ffb.connect();
  g920.log.length = 0;
  ffb.setRotationDeg(1080);
  await step(clock);
  assert.deepEqual(outs(g920), [HIDPP.aperture900]);
  ffb.setRotationDeg(540);
  await step(clock);
  g920.log.length = 0;
  await ffb.dispose();
  assert.deepEqual(outs(g920), [HIDPP.level(0, 0), HIDPP.stop, HIDPP.destroy, HIDPP.aperture900, HIDPP.springFull]);
  assert.equal(g920.opened, false);
  assert.equal(g920.inputListeners, 0);
});
await test("no rotation setting: the wheel's own rotation is never written, at setup or teardown", async () => {
  const g920 = new FakeHidppWheel();
  const ffb = new WheelDriver(fakeHid([g920]).api, new FakeClock().deps);
  await ffb.connect();
  await ffb.dispose();
  assert.ok(!outs(g920).some((w) => w.data[2] === 0x6a), "no SET_APERTURE");
  assert.deepEqual(outs(g920).slice(-4), [HIDPP.level(0, 0), HIDPP.stop, HIDPP.destroy, HIDPP.springFull]);
});
await test("emergencyStop(): the release messages all go out at once, in order, without waiting for a reply", async () => {
  const g920 = new FakeHidppWheel();
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([g920]).api, clock.deps);
  ffb.setRotationDeg(540);
  await ffb.connect();
  ffb.setForce(1);
  await step(clock);
  g920.log.length = 0;
  g920.silent = true;
  ffb.emergencyStop();
  assert.deepEqual(outs(g920), [HIDPP.level(0, 0), HIDPP.stop, HIDPP.destroy, HIDPP.aperture900, HIDPP.springFull]);
  ffb.setForce(1);
  await step(clock);
  assert.equal(outs(g920).length, 5, "nothing after them");
  assert.equal(g920.inputListeners, 0);
});
await test("an error reply part-way through setup: an error (not unsupported), and what was taken is given back", async () => {
  const g920 = new FakeHidppWheel();
  g920.errors.set((0x0b << 8) | 0x3a, 0x05); // SET_EFFECT_STATE: not allowed
  const ffb = new WheelDriver(fakeHid([g920]).api, new FakeClock().deps);
  ffb.setRotationDeg(540);
  assert.equal(await ffb.connect(), null);
  assert.equal(ffb.status.state, "error");
  assert.match(ffb.status.message ?? "", /HID\+\+ error 0x05/);
  assert.deepEqual(outs(g920).slice(-4), [HIDPP.play, HIDPP.destroy, HIDPP.aperture900, HIDPP.springFull]);
  assert.equal(g920.opened, false);
});
await test("a busy reply: the command is sent again, 3 times at most", async () => {
  const g920 = new FakeHidppWheel();
  g920.busy.set((0x0b << 8) | 0x0a, 2);
  const ffb = new WheelDriver(fakeHid([g920]).api, new FakeClock().deps);
  assert.equal(await ffb.connect(), "G920 Driving Force Racing Wheel");
  assert.deepEqual(outs(g920).slice(0, 5), [HIDPP.lookup, HIDPP.info, HIDPP.info, HIDPP.info, HIDPP.reset]);
  const stubborn = new FakeHidppWheel();
  stubborn.busy.set((0x0b << 8) | 0x0a, 3);
  const ffb2 = new WheelDriver(fakeHid([stubborn]).api, new FakeClock().deps);
  assert.equal(await ffb2.connect(), null);
  assert.equal(ffb2.status.state, "error");
  assert.deepEqual(outs(stubborn).slice(0, 4), [HIDPP.lookup, HIDPP.info, HIDPP.info, HIDPP.info]);
});
await test(`a wheel that does not answer: the setup fails after ${HIDPP_REPLY_TIMEOUT_MS} ms as an error, not unsupported (reconnect retries it)`, async () => {
  const g920 = new FakeHidppWheel();
  g920.silent = true;
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([g920]).api, clock.deps);
  const connecting = ffb.connect();
  await settle();
  assert.equal(ffb.status.state, "connecting");
  clock.advance(HIDPP_REPLY_TIMEOUT_MS);
  assert.equal(await connecting, null);
  assert.equal(ffb.status.state, "error");
  assert.equal(isFatalStatus(ffb.status), true);
  assert.match(ffb.status.message ?? "", /did not answer/);
  assert.deepEqual(outs(g920), [HIDPP.lookup], "nothing to give back: no feature index yet");
});
await test("an interface of a listed HID++ wheel without the reports it needs is refused before it is opened", async () => {
  const noLong = logitech(0xc262, "G920");
  const ffb = new WheelDriver(fakeHid([noLong]).api, new FakeClock().deps);
  assert.equal(await ffb.connect(), null);
  assert.equal(ffb.status.state, "unsupported");
  assert.match(ffb.status.message ?? "", /no HID\+\+ long report/);
  const noVeryLong = new FakeHidppWheel(0xc262, "G920", hidppCollections({ veryLong: false }));
  const ffb2 = new WheelDriver(fakeHid([noVeryLong]).api, new FakeClock().deps);
  assert.equal(await ffb2.connect(), null);
  assert.equal(ffb2.status.state, "unsupported");
  assert.match(ffb2.status.message ?? "", /very long report/);
  for (const d of [noLong, noVeryLong]) {
    assert.equal(d.opened, false);
    assert.equal(d.log.length, 0);
  }
});
await test("a G920 with an input-only interface next to its HID++ one: the HID++ interface is driven", async () => {
  const joystick = new FakeHidDevice([{ usagePage: 0x01, usage: 0x04, inputReports: [{ reportId: 1, items: [variable([X], 16, 1, 0, 65535)] }] }]);
  joystick.vendorId = 0x046d;
  joystick.productId = 0xc262;
  joystick.productName = "G920 Driving Force Racing Wheel";
  const hidpp = new FakeHidppWheel();
  const ffb = new WheelDriver(fakeHid([joystick, hidpp]).api, new FakeClock().deps);
  assert.equal(await ffb.connect(), "G920 Driving Force Racing Wheel");
  assert.equal(joystick.opened, false);
  assert.equal(hidpp.opened, true);
});
await test("a granted G920 reopens on reconnect and on its connect event", async () => {
  const g920 = new FakeHidppWheel();
  const clock = new FakeClock();
  const { api, listeners, connectListeners } = fakeHid([], [g920]);
  const ffb = new WheelDriver(api, clock.deps);
  assert.equal(await ffb.reconnect(), "G920 Driving Force Racing Wheel");
  for (const l of listeners) l({ device: g920 });
  assert.equal(ffb.status.state, "idle");
  g920.opened = false;
  for (const l of [...connectListeners]) l({ device: g920 });
  clock.advance(HOTPLUG_DELAY_MS);
  await settle();
  assert.equal(ffb.status.state, "ready");
});

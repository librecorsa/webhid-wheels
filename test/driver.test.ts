// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** The connection driver: connect, reconnect, hotplug, retries and diagnostics */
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


await test("connect(): picks, sets up, reports ready with the device name", async () => {
  const dev = wheel();
  const { api, listeners } = fakeHid([dev]);
  const ffb = new WheelDriver(api, new FakeClock().deps);
  const seen: WheelStatus[] = [];
  ffb.onStatus = (s) => seen.push(s);
  assert.equal(ffb.status.state, "idle");
  assert.equal(await ffb.connect(), "Fake DD Base");
  assert.equal(ffb.status.state, "ready");
  assert.equal(seen[0]?.state, "connecting");
  assert.equal(seen.at(-1)?.state, "ready");
  assert.equal(seen.at(-1)?.device, "Fake DD Base");
  assert.equal(listeners.length, 1);
  ffb.setForce(0.5);
  await flush();
  assert.equal(dev.forceWrites.length, 2); // setup zero + 0.5
});
await test("connect(): no device chosen resolves null and stays idle", async () => {
  const ffb = new WheelDriver(fakeHid([]).api, new FakeClock().deps);
  assert.equal(await ffb.connect(), null);
  assert.equal(ffb.status.state, "idle");
  assert.match(ffb.status.message ?? "", /No wheel/);
});
await test("connect() & reconnect(): multi-interface wheel (e.g. PXN V99) skips input-only interface and picks PID interface", async () => {
  const inputOnly = new FakeHidDevice([{ usagePage: 0x01, usage: 0x04, inputReports: [{ reportId: 1, items: [variable([X], 16, 1, 0, 65535)] }] }]);
  inputOnly.productName = "PXN V99 Input";
  const pidInterface = wheel();
  pidInterface.productName = "PXN V99 FFB";
  const ffb = new WheelDriver(fakeHid([inputOnly, pidInterface]).api, new FakeClock().deps);
  assert.equal(await ffb.connect(), "PXN V99 FFB");
  assert.equal(inputOnly.opened, false);
  assert.equal(pidInterface.opened, true);

  const reconn = new WheelDriver(fakeHid([], [inputOnly, pidInterface]).api, new FakeClock().deps);
  assert.equal(await reconn.reconnect(), "PXN V99 FFB");
  assert.equal(reconn.status.state, "ready");
});
await test("connect(): a non-PID pick (plain gamepad) is unsupported", async () => {
  const dev = new FakeHidDevice([{ usagePage: 0x01, usage: 0x05 }]);
  const ffb = new WheelDriver(fakeHid([dev]).api, new FakeClock().deps);
  assert.equal(await ffb.connect(), null);
  assert.equal(ffb.status.state, "unsupported");
});
await test("connect(): requestDevice throwing (no user gesture) is an error status", async () => {
  const api = fakeHid([]).api;
  api.requestDevice = async () => {
    throw new Error("Must be handling a user gesture to show a permission request.");
  };
  const ffb = new WheelDriver(api, new FakeClock().deps);
  assert.equal(await ffb.connect(), null);
  assert.equal(ffb.status.state, "error");
  assert.match(ffb.status.message ?? "", /user gesture/);
});
await test("reconnect(): reuses a granted PID device without a prompt, skips others, null when none", async () => {
  const pad = new FakeHidDevice([{ usagePage: 0x01, usage: 0x05 }]);
  pad.productName = "Pad";
  const dev = wheel();
  let prompted = false;
  const { api } = fakeHid([], [pad, dev]);
  api.requestDevice = async () => {
    prompted = true;
    return [];
  };
  const ffb = new WheelDriver(api, new FakeClock().deps);
  assert.equal(await ffb.reconnect(), "Fake DD Base");
  assert.equal(prompted, false);
  assert.equal(ffb.status.state, "ready");
  const none = new WheelDriver(fakeHid([], [pad]).api, new FakeClock().deps);
  assert.equal(await none.reconnect(), null);
  assert.equal(none.status.state, "idle");
});
await test("reconnect(): a granted DualSense-style device (output reports, no PID) or an unlisted Logitech stays idle, not fatal", async () => {
  const dualSense = new FakeHidDevice([
    {
      usagePage: 0x01,
      usage: 0x05,
      inputReports: [{ reportId: 1, items: [variable([X], 8, 1, 0, 255)] }],
      outputReports: [{ reportId: 2, items: [variable([(0xff00 << 16) | 0x22], 8, 47, 0, 255)] }],
    },
  ]);
  dualSense.vendorId = 0x054c;
  dualSense.productId = 0x0ce6;
  dualSense.productName = "DualSense Wireless Controller";
  const dfp = logitech(0xc298, "Driving Force Pro");
  const ffb = new WheelDriver(fakeHid([], [dualSense, dfp]).api, new FakeClock().deps);
  assert.equal(await ffb.reconnect(), null);
  assert.equal(ffb.status.state, "idle");
  assert.equal(ffb.status.message, PAIR_MESSAGE);
  assert.equal(isFatalStatus(ffb.status), false);
  for (const d of [dualSense, dfp]) {
    assert.equal(d.opened, false);
    assert.equal(d.log.length, 0);
  }
});
await test("reconnect(): a granted listed Logitech wheel reopens", async () => {
  const g29 = logitech(0xc24f, "G29");
  const ffb = new WheelDriver(fakeHid([], [g29]).api, new FakeClock().deps);
  assert.equal(await ffb.reconnect(), "G29");
  assert.equal(ffb.status.state, "ready");
});
await test("load without a grant: reconnect() never prompts, stays idle and asks for a Connect click", async () => {
  let prompted = 0;
  const { api } = fakeHid([wheel()], []);
  api.requestDevice = async () => {
    prompted++;
    return [];
  };
  const ffb = new WheelDriver(api, new FakeClock().deps);
  let notified = 0;
  const unsubscribe = ffb.subscribe(() => notified++);
  assert.equal(await ffb.reconnect(), null);
  assert.equal(prompted, 0);
  assert.equal(ffb.getStatus().state, "idle");
  assert.equal(ffb.getStatus().message, PAIR_MESSAGE);
  assert.equal(isFatalStatus(ffb.getStatus()), false);
  assert.equal(notified, 1);
  unsubscribe();
});
await test("connect(): requestDevice runs synchronously inside the call (the click's user activation)", async () => {
  let prompted = false;
  const dev = wheel();
  const { api } = fakeHid([dev]);
  api.requestDevice = async () => {
    prompted = true;
    return [dev];
  };
  const ffb = new WheelDriver(api, new FakeClock().deps);
  const p = ffb.connect();
  assert.equal(prompted, true, "requestDevice called before connect() yields");
  assert.equal(await p, "Fake DD Base");
});
await test("connect() during a load-time reconnect still opens the picked wheel", async () => {
  const dev = wheel();
  const { api } = fakeHid([dev], []);
  let releaseGetDevices: () => void = () => {};
  api.getDevices = () => new Promise((resolve) => (releaseGetDevices = () => resolve([])));
  const ffb = new WheelDriver(api, new FakeClock().deps);
  const loading = ffb.reconnect();
  const clicked = ffb.connect();
  releaseGetDevices();
  assert.equal(await loading, null);
  assert.equal(await clicked, "Fake DD Base");
  assert.equal(ffb.status.state, "ready");
  // the effect re-running reconnect() while ready keeps the session
  assert.equal(await ffb.reconnect(), "Fake DD Base");
  assert.equal(dev.opened, true);
});
await test("connect(): cancelling the picker keeps a wheel that is already running", async () => {
  const dev = wheel();
  const { api } = fakeHid([dev]);
  const ffb = new WheelDriver(api, new FakeClock().deps);
  await ffb.connect();
  api.requestDevice = async () => [];
  assert.equal(await ffb.connect(), "Fake DD Base");
  assert.equal(ffb.status.state, "ready");
});
await test("fatal statuses: unsupported / write failures are fatal, dispose() keeps the reason", async () => {
  const nonFfb = new FakeHidDevice([{ usagePage: 0x01, usage: 0x05 }]);
  nonFfb.productName = "Gamepad";
  const unsupportedFfb = new WheelDriver(fakeHid([nonFfb]).api, new FakeClock().deps);
  await unsupportedFfb.connect();
  assert.equal(isFatalStatus(unsupportedFfb.status), true);
  await unsupportedFfb.dispose();
  assert.match(unsupportedFfb.status.message ?? "", /HID PID/);

  const dev = wheel();
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([dev]).api, clock.deps);
  await ffb.connect();
  dev.failSends = true;
  for (let i = 0; i < 3; i++) {
    clock.advance(10);
    ffb.setForce(i % 2 === 0 ? 0.6 : -0.6);
    await flush();
    await flush();
  }
  assert.equal(ffb.status.state, "error");
  assert.match(ffb.status.message ?? "", /Force feedback stopped/);
  await ffb.dispose();
  assert.equal(ffb.status.state, "error");
  // a clean dispose of a ready wheel goes back to idle
  const ok = new WheelDriver(fakeHid([wheel()]).api, new FakeClock().deps);
  await ok.connect();
  await ok.dispose();
  assert.equal(ok.status.state, "idle");
  assert.equal(isFatalStatus({ state: "idle", code: "none-selected", device: null, message: PAIR_MESSAGE }), false);
});
await test("disconnect event for the open device -> idle, writes stop", async () => {
  const dev = wheel();
  const { api, listeners } = fakeHid([dev]);
  const ffb = new WheelDriver(api, new FakeClock().deps);
  await ffb.connect();
  const other = new FakeHidDevice([]);
  other.productId = 0x9999;
  for (const l of listeners) l({ device: other }); // another device: ignored
  assert.equal(ffb.status.state, "ready");
  for (const l of listeners) l({ device: dev });
  assert.equal(ffb.status.state, "idle");
  const before = dev.forceWrites.length;
  ffb.setForce(0.9);
  await flush();
  assert.equal(dev.forceWrites.length, before);
});
await test(`a power-cycled wheel is re-opened ${HOTPLUG_DELAY_MS} ms after it comes back`, async () => {
  const dev = wheel();
  const clock = new FakeClock();
  const { api, listeners, connectListeners } = fakeHid([], [dev]);
  const ffb = new WheelDriver(api, clock.deps);
  assert.equal(await ffb.reconnect(), "Fake DD Base");
  for (const l of listeners) l({ device: dev });
  assert.equal(ffb.status.state, "idle");
  dev.opened = false;
  // A multi-interface base announces each interface: one re-open, after the last
  for (const l of [...connectListeners]) l({ device: dev });
  clock.advance(HOTPLUG_DELAY_MS - 500);
  for (const l of [...connectListeners]) l({ device: dev });
  clock.advance(HOTPLUG_DELAY_MS - 1);
  await settle();
  assert.equal(ffb.status.state, "idle", "not before the wheel has settled");
  clock.advance(1);
  await settle();
  assert.equal(ffb.status.state, "ready");
  assert.equal(clock.timers.length, 0, "one re-open, no second one queued");
  // After dispose a wheel coming back is left alone
  await ffb.dispose();
  assert.equal(connectListeners.length, 0);
});
await test(`a wheel that restarts within a minute of its setup ${RESTART_LIMIT} times in a row is not set up again until Connect`, async () => {
  const dev = wheel();
  const clock = new FakeClock();
  const { api, listeners, connectListeners } = fakeHid([dev], [dev]);
  const ffb = new WheelDriver(api, clock.deps);
  let setups = 0;
  ffb.subscribe(() => {
    if (ffb.status.state === "ready") setups++;
  });
  /** The base drops off `after` ms into its session, comes back, and is re-opened if the driver still wants it */
  const restart = async (after: number) => {
    clock.advance(after);
    for (const l of [...listeners]) l({ device: dev });
    dev.opened = false;
    for (const l of [...connectListeners]) l({ device: dev });
    clock.advance(HOTPLUG_DELAY_MS);
    await settle();
  };
  assert.equal(await ffb.reconnect(), "Fake DD Base");
  assert.equal(setups, 1);
  await restart(5000);
  assert.equal(ffb.status.state, "ready", "one restart: set up again");
  assert.equal(setups, 2);
  await restart(5000);
  assert.equal(ffb.status.state, "error");
  assert.match(ffb.status.message ?? "", /restarted 2 times in a row within a minute of its force-feedback setup/);
  // The app switches Browser connection off on a fatal status, and that toggle is what calls connect() again
  assert.match(ffb.status.message ?? "", /connect again to try once more/);
  assert.ok(isFatalStatus(ffb.status), "fatal, so the app can tell");
  assert.equal(setups, 2, "not set up a third time");
  assert.equal(connectListeners.length, 0, "a later connect event is not listened to");
  assert.equal(clock.timers.length, 0);
  assert.ok((await ffb.diagnose()).includes("disconnect event: Fake DD Base, 5.0 s after its setup"));

  // A Connect click clears the count: one quick restart after it is set up again
  assert.equal(await ffb.connect(), "Fake DD Base");
  assert.equal(setups, 3);
  await restart(5000);
  assert.equal(ffb.status.state, "ready");
  assert.equal(setups, 4);
  // A session that lasts the window is not a restart: the count starts again
  await restart(RESTART_WINDOW_MS);
  assert.equal(ffb.status.state, "ready");
  await restart(5000);
  assert.equal(ffb.status.state, "ready", "one quick restart since the long session");
  assert.equal(setups, 6);
  await ffb.dispose();
});
await test("a connect event re-opens only what the driver can drive: a listed Logitech wheel yes, a DualSense or the DFP never", async () => {
  const g29 = logitech(0xc24f, "G29");
  const clock = new FakeClock();
  const { api, listeners, connectListeners } = fakeHid([], [g29]);
  const ffb = new WheelDriver(api, clock.deps);
  assert.equal(await ffb.reconnect(), "G29");
  for (const l of listeners) l({ device: g29 });
  assert.equal(ffb.status.state, "idle");
  const dualSense = new FakeHidDevice([
    { usagePage: 0x01, usage: 0x05, outputReports: [{ reportId: 2, items: [variable([(0xff00 << 16) | 0x22], 8, 47, 0, 255)] }] },
  ]);
  dualSense.vendorId = 0x054c;
  const dfp = logitech(0xc298, "Driving Force Pro");
  for (const d of [dualSense, dfp]) for (const l of [...connectListeners]) l({ device: d });
  assert.equal(clock.timers.length, 0, "no re-open scheduled for a device the driver would not drive");
  g29.opened = false;
  for (const l of [...connectListeners]) l({ device: g29 });
  assert.equal(clock.timers.length, 1);
  clock.advance(HOTPLUG_DELAY_MS);
  await settle();
  assert.equal(ffb.status.state, "ready");
  assert.equal(ffb.status.device, "G29");
  for (const d of [dualSense, dfp]) assert.equal(d.opened, false);
});
await test(`re-opening retries a failed setup up to ${SETUP_ATTEMPTS} times without a fatal status in between`, async () => {
  const dev = wheel();
  dev.failOpens = 2;
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([], [dev]).api, clock.deps);
  const states: string[] = [];
  ffb.subscribe(() => states.push(ffb.status.state));
  const p = ffb.reconnect();
  await settle();
  assert.equal(ffb.status.state, "connecting");
  assert.match(ffb.status.message ?? "", new RegExp(`2/${SETUP_ATTEMPTS}`));
  clock.advance(SETUP_RETRY_MS);
  await settle();
  assert.match(ffb.status.message ?? "", new RegExp(`3/${SETUP_ATTEMPTS}`));
  clock.advance(SETUP_RETRY_MS);
  await settle();
  assert.equal(await p, "Fake DD Base");
  assert.equal(ffb.status.state, "ready");
  assert.ok(!states.includes("error"), `never fatal on the way (${states.join(" → ")})`);
  // Every attempt failing: fatal only after the last one
  const dead = wheel();
  dead.failOpens = 99;
  const c2 = new FakeClock();
  const f2 = new WheelDriver(fakeHid([], [dead]).api, c2.deps);
  const p2 = f2.reconnect();
  for (let i = 1; i < SETUP_ATTEMPTS; i++) {
    await settle();
    assert.equal(f2.status.state, "connecting", `attempt ${i}`);
    c2.advance(SETUP_RETRY_MS);
  }
  assert.equal(await p2, null);
  assert.equal(f2.status.state, "error");
  // The user's own Connect click is not retried: it reports at once
  const once = wheel();
  once.failOpens = 1;
  const f3 = new WheelDriver(fakeHid([once]).api, new FakeClock().deps);
  assert.equal(await f3.connect(), null);
  assert.equal(f3.status.state, "error");
});
await test("dispose() during the retries ends them at once and leaves the driver idle", async () => {
  const dev = wheel();
  dev.failOpens = 99;
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([], [dev]).api, clock.deps);
  const p = ffb.reconnect();
  await settle();
  assert.equal(ffb.status.state, "connecting");
  await ffb.dispose(); // no clock advance: the wait is cut short
  assert.equal(await p, null);
  assert.equal(ffb.status.state, "idle");
  assert.equal(clock.timers.length, 0);
});
await test("emergencyStop() (page unload): zero and Stop All go out synchronously, nothing after; resume() sets it up again", async () => {
  const dev = wheel();
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([dev], [dev]).api, clock.deps);
  await ffb.connect();
  clock.advance(5);
  ffb.setForce(0.7);
  await flush();
  dev.log.length = 0;
  ffb.emergencyStop(); // no await: the page may not get another turn
  assert.deepEqual(dev.log, [
    { kind: "out", id: 5, data: [3, 0, 0] }, // zero force on the effect's block
    { kind: "out", id: 12, data: [3] }, // stop all effects
  ]);
  assert.equal(clock.timers.length, 0, "the idle backstop went with the session");
  clock.advance(5);
  ffb.setForce(0.9);
  await flush();
  assert.equal(dev.log.length, 2, "the writer is dead: nothing after the stop");
  assert.equal(ffb.status.state, "idle");
  ffb.emergencyStop(); // twice is harmless
  assert.equal(dev.log.length, 2);
  // Back from the back/forward cache
  assert.equal(await ffb.resume(), "Fake DD Base");
  assert.equal(ffb.status.state, "ready");
  // A classic Logitech wheel gets what its teardown sends (the classic bytes): force off, rev LEDs off, 900° back,
  // centring spring on
  const g29 = logitech(0xc24f, "G29");
  const lg = new WheelDriver(fakeHid([g29]).api, new FakeClock().deps);
  lg.setRotationDeg(540);
  await lg.connect();
  g29.log.length = 0;
  lg.emergencyStop();
  assert.deepEqual(writes(g29), [CLASSIC.forceOff, CLASSIC.ledsOff, CLASSIC.range900, CLASSIC.springParamsFull, CLASSIC.springOn]);
  assert.equal(lg.status.state, "idle");
  // Disposed, a page coming back does not reopen the wheel
  await lg.dispose();
  assert.equal(await lg.resume(), null);
  assert.equal(g29.opened, false);
});
await test("dispose(): zero force, stop effect, free block, stop all, disable actuators, close", async () => {
  const dev = wheel();
  const ffb = new WheelDriver(fakeHid([dev]).api, new FakeClock().deps);
  await ffb.connect();
  dev.log.length = 0;
  await ffb.dispose();
  assert.deepEqual(dev.log, [
    { kind: "out", id: 5, data: [3, 0, 0] },
    { kind: "out", id: 10, data: [3, 3, 0] }, // Op Effect Stop (loop count unset)
    { kind: "out", id: 11, data: [3] }, // block free
    { kind: "out", id: 12, data: [3] }, // stop all effects
    { kind: "out", id: 12, data: [2] }, // disable actuators
  ]);
  assert.equal(dev.opened, false);
  assert.equal(ffb.status.state, "idle");
});
await test("teardown tolerates a device that vanished", async () => {
  const cols = pidCollections();
  const dev = new FakeHidDevice(cols, asLayout(cols).blockLoad);
  const res = await setupPidDevice(dev, { deps: new FakeClock().deps });
  assert.ok(res.ok);
  if (!res.ok) return;
  dev.failSends = true;
  await teardownPidSession(res.session); // must not throw
});
await test("describeHidDevice: ids, raw descriptor, each PID report with its fields, what is missing", () => {
  const text = describeHidDevice(wheel());
  assert.match(text, /Fake DD Base/);
  assert.match(text, /output report 5 \(24 bits\)/, "raw descriptor");
  assert.match(text, /Set Constant Force: report 5, 24 bits/);
  assert.match(text, /MAGNITUDE\s+bit\s+8, 16 bits, -10000\.\.10000 signed/);
  assert.match(text, /PID Block Load: report 18/);
  assert.match(text, /Set Condition: MISSING/);
  assert.match(text, /Effect types: ET_CONSTANT_FORCE/);
  const pad = new FakeHidDevice([{ usagePage: 0x01, usage: 0x05 }]);
  assert.match(describeHidDevice(pad), /HID PID: no usable Set Constant Force/);
});
await test("diagnose(): status, session, granted devices, setup traffic; the force stream stays out of it", async () => {
  const dev = wheel();
  const clock = new FakeClock();
  const pad = new FakeHidDevice([{ usagePage: 0x01, usage: 0x05 }]);
  pad.productName = "Button box";
  const ffb = new WheelDriver(fakeHid([dev], [pad, dev]).api, clock.deps);
  await ffb.connect();
  const report = await ffb.diagnose();
  assert.match(report, /Status: ready \(ready\) \| Fake DD Base/);
  assert.match(report, /Session: pid driver, constant force on effect block 3/);
  assert.match(report, /Granted devices: 2/);
  assert.match(report, /--- Fake DD Base \(in use, the one reconnect picks\)/);
  assert.match(report, /--- Button box\n/);
  assert.match(report, /feature out id\s+17/, "Create New Effect");
  assert.match(report, /feature in\s+id\s+18\s+03 01/, "Block Load reply: block 3, success");
  assert.match(report, /out\s+id\s+12\s+04/, "device reset");
  assert.match(report, /setup ok: pid driver, constant force on effect block 3, hardware damper none/);
  assert.match(report, /setup Fake DD Base \[1234:5678\] with the HID PID driver \(generic profile\)/);
  /** Report lines of the setup and teardown traffic, not the stream section after it */
  const traffic = (r: string) =>
    r.split("Stream writes")[0]!.split("\n").filter((l) => /\b(out|feature (in|out))\s+id/.test(l)).length;
  const before = traffic(report);
  assert.match(report, /Stream writes \(force, condition effects, LEDs\): 0 sent, 0 failed/);
  const setupForceWrites = dev.forceWrites.length;
  for (let i = 0; i < 300; i++) {
    clock.advance(3);
    ffb.setForce(Math.sin(i / 10));
    await flush();
  }
  assert.ok(dev.forceWrites.length > 100, "the stream did play");
  const after = await ffb.diagnose();
  assert.equal(traffic(after), before, "no force writes in the setup traffic");
  const sent = Number(/Stream writes [^:]+: (\d+) sent, 0 failed/.exec(after)?.[1]);
  assert.equal(sent, dev.forceWrites.length - setupForceWrites, "every force write after setup counted");
  const streamLines = after.split("Stream writes")[1]!.split("\n").filter((l) => /out id\s+5\s+03 /.test(l));
  assert.equal(streamLines.length, HID_STREAM_TRACE_SIZE, "the last force writes, block 3");
  await ffb.dispose();
  assert.match(await ffb.diagnose(), /teardown[\s\S]*out\s+id\s+12\s+02/, "teardown traffic (disable actuators)");
});
await test("PID State input reports (effect playing, actuators enabled, …) are watched and shown; force keepalives are counted, not listed", async () => {
  // As the MOZA R9 Base declares it (there as report 2): block index, then 1-bit flags with a logical range of 0..0
  const flag = (u: number) => variable([u], 1, 1, 0, 0);
  const base = damperCollections();
  const node = base[1] as HidCollectionLike;
  const stateItems = [variable([pid(0x22)], 8, 1, 1, 10), ...[0x9f, 0xa0, 0xa4, 0xa6, 0x94].map((u) => flag(pid(u))), padding(3)];
  const cols: HidCollectionLike[] = [base[0] as HidCollectionLike, { ...node, inputReports: [{ reportId: 4, items: stateItems }] }];
  class StateDevice extends FakeHidDevice {
    listeners: ((e: HidInputReportEventLike) => void)[] = [];
    addEventListener(_t: "inputreport", l: (e: HidInputReportEventLike) => void) {
      this.listeners.push(l);
    }
    removeEventListener(_t: "inputreport", l: (e: HidInputReportEventLike) => void) {
      this.listeners = this.listeners.filter((x) => x !== l);
    }
    emit(reportId: number, bytes: number[]) {
      for (const l of this.listeners) l({ reportId, data: new DataView(new Uint8Array(bytes).buffer) });
    }
  }
  const dev = new StateDevice(cols, asLayout(cols).blockLoad);
  dev.laterBlocks = [4];
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([dev]).api, clock.deps);
  await ffb.connect();
  assert.equal(dev.listeners.length, 1, "listening to the wheel's input reports");
  dev.emit(1, [0, 0, 0]); // a joystick report: ignored
  dev.emit(4, [3, 0b00110]); // block 3: paused no, actuators enabled yes, safety switch yes, power no, playing no
  dev.emit(4, [3, 0b00110]);
  dev.emit(4, [3, 0b11010]); // actuators enabled, power yes, playing yes, safety switch no
  for (const f of [0.5, 0.5, 0.5, -0.25]) {
    clock.advance(FORCE_KEEPALIVE_MS);
    ffb.setForce(f);
    await flush();
  }
  const report = await ffb.diagnose();
  assert.match(report, /PID State input report 4: 3 received/);
  assert.match(report, /block 3: effect playing no, device paused no, actuators enabled yes, safety switch yes, actuator power no/);
  assert.match(report, /block 3: effect playing yes, device paused no, actuators enabled yes, safety switch no, actuator power yes/);
  assert.match(report, /Stream writes [^:]+: 4 sent, 0 failed/, "keepalives counted");
  const listed = report.split("Stream writes")[1]!.split("PID State")[0]!.split("\n").filter((l) => /out id\s+5 /.test(l));
  assert.equal(listed.length, 2, "0.5 once (its keepalives not listed), then -0.25");
  await ffb.dispose();
  assert.equal(dev.listeners.length, 0, "stops listening once the wheel is let go");
});
await test(`the trace keeps the last ${HID_TRACE_SIZE} lines, and a failed setup is still described`, async () => {
  const dev = wheel();
  const clock = new FakeClock();
  const ffb = new WheelDriver(fakeHid([dev], [dev]).api, clock.deps);
  for (let i = 0; i < 6; i++) {
    await ffb.connect();
    await ffb.dispose();
  }
  const lines = (await ffb.diagnose()).split("\n");
  const start = lines.findIndex((l) => l.startsWith("Setup and teardown traffic"));
  const end = lines.findIndex((l) => l.startsWith("Stream writes"));
  // The traffic lines, then the blank line before the stream section
  assert.equal(end - start - 2, HID_TRACE_SIZE);
  const broken = wheel();
  broken.blockStatus = 2; // effect memory full
  const f2 = new WheelDriver(fakeHid([broken]).api, new FakeClock().deps);
  assert.equal(await f2.connect(), null);
  const r2 = await f2.diagnose();
  assert.match(r2, /Status: error/);
  assert.match(r2, /--- Fake DD Base \(last tried/);
  assert.match(r2, /setup failed: The wheel has no free effect memory/);
  assert.match(r2, /Set Constant Force: report 5/);
});
await test("describeHidDevice / diagnose(): a classic Logitech wheel, a refused Logitech device and a PID quirk are named", async () => {
  const g29 = logitech(0xc24f, "G29");
  assert.match(describeHidDevice(g29), /HID PID: none\. Logitech G29: driven with the classic Logitech commands on output report 0 \(7 bytes\)/);
  assert.match(describeHidDevice(logitech(0xc298, "Driving Force Pro")), /HID PID: none\. Only the Logitech .*G920 and G923 for Xbox.* web page/);
  const pxn = wheel();
  pxn.vendorId = 0x11ff;
  pxn.productId = 0x3245;
  assert.match(describeHidDevice(pxn), /PID profile: PXN V10 \/ V99/);
  assert.match(describeHidDevice(wheel()), /PID profile: generic/);
  const ffb = new WheelDriver(fakeHid([g29], [g29]).api, new FakeClock().deps);
  ffb.setRotationDeg(540);
  await ffb.connect();
  const report = await ffb.diagnose();
  assert.match(report, /Session: logitech-classic driver, G29, range set from the rotation setting/);
  assert.match(report, /setup G29 \[046d:c24f\] with the Logitech classic driver \(G29\)/);
  assert.match(report, /out\s+id\s+0\s+f5 00 00 00 00 00 00/, "spring off traced");
  assert.match(report, /out\s+id\s+0\s+f8 81 1c 02 00 00 00/, "range 540 traced");
  await ffb.dispose();
  assert.match(await ffb.diagnose(), /teardown[\s\S]*out\s+id\s+0\s+14 00 00 00 00 00 00/, "teardown traffic (centring spring on)");
});
await test("describeHidDevice / diagnose(): a HID++ wheel, its session, and the replies traced with the messages", async () => {
  const g920 = new FakeHidppWheel();
  assert.match(
    describeHidDevice(g920),
    /HID PID: none\. Logitech G920: driven with HID\+\+ force feedback \(feature 0x8123\) on long report 0x11 \(20 bytes\), very long report 0x12 \(64 bytes\)/
  );
  assert.match(describeHidDevice(new FakeHidppWheel(0xc262, "G920", hidppCollections({ veryLong: false }))), /no very long report/);
  const ffb = new WheelDriver(fakeHid([g920], [g920]).api, new FakeClock().deps);
  ffb.setRotationDeg(540);
  await ffb.connect();
  const report = await ffb.diagnose();
  assert.match(report, /setup G920 Driving Force Racing Wheel \[046d:c262\] with the Logitech HID\+\+ driver \(G920\)/);
  assert.match(
    report,
    /Session: logitech-hidpp driver \(HID\+\+ 2\.0\), G920, feature 0x8123 at index 0x0b, constant force in slot 2 of 3, centring spring in slot 1, rotation 900° at setup \(changed from the rotation setting\), global gain ffff/
  );
  assert.match(report, /out\s+id\s+17\s+ff 00 0a 81 23/, "the lookup traced");
  assert.match(report, /in\s+id\s+17\s+ff 00 0a 0b/, "its reply traced");
  await ffb.dispose();
  assert.match(await ffb.diagnose(), /teardown[\s\S]*out\s+id\s+18\s+ff 0b 2a 01 86 00 00 00 00 7f ff 1f ff/, "the centring spring given back");
});
await test("isSupported(): false without navigator.hid (Node)", () => {
  assert.equal(WheelDriver.isSupported(), false);
  const ffb = new WheelDriver();
  assert.equal(ffb.status.state, "unsupported");
});

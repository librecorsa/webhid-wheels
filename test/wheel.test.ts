// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** The public API: the sign, the cap and every guard of `Wheel` */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  connectWheel,
  createWheel,
  IDLE_ZERO_MS,
  isWebHidSupported,
  reconnectWheel,
  WheelError,
  type PageEvents,
  type WheelOptions,
} from "../dist/index.js";
import { parsePidLayout, PID, unpackReport } from "../dist/protocol.js";
import { fakeHid, FakeClock, FakeHidDevice, logitech, pidCollections, settle, wheel } from "./fakes.ts";

const layout = parsePidLayout(pidCollections())!;
/** The PID magnitude (−10000..10000) of the last constant force written; + pushes the rim left */
const magnitude = (dev: FakeHidDevice) => {
  const w = dev.forceWrites.at(-1);
  assert.ok(w, "a force was written");
  return unpackReport(layout.constantForce, new Uint8Array(w.data))[PID.MAGNITUDE];
};

function fakePage() {
  const listeners = new Map<string, ((e: any) => void)[]>();
  const target = (scope: string) => ({
    addEventListener(type: string, l: (e: any) => void) {
      listeners.set(scope + type, [...(listeners.get(scope + type) ?? []), l]);
    },
    removeEventListener(type: string, l: (e: any) => void) {
      listeners.set(scope + type, (listeners.get(scope + type) ?? []).filter((x) => x !== l));
    },
  });
  const document = { ...target("d."), visibilityState: "visible" };
  const page: PageEvents = { window: target("w."), document };
  return {
    page,
    fire(name: string, e: unknown = {}) {
      for (const l of listeners.get(name) ?? []) l(e);
    },
    hide() {
      document.visibilityState = "hidden";
      this.fire("d.visibilitychange");
    },
    show() {
      document.visibilityState = "visible";
      this.fire("d.visibilitychange");
    },
    count: () => [...listeners.values()].reduce((n, l) => n + l.length, 0),
  };
}

async function ready(options: WheelOptions = {}, dev = wheel()) {
  const clock = new FakeClock();
  const hid = fakeHid([dev], [dev]);
  const page = fakePage();
  const w = createWheel({ hid: hid.api, deps: clock.deps, page: page.page, maxForce: 1, ...options });
  assert.equal(await w.connect(), true);
  /** Sets a force, then lets the write and the 2 ms spacing after the one before it pass */
  const push = async (force: number) => {
    clock.advance(5);
    w.setForce(force);
    await settle();
    clock.advance(5);
    await settle();
  };
  const pass = async (ms: number) => {
    clock.advance(ms);
    await settle();
  };
  return { w, dev, clock, hid, page, push, pass };
}

await test("without WebHID: unsupported, and connectWheel says so", async () => {
  assert.equal(isWebHidSupported(), false);
  assert.equal(createWheel().status.code, "unsupported-browser");
  await assert.rejects(connectWheel(), (e) => e instanceof WheelError && e.code === "unsupported-browser");
  assert.equal(await reconnectWheel(), null);
});

await test("a closed picker rejects with none-selected and diagnostics", async () => {
  const hid = fakeHid([]);
  await assert.rejects(connectWheel({ hid: hid.api, page: null }), (e) => {
    assert.ok(e instanceof WheelError);
    assert.equal(e.code, "none-selected");
    assert.match(e.diagnostics, /webhid-wheels/);
    return true;
  });
  assert.equal(hid.connectListeners.length, 0, "no hotplug listener is left");
});

await test("a refused open names the vendor, for the udev rule", async () => {
  const dev = wheel();
  dev.failOpens = 1;
  await assert.rejects(connectWheel({ hid: fakeHid([dev]).api, deps: new FakeClock().deps, page: null }), (e) => {
    assert.ok(e instanceof WheelError);
    assert.equal(e.code, "open-refused");
    assert.equal(e.vendorId, 0x1234);
    return true;
  });
});

await test("reconnectWheel: null with nothing allowed, the wheel when one is", async () => {
  assert.equal(await reconnectWheel({ hid: fakeHid([]).api, page: null }), null);
  const dev = wheel();
  const w = await reconnectWheel({ hid: fakeHid([], [dev]).api, page: null });
  assert.equal(w?.status.state, "ready");
  assert.equal(w?.protocol, "hid-pid");
  assert.equal(w?.name, "Fake DD Base");
  assert.deepEqual([w?.hasDamper, w?.hasRevLights, w?.hasRotation], [false, false, false]);
  await w?.close();
});

await test("+ turns the rim right: a PID wheel gets a negative magnitude; invert flips it", async () => {
  const { w, dev, push } = await ready();
  await push(0.5);
  assert.equal(magnitude(dev), -5000);
  w.invert = true;
  await push(0.5);
  assert.equal(magnitude(dev), 5000);
  await w.close();
});

await test("a classic Logitech wheel: + is a level under the middle", async () => {
  const dev = logitech(0xc24f, "G29");
  const { w, push } = await ready({}, dev);
  assert.equal(w.protocol, "logitech-classic");
  assert.equal(w.info?.vendorId, 0x046d);
  await push(1);
  assert.deepEqual(dev.log.at(-1)?.data.slice(0, 3), [0x11, 0x08, 0x00]);
  await w.close();
});

await test("without maxForce the force stops at 30 %", async () => {
  const { w, dev, push } = await ready({ maxForce: undefined });
  assert.equal(w.maxForce, 0.3);
  await push(1);
  assert.equal(magnitude(dev), -3000);
  await w.close();
});

await test("maxForce caps, a lower one applies to the held force at once, and junk is no force", async () => {
  const { w, dev, push, pass } = await ready({ maxForce: 0.4 });
  await push(1);
  assert.equal(magnitude(dev), -4000);
  w.maxForce = 0.1;
  await pass(0);
  assert.equal(magnitude(dev), -1000);
  w.maxForce = Number.NaN;
  assert.equal(w.maxForce, 0);
  await pass(0);
  assert.equal(magnitude(dev), 0);
  w.maxForce = 1;
  await push(Number.NaN);
  await push(Number.POSITIVE_INFINITY);
  assert.equal(magnitude(dev), 0);
  await push(-7);
  assert.equal(magnitude(dev), 10000);
  await w.close();
});

await test("a force that is not renewed stops, even while other calls keep coming", async () => {
  const { w, dev, push, pass } = await ready();
  await push(0.5);
  for (let t = 0; t < IDLE_ZERO_MS + 100; t += 50) {
    await pass(50);
    w.setDamper(0.2);
    w.setRevLights(3);
  }
  assert.equal(magnitude(dev), 0);
  await w.close();
});

await test("a renewed force stays", async () => {
  const { w, dev, push } = await ready();
  for (let t = 0; t < 1000; t += 100) {
    await push(0.5);
    assert.equal(magnitude(dev), -5000);
  }
  await w.close();
});

await test("a hidden tab stops the force and keeps it off until the tab is back", async () => {
  const { w, dev, page, push, pass } = await ready();
  await push(0.5);
  page.hide();
  await pass(0);
  assert.equal(magnitude(dev), 0);
  await push(0.5);
  w.maxForce = 0.5;
  await pass(5);
  assert.equal(magnitude(dev), 0);
  page.show();
  await pass(5);
  assert.equal(magnitude(dev), 0, "nothing comes back by itself");
  await push(0.5);
  assert.equal(magnitude(dev), -5000);
  await w.close();
});

await test("pagehide: the stop commands go out at once; a page back from the cache sets the wheel up again", async () => {
  const { w, dev, page, push, pass } = await ready();
  await push(0.5);
  const before = dev.log.length;
  page.fire("w.pagehide");
  // Synchronous: nothing awaited between the event and the writes
  const sent = dev.log.slice(before);
  assert.ok(sent.some((l) => l.kind === "out" && l.id === 5 && l.data[1] === 0 && l.data[2] === 0), "zero force");
  assert.equal(w.status.state, "idle");
  await pass(5);
  page.fire("w.pageshow", { persisted: true });
  await pass(5);
  assert.equal(w.status.state, "ready");
  assert.equal(magnitude(dev), 0);
  await w.close();
});

await test("unplug: no more writes, and the force asked before is not sent to the wheel that comes back", async () => {
  const { w, dev, hid, page, push, pass } = await ready();
  await push(0.5);
  for (const l of [...hid.listeners]) l({ device: dev });
  await settle();
  assert.equal(w.status.code, "disconnected");
  assert.equal(w.protocol, null);
  const before = dev.log.length;
  await push(0.5);
  page.fire("d.visibilitychange");
  w.maxForce = 0.2;
  assert.equal(dev.log.length, before);
  for (const l of [...hid.connectListeners]) l({ device: dev });
  for (let i = 0; i < 40 && w.status.state !== "ready"; i++) await pass(100);
  assert.equal(w.status.state, "ready");
  w.maxForce = 0.1;
  await pass(5);
  assert.ok(dev.log.slice(before).every((l) => !(l.kind === "out" && l.id === 5 && (l.data[1] !== 0 || l.data[2] !== 0))));
  await w.close();
});

await test("a force asked before the wheel is ready is not kept", async () => {
  const dev = wheel();
  const clock = new FakeClock();
  const w = createWheel({ hid: fakeHid([dev]).api, deps: clock.deps, page: null });
  w.setForce(1);
  await w.connect();
  w.maxForce = 0.5;
  await settle();
  assert.ok(dev.forceWrites.every((x) => unpackReport(layout.constantForce, new Uint8Array(x.data))[PID.MAGNITUDE] === 0));
  await w.close();
});

await test("close: zero force, device closed, listeners gone, later calls ignored, safe to repeat", async () => {
  const { w, dev, page, hid, push } = await ready();
  await push(0.5);
  const closing = w.close();
  assert.equal(w.close(), closing);
  await closing;
  assert.equal(dev.opened, false);
  assert.equal(magnitude(dev), 0);
  assert.equal(page.count(), 0);
  assert.equal(hid.listeners.length + hid.connectListeners.length, 0);
  const before = dev.log.length;
  await push(1);
  w.setRevLights(31);
  w.setDamper(1);
  w.setFriction(1);
  assert.equal(await w.connect(), false);
  assert.equal(await w.reconnect(), false);
  assert.equal(dev.log.length, before);
});

await test("status listeners hear the changes and can leave; one that throws breaks nothing", async () => {
  const dev = wheel();
  const seen: string[] = [];
  const thrown: unknown[] = [];
  const real = globalThis.queueMicrotask;
  globalThis.queueMicrotask = (fn) => {
    try {
      fn();
    } catch (e) {
      thrown.push(e);
    }
  };
  try {
    const w = createWheel({ hid: fakeHid([dev]).api, deps: new FakeClock().deps, page: null });
    w.onStatus(() => {
      throw new Error("app bug");
    });
    const off = w.onStatus((s) => seen.push(s.state));
    assert.equal(await w.connect(), true);
    assert.deepEqual(seen, ["connecting", "ready"]);
    off();
    await w.close();
    assert.equal(seen.length, 2);
    assert.ok(thrown.length > 0);
    assert.equal(dev.opened, false);
  } finally {
    globalThis.queueMicrotask = real;
  }
});

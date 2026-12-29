// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** The force limiter, the rev light mask, the wheel list and the package's own facts */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  createForceLimiter,
  gamepadUsbIds,
  IDLE_ZERO_MS,
  KNOWN_DEVICES,
  lookupWheel,
  revLightMask,
  VERSION,
  WHEEL_SUPPORT,
  wheelSupport,
} from "../dist/index.js";
import { LOGITECH_CLASSIC_WHEELS, LOGITECH_HIDPP_WHEELS, LOGITECH_VENDOR_ID, THRUSTMASTER_VENDOR_ID, THRUSTMASTER_WHEELS } from "../dist/protocol.js";

await test("limiter: the first force is zero, then it fades in over the soft start", () => {
  const l = createForceLimiter({ maxChangePerSecond: Infinity, softStartS: 0.3 });
  assert.equal(l.next(1, 1000), 0);
  assert.equal(l.next(1, 1150), 0.5);
  assert.equal(l.next(1, 1300), 1);
});

await test("limiter: cap, slew limit up, letting go at once, a change of side starts from zero", () => {
  const l = createForceLimiter({ maxForce: 0.5, maxChangePerSecond: 2, softStartS: 0 });
  assert.equal(l.next(1, 0), 0);
  assert.equal(l.next(1, 100), 0.2);
  assert.equal(l.next(1, 200), 0.4);
  assert.equal(l.next(1, 300), 0.5);
  assert.equal(l.next(0.1, 310), 0.1);
  assert.equal(l.next(-1, 410), -0.2);
  assert.equal(l.next(Number.NaN, 420), 0);
});

await test("limiter: a pause or a reset starts over", () => {
  const l = createForceLimiter({ softStartS: 0.3 });
  l.next(1, 0);
  l.next(1, 200);
  assert.equal(l.next(1, 200 + IDLE_ZERO_MS + 1), 0);
  l.next(1, 600);
  l.reset();
  assert.equal(l.next(1, 610), 0);
  assert.throws(() => createForceLimiter({ maxChangePerSecond: 0 }), RangeError);
});

await test("rev lights: one per fifth of the range, all five flashing at the top", () => {
  const range = [6000, 7000] as const;
  assert.equal(revLightMask(5999, range, 0), 0);
  assert.equal(revLightMask(6000, range, 0), 0b00001);
  assert.equal(revLightMask(6500, range, 0), 0b00111);
  assert.equal(revLightMask(6999, range, 0), 0b11111);
  assert.equal(revLightMask(7000, range, 0), 31);
  assert.equal(revLightMask(7000, range, 125), 0);
  assert.equal(revLightMask(Number.NaN, range, 0), 0);
  assert.equal(revLightMask(6500, [7000, 7000], 0), 0);
});

await test("wheel list: every wheel with its own command set is listed as not tested or better", () => {
  const driven = [
    ...LOGITECH_CLASSIC_WHEELS.map((m) => [LOGITECH_VENDOR_ID, m.productId]),
    ...LOGITECH_HIDPP_WHEELS.map((m) => [LOGITECH_VENDOR_ID, m.productId]),
    ...THRUSTMASTER_WHEELS.map((m) => [THRUSTMASTER_VENDOR_ID, m.productId]),
  ] as [number, number][];
  for (const [vendorId, productId] of driven) {
    const support = wheelSupport(vendorId, productId);
    assert.ok(support && support.level !== "no", `${vendorId.toString(16)}:${productId.toString(16)}`);
  }
});

await test("wheel list: ids are unique and lookups work", () => {
  const ids = KNOWN_DEVICES.map((d) => `${d.vendorId}:${d.productId}`);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(WHEEL_SUPPORT.length > 0);
  assert.equal(lookupWheel(0x346e, 0x0002).vendorId, 0x346e);
  assert.deepEqual(gamepadUsbIds("Fake Wheel (STANDARD GAMEPAD Vendor: 046d Product: c24f)"), { vendorId: 0x046d, productId: 0xc24f });
  assert.equal(gamepadUsbIds("nothing"), null);
});

await test("VERSION is the package's", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(VERSION, pkg.version);
});

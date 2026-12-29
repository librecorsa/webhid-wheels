// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** An optional helper for the force an app is about to send: a cap, a slew limit and a soft start */
import { IDLE_ZERO_MS } from "./driver.js";

export interface ForceLimiterOptions {
  /** Cap on the force, 0..1. Default 1 */
  maxForce?: number;
  /** Fastest the force may grow, in full scales per second. Default 20; Infinity for no limit */
  maxChangePerSecond?: number;
  /** After the start, a reset or a pause, the force fades in over this long (s). Default 0.3; 0 for none */
  softStartS?: number;
}

export interface ForceLimiter {
  /**
   * The force to send for the one asked for (−1..1), once per frame. Letting go (towards zero) is never delayed; only a
   * growing force is slowed. A gap longer than the driver's idle stop starts over
   */
  next(force: number, nowMs?: number): number;
  /** The next call fades in again */
  reset(): void;
}

export function createForceLimiter(options: ForceLimiterOptions = {}): ForceLimiter {
  const unit = (v: number | undefined, fallback: number) => (v === undefined ? fallback : Math.min(1, Math.max(0, v)) || 0);
  const max = unit(options.maxForce, 1);
  const rate = options.maxChangePerSecond ?? 20;
  if (!(rate > 0)) throw new RangeError("maxChangePerSecond must be above 0");
  const softStartS = options.softStartS ?? 0.3;
  let startMs: number | null = null;
  let lastMs = 0;
  let out = 0;
  return {
    next(force, nowMs = performance.now()) {
      if (startMs === null || nowMs - lastMs > IDLE_ZERO_MS) {
        startMs = nowMs;
        lastMs = nowMs;
        out = 0;
      }
      const dtS = Math.max(0, nowMs - lastMs) / 1000;
      lastMs = nowMs;
      const u = softStartS > 0 ? Math.min(1, Math.max(0, (nowMs - startMs) / 1000 / softStartS)) : 1;
      const target = (Number.isFinite(force) ? Math.min(max, Math.max(-max, force)) : 0) * u * u * (3 - 2 * u);
      // A change of side lets go first, then grows from zero
      const from = target * out < 0 ? 0 : out;
      const grows = Math.abs(target) > Math.abs(from);
      const step = dtS > 0 ? rate * dtS : 0;
      out = grows ? from + Math.min(step, Math.max(-step, target - from)) : target;
      return out;
    },
    reset() {
      startMs = null;
      out = 0;
    },
  };
}

// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** Rev lights on a wheel that has them (Logitech G27, G29, G923 for PlayStation) */

export const REV_LIGHT_COUNT = 5;
/** Half-period of the all-lit flash at the shift point (ms) */
const BLINK_MS = 125;

/**
 * The mask (bit 0 = the first to light … bit 4 = the last) for `rpm` over a car's shift-light range: the first light at
 * the range's start, one more every fifth of it, and all five flashing from the shift point on
 */
export function revLightMask(rpm: number, range: readonly [number, number], nowMs: number): number {
  const [lo, hi] = range;
  if (!Number.isFinite(rpm) || rpm < lo || !(hi > lo)) return 0;
  if (rpm >= hi) return Math.floor(nowMs / BLINK_MS) % 2 === 0 ? (1 << REV_LIGHT_COUNT) - 1 : 0;
  const lit = Math.min(REV_LIGHT_COUNT, 1 + Math.floor(((rpm - lo) / (hi - lo)) * REV_LIGHT_COUNT));
  return (1 << lit) - 1;
}

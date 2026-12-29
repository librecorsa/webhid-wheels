// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** The HID PID wheel: one Constant Force effect kept alive and fed, plus the wheel's own condition effects */
import {
  bestEffort,
  defaultFfbDeps,
  errorMessage,
  failureCode,
  type FfbDeps,
  type HidCollectionLike,
  type HidDeviceLike,
  type SetupResult,
} from "./types.js";
import {
  buildReport,
  clamp,
  CONDITION_EFFECT,
  CONDITION_SATURATION,
  forceToRaw,
  getField,
  hasField,
  ordinalUsage,
  PAGE_DESKTOP,
  PAGE_ORDINAL,
  parsePidLayout,
  parseReport,
  PID,
  pidUsage,
  selectedUsage,
  selectorValue,
  unpackReport,
  writeBits,
  type ConditionKind,
  type OptionalConditionKind,
  type PidFieldEntry,
  type PidFieldLayout,
  type PidLayout,
  type PidReportLayout,
} from "./pid-descriptor.js";
import { gatherReports } from "./hid-report.js";
import { GENERIC_PID_PROFILE, pidProfileFor, pidUsageOrderFor, type PidProfile } from "./pid-profiles.js";
import { isThrustmasterRefused } from "./models.js";
import { NO_PID_MESSAGE, thrustmasterRefusal } from "./messages.js";
import { ForceWriter, type SessionBase } from "./writer.js";

/** Direction value for "along +X" (90 degrees, east) as a fraction of the direction field's range */
const DIRECTION_X_FRACTION = 0.25;

export interface PidSession extends SessionBase {
  kind: "pid";
  layout: PidLayout;
  /** Effect block holding the Constant Force effect */
  blockIndex: number;
  /** Effect block holding the hardware Damper condition effect; null when the wheel runs none */
  damperBlockIndex: number | null;
  /** Every condition effect running on the wheel (the damper included), each on its own block */
  conditionBlocks: { kind: ConditionKind; blockIndex: number }[];
  /** Coefficient 0..1 per running condition effect, each a stream of `writer` (`setDamper` is the damper's) */
  setCondition: Partial<Record<ConditionKind, (coeff: number, urgent?: boolean) => void>>;
  /** The optional condition effects this session was set up to run (whether or not the wheel took them) */
  requestedConditions: OptionalConditionKind[];
}
export type PidSetupResult = SetupResult<PidSession>;

export interface PidSetupOptions {
  deps?: FfbDeps;
  onFail?: (message: string, fatal: boolean) => void;
  /** The device's layout when the caller has parsed it already */
  layout?: PidLayout;
  /** Friction / inertia to set up as well, where the wheel offers them; none by default */
  conditions?: readonly OptionalConditionKind[];
}
function sendOutput(device: HidDeviceLike, layout: PidReportLayout, values: Record<number, number>): Promise<void> {
  const r = buildReport(layout, values);
  return device.sendReport(r.reportId, r.data);
}

/**
 * Device Control command (reset, enable, …); false when the device has no such command. The report is an array that
 * selects one command, or one 1-bit flag per command, of which only this one is set. Either way the report is handed
 * over before the first await (the emergency stop relies on it).
 */
export async function deviceControl(device: HidDeviceLike, layout: PidLayout, usage: number): Promise<boolean> {
  const rep = layout.deviceControl;
  if (!rep) return false;
  const f = getField(rep, PID.DEVICE_CONTROL);
  if (f) {
    const v = selectorValue(f, usage);
    if (v === null) return false;
    await sendOutput(device, rep, { [PID.DEVICE_CONTROL]: v });
    return true;
  }
  if (!hasField(rep, usage)) return false;
  await sendOutput(device, rep, { [usage]: 1 });
  return true;
}

/**
 * Create New Effect (feature) then read PID Block Load back for the block index. Null when the wheel does not
 * allocate effects this way (no Create New Effect / Block Load, or the effect type not offered) or names no block.
 */
async function allocateEffect(
  device: HidDeviceLike,
  layout: PidLayout,
  deps: FfbDeps,
  profile: PidProfile,
  effectTypeUsage: number,
  effectName: string
): Promise<number | null> {
  const create = layout.createNewEffect;
  const load = layout.blockLoad;
  if (!create || !load) return null;
  const type = getField(create, PID.EFFECT_TYPE);
  const typeValue = type ? selectorValue(type, effectTypeUsage) : null;
  if (typeValue === null) return null;
  const c = buildReport(create, { [PID.EFFECT_TYPE]: typeValue, [PID.BYTE_COUNT]: 0 });
  await device.sendFeatureReport(c.reportId, c.data);
  if (profile.createSettleMs > 0) await deps.sleep(profile.createSettleMs);

  const statusField = getField(load, PID.BLOCK_LOAD_STATUS);
  const indexMin = getField(load, PID.EFFECT_BLOCK_INDEX)?.min ?? 1;
  let sawBlankStatus = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { status, index } = await readBlockLoad(device, load);
    if (status === PID.BLOCK_LOAD_FULL) throw new Error("The wheel has no free effect memory");
    if (status === PID.BLOCK_LOAD_ERROR) throw new Error(`The wheel refused to create a ${effectName} effect`);
    if (status === PID.BLOCK_LOAD_SUCCESS) {
      if (index === undefined) return null;
      if (index > 0) return index;
      // Block 0 is a real block on a wheel whose index field starts at 0, once Block Load says Success outright: a
      // T150 under Windows answered block 0 for its first effect and block 1 for the next, so a force sent to a
      // guessed block 1 landed on the damper. Without that Success a 0 is a blank report and names no block
      if (!(statusField && indexMin <= 0)) return null;
      // That 0 was read 2 ms after the create. Read once more: a wheel still showing its earlier answer names the new
      // block now, and a second 0 means block 0 (both reads land in the setup trace)
      await deps.sleep(BLOCK_ZERO_REREAD_MS);
      const again = await readBlockLoad(device, load);
      return again.status === PID.BLOCK_LOAD_SUCCESS && again.index !== undefined && again.index > 0 ? again.index : 0;
    }
    if (status === null) {
      if (index !== undefined && index > 0) return index;
      // A completely blank Block Load (status 0, index 0) right after Create New Effect may mean the firmware/driver
      // has not populated the reply yet: retry before giving up and falling back to block 1.
      sawBlankStatus = true;
      if (attempt < 2) await deps.sleep(20);
      continue;
    }
    if (attempt < 2) await deps.sleep(20);
  }
  if (sawBlankStatus) return null;
  throw new Error("The wheel did not confirm the effect it was asked to create");
}

/** Wait before reading Block Load again after it named block 0 */
const BLOCK_ZERO_REREAD_MS = 20;

/** One PID Block Load read: the status it selects (null: none / out of range) and the block index */
async function readBlockLoad(
  device: HidDeviceLike,
  load: PidReportLayout
): Promise<{ status: number | null; index: number | undefined }> {
  const view = await device.receiveFeatureReport(load.reportId);
  let bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  // Chrome hands a numbered feature report back with its id in byte 0, in a buffer sized to the interface's largest
  // feature report (so often longer than this one); a stack that leaves the id out returns just the report's bytes.
  // Read by bit offset, the padding after the report does not matter
  if (load.reportId !== 0 && bytes.length > Math.ceil(load.bitLength / 8) && bytes[0] === load.reportId) bytes = bytes.subarray(1);
  const got = unpackReport(load, bytes);
  const statusField = getField(load, PID.BLOCK_LOAD_STATUS);
  const status = statusField ? selectedUsage(statusField, got[PID.BLOCK_LOAD_STATUS] ?? 0) : PID.BLOCK_LOAD_SUCCESS;
  return { status, index: got[PID.EFFECT_BLOCK_INDEX] };
}

/** Set Condition report values for a symmetric spring/damper condition (coeff in -1..1, saturation in 0..1) */
export function conditionReportValues(
  cond: PidReportLayout,
  blockIndex: number,
  coeff: number,
  saturation = 1
): Record<number, number> {
  const v: Record<number, number> = { [PID.EFFECT_BLOCK_INDEX]: blockIndex };
  const pbo = getField(cond, PID.PARAMETER_BLOCK_OFFSET);
  if (pbo) v[PID.PARAMETER_BLOCK_OFFSET] = pbo.min;
  const cp = getField(cond, PID.CP_OFFSET);
  if (cp) v[PID.CP_OFFSET] = forceToRaw(cp, 0);
  const c = clamp(Number.isFinite(coeff) ? coeff : 0, -1, 1);
  // A signed coefficient keeps 0 at 0; an unsigned one (0..10000) has no negative side, so 0 is its minimum, not the
  // midpoint forceToRaw would give it (a damper that starts at half strength)
  const coeffRaw = (f: PidFieldLayout) => (f.min < 0 ? forceToRaw(f, c) : Math.round(f.min + (f.max - f.min) * Math.abs(c)));
  const posCoeff = getField(cond, PID.POSITIVE_COEFFICIENT);
  if (posCoeff) v[PID.POSITIVE_COEFFICIENT] = coeffRaw(posCoeff);
  const negCoeff = getField(cond, PID.NEGATIVE_COEFFICIENT);
  if (negCoeff) v[PID.NEGATIVE_COEFFICIENT] = coeffRaw(negCoeff);
  const sat = clamp(Number.isFinite(saturation) ? saturation : 1, 0, 1);
  const posSat = getField(cond, PID.POSITIVE_SATURATION);
  if (posSat) v[PID.POSITIVE_SATURATION] = Math.round(posSat.min + (posSat.max - posSat.min) * sat);
  const negSat = getField(cond, PID.NEGATIVE_SATURATION);
  if (negSat) v[PID.NEGATIVE_SATURATION] = Math.round(negSat.min + (negSat.max - negSat.min) * sat);
  const deadBand = getField(cond, PID.DEAD_BAND);
  if (deadBand) v[PID.DEAD_BAND] = deadBand.min;
  return v;
}

const DESKTOP_X = (PAGE_DESKTOP << 16) | 0x30;
const ORDINAL_1 = ordinalUsage(1);
/** A 1-bit Generic Desktop field (X, Y, Z…) is an Axes Enable flag; a wider one is a Direction */
const isAxisFlag = (f: PidFieldEntry) => f.usage >>> 16 === PAGE_DESKTOP && f.bitSize === 1;

/**
 * Set Effect for an infinite, full-gain effect along +X: Duration 0xFFFF (infinite on a 16-bit field even where
 * LogicalMax stops at 32767, as on the MOZA R9 Base; the field's max on a narrower one), Gain max, no trigger button,
 * X alone in the Axes Enable mask, the first Direction field at 90° (east, +X) and any further one at its minimum.
 * Walks `fieldList`, so a usage the report names twice (X as an Axes Enable flag and again as a Direction) gets both.
 * Scalar `PID.DIRECTION` (0x57) fields are tracked separately from `PAGE_ORDINAL` / multi-bit `PAGE_DESKTOP` direction
 * axes so descriptors that declare both (e.g. Thrustmaster's Windows HID PID report 11) still populate `ORDINAL_1` at
 * 90° (+X) instead of leaving it at 0° (Y-axis, zero steering torque).
 */
export function buildSetEffectReport(
  set: PidReportLayout,
  blockIndex: number,
  effectTypeUsage: number = PID.ET_CONSTANT_FORCE,
  profile: PidProfile = GENERIC_PID_PROFILE
): { reportId: number; data: Uint8Array } {
  const data = new Uint8Array(Math.ceil(set.bitLength / 8));
  const put = (f: PidFieldLayout, v: number) => writeBits(data, f.bitOffset, f.bitSize, clamp(Math.round(v), f.min, f.max));
  // Duration and Trigger Button sentinels sit outside some descriptors' logical ranges, so they skip the clamp
  const putRaw = (f: PidFieldLayout, v: number) => writeBits(data, f.bitOffset, f.bitSize, v);
  const hasAxesMask = hasField(set, PID.AXES_ENABLE) || set.fieldList.some(isAxisFlag);
  const hasExplicitXFlag = set.fieldList.some((f) => isAxisFlag(f) && f.usage === DESKTOP_X);
  const hasExplicitOrdinal1 = set.fieldList.some((f) => f.usage === ORDINAL_1);
  let axisFlags = 0;
  let axisDirections = 0;
  let scalarDirections = 0;
  let primaryOrdinalWritten = false;
  for (const f of set.fieldList) {
    const page = f.usage >>> 16;
    if (f.usage === PID.EFFECT_BLOCK_INDEX) put(f, blockIndex);
    else if (f.usage === PID.EFFECT_TYPE) put(f, selectorValue(f, effectTypeUsage) ?? 1);
    else if (f.usage === PID.DURATION) putRaw(f, f.bitSize >= 16 ? 0xffff : f.max);
    else if (f.usage === PID.GAIN) put(f, f.max);
    else if (f.usage === PID.TRIGGER_BUTTON) {
      if (profile.noTriggerButton === 0) putRaw(f, 0);
      else if (f.bitSize >= 8) putRaw(f, 0xff);
      else put(f, f.max >= 255 ? 255 : 0);
    } else if (f.usage === PID.AXES_ENABLE) put(f, 1);
    else if (f.usage === PID.DIRECTION_ENABLE) put(f, profile.directionEnable === "always" || !hasAxesMask ? 1 : 0);
    else if (isAxisFlag(f)) {
      const enable = profile.axisFlags === "x" && (hasExplicitXFlag ? f.usage === DESKTOP_X : axisFlags === 0);
      axisFlags++;
      put(f, enable ? 1 : 0);
    } else if (f.usage === PID.DIRECTION) {
      put(f, scalarDirections++ === 0 ? f.min + (f.max - f.min) * DIRECTION_X_FRACTION : f.min);
    } else if (page === PAGE_ORDINAL || page === PAGE_DESKTOP) {
      const isPrimary = hasExplicitOrdinal1
        ? f.usage === ORDINAL_1 && !primaryOrdinalWritten
        : axisDirections === 0;
      if (isPrimary && f.usage === ORDINAL_1) primaryOrdinalWritten = true;
      axisDirections++;
      put(f, isPrimary ? f.min + (f.max - f.min) * DIRECTION_X_FRACTION : f.min);
    }
  }
  return { reportId: set.reportId, data };
}

/**
 * Optional hardware condition effect (damper, friction, inertia) at coefficient 0, started like the constant force.
 * Only on a wheel that hands the block out itself (Create New Effect / Block Load): a guessed block index could land on
 * one in use. Null when the wheel has none or setting it up fails; a block it did hand out is given back, unless it is
 * one already in use (`taken`).
 */
async function setupCondition(
  device: HidDeviceLike,
  layout: PidLayout,
  cond: PidReportLayout,
  deps: FfbDeps,
  profile: PidProfile,
  taken: readonly number[],
  start: number,
  loopCount: number,
  kind: ConditionKind
): Promise<number | null> {
  const effect = pidUsage(CONDITION_EFFECT[kind]);
  const forceBlock = taken[0];
  let block: number | null = null;
  try {
    block = await allocateEffect(device, layout, deps, profile, effect, kind);
    if (block === null || taken.includes(block)) return null;
    if (layout.setEffect) {
      const r = buildSetEffectReport(layout.setEffect, block, effect, profile);
      await device.sendReport(r.reportId, r.data);
    }
    await sendOutput(device, cond, conditionReportValues(cond, block, 0, CONDITION_SATURATION[kind]));
    await sendOutput(device, layout.effectOperation, {
      [PID.EFFECT_BLOCK_INDEX]: block,
      [PID.EFFECT_OPERATION]: start,
      [PID.LOOP_COUNT]: loopCount,
    });
    return block;
  } catch {
    // the constant force runs without it (effect memory full, the effect refused, a write failed)
    const freeBlock = block;
    if (freeBlock !== null && freeBlock !== forceBlock && !taken.includes(freeBlock) && layout.blockFree) {
      const free = layout.blockFree;
      await bestEffort(() => sendOutput(device, free, { [PID.EFFECT_BLOCK_INDEX]: freeBlock }));
    }
    return null;
  }
}

/** Effect Operation loop count on start */
function startLoopCount(layout: PidLayout, profile: PidProfile): number {
  const loops = getField(layout.effectOperation, PID.LOOP_COUNT);
  if (!loops) return 0;
  return profile.loopCount === "max" ? Math.min(255, loops.max) : clamp(1, loops.min, loops.max);
}

/**
 * The connect-time setup for an already granted device : open, parse the PID layout, reset + enable actuators, device gain 100 %, create one Constant
 * Force effect, configure it (see {@link buildSetEffectReport}), start it at zero force; then the optional hardware
 * Damper condition effect. The wheel's {@link PidProfile} decides the values firmwares disagree on.
 */
export async function setupPidDevice(device: HidDeviceLike, options: PidSetupOptions = {}): Promise<PidSetupResult> {
  if (isThrustmasterRefused(device.vendorId, device.productId)) {
    return { ok: false, unsupported: true, ...thrustmasterRefusal(device) };
  }
  const deps = options.deps ?? defaultFfbDeps;
  const profile = pidProfileFor(device);
  const layout = options.layout ?? parsePidLayout(device.collections, pidUsageOrderFor(device));
  if (!layout) return { ok: false, unsupported: true, code: "no-force-feedback", message: NO_PID_MESSAGE };
  const forceField = getField(layout.constantForce, PID.MAGNITUDE);
  const startValue = getField(layout.effectOperation, PID.EFFECT_OPERATION);
  const start = startValue ? selectorValue(startValue, PID.OP_EFFECT_START) : null;
  if (!forceField || start === null) {
    return {
      ok: false,
      unsupported: true,
      code: "no-force-feedback",
      message: "The wheel's force-feedback reports are not usable (no magnitude or start command)",
    };
  }

  // What a failure part-way through has to undo
  let actuatorsOn = false;
  let allocated: number | null = null;
  try {
    if (!device.opened) await device.open();
    if (await deviceControl(device, layout, PID.DC_DEVICE_RESET)) await deps.sleep(profile.resetSleepMs);
    if (profile.stopAllAfterReset) await deviceControl(device, layout, PID.DC_STOP_ALL_EFFECTS);
    actuatorsOn = true;
    await deviceControl(device, layout, PID.DC_ENABLE_ACTUATORS);
    // PID Pool is read once before effects are created, as DirectInput does; a wheel that refuses it is set up all the
    // same
    const pool = layout.pool;
    if (pool) await bestEffort(() => device.receiveFeatureReport(pool.reportId));

    if (layout.deviceGain) {
      const g = getField(layout.deviceGain, PID.DEVICE_GAIN);
      if (g) await sendOutput(device, layout.deviceGain, { [PID.DEVICE_GAIN]: g.max });
    }

    const blockIndex = (await allocateEffect(device, layout, deps, profile, PID.ET_CONSTANT_FORCE, "constant force")) ?? 1;
    allocated = blockIndex;

    const set = layout.setEffect;
    if (set) {
      const r = buildSetEffectReport(set, blockIndex, PID.ET_CONSTANT_FORCE, profile);
      await device.sendReport(r.reportId, r.data);
    }

    await sendOutput(device, layout.constantForce, {
      [PID.EFFECT_BLOCK_INDEX]: blockIndex,
      [PID.MAGNITUDE]: forceToRaw(forceField, 0),
    });
    const loopCount = startLoopCount(layout, profile);
    await sendOutput(device, layout.effectOperation, {
      [PID.EFFECT_BLOCK_INDEX]: blockIndex,
      [PID.EFFECT_OPERATION]: start,
      [PID.LOOP_COUNT]: loopCount,
    });

    const cond = layout.setCondition;
    const conditionBlocks: PidSession["conditionBlocks"] = [];
    const requestedConditions = [...new Set(options.conditions ?? [])];
    if (cond) {
      for (const kind of ["damper", ...requestedConditions] as ConditionKind[]) {
        if (!layout.conditions.includes(kind)) continue;
        const taken = [blockIndex, ...conditionBlocks.map((c) => c.blockIndex)];
        const block = await setupCondition(device, layout, cond, deps, profile, taken, start, loopCount, kind);
        if (block !== null) conditionBlocks.push({ kind, blockIndex: block });
      }
    }
    const damperBlockIndex = conditionBlocks.find((c) => c.kind === "damper")?.blockIndex ?? null;

    const writer = new ForceWriter(
      forceField,
      (raw) => sendOutput(device, layout.constantForce, { [PID.EFFECT_BLOCK_INDEX]: blockIndex, [PID.MAGNITUDE]: raw }),
      deps,
      options.onFail
    );
    const session: PidSession = {
      kind: "pid",
      device,
      layout,
      blockIndex,
      damperBlockIndex,
      conditionBlocks,
      setCondition: {},
      requestedConditions,
      writer,
    };
    for (const { kind, blockIndex: block } of conditionBlocks) {
      if (!cond) break;
      session.setCondition[kind] = writer.addChannel({
        toRaw: (c) => Math.round(clamp(Number.isFinite(c) ? c : 0, 0, 1) * 1000),
        threshold: 25,
        zeroRaw: 0,
        initialRaw: 0,
        // The coefficient is scaled by the same cap as the saturation, so the whole 0..1 range does something on a
        // firmware that reads friction as the coefficient clipped at the saturation (the damper's cap is 1)
        send: (raw) =>
          sendOutput(device, cond, conditionReportValues(cond, block, (raw / 1000) * CONDITION_SATURATION[kind], CONDITION_SATURATION[kind])),
      });
    }
    session.setDamper = session.setCondition.damper;
    return { ok: true, session };
  } catch (e) {
    // As in teardownPidSession: never leave the motor armed or an effect block held after a failed setup
    if (allocated !== null && layout.blockFree) {
      const block = allocated;
      await bestEffort(() => sendOutput(device, layout.blockFree as PidReportLayout, { [PID.EFFECT_BLOCK_INDEX]: block }));
    }
    if (actuatorsOn) {
      await bestEffort(() => deviceControl(device, layout, PID.DC_STOP_ALL_EFFECTS));
      await bestEffort(() => deviceControl(device, layout, PID.DC_DISABLE_ACTUATORS));
    }
    const message = errorMessage(e);
    return { ok: false, unsupported: false, code: failureCode(message), message };
  }
}
/** Best-effort shutdown: zero force, stop the effects, free them, stop all, disable actuators. Never throws. */
export async function teardownPidSession(session: PidSession): Promise<void> {
  await session.writer.close();
  const { device, layout, blockIndex, conditionBlocks } = session;
  const attempt = bestEffort;
  const mag = getField(layout.constantForce, PID.MAGNITUDE);
  if (mag) {
    await attempt(() =>
      sendOutput(device, layout.constantForce, { [PID.EFFECT_BLOCK_INDEX]: blockIndex, [PID.MAGNITUDE]: forceToRaw(mag, 0) })
    );
  }
  const op = getField(layout.effectOperation, PID.EFFECT_OPERATION);
  const stop = op ? selectorValue(op, PID.OP_EFFECT_STOP) : null;
  if (stop !== null) {
    await attempt(() => sendOutput(device, layout.effectOperation, { [PID.EFFECT_BLOCK_INDEX]: blockIndex, [PID.EFFECT_OPERATION]: stop }));
    for (const c of conditionBlocks) {
      await attempt(() =>
        sendOutput(device, layout.effectOperation, { [PID.EFFECT_BLOCK_INDEX]: c.blockIndex, [PID.EFFECT_OPERATION]: stop })
      );
    }
  }
  if (layout.blockFree) {
    await attempt(() => sendOutput(device, layout.blockFree as PidReportLayout, { [PID.EFFECT_BLOCK_INDEX]: blockIndex }));
    for (const c of conditionBlocks) {
      await attempt(() => sendOutput(device, layout.blockFree as PidReportLayout, { [PID.EFFECT_BLOCK_INDEX]: c.blockIndex }));
    }
  }
  await attempt(() => deviceControl(device, layout, PID.DC_STOP_ALL_EFFECTS));
  await attempt(() => deviceControl(device, layout, PID.DC_DISABLE_ACTUATORS));
}
/** Hands a write to the browser and forgets it: nothing is awaited, and a throw does not stop the writes after it */
export function fireAndForget(send: () => Promise<unknown>): void {
  try {
    send().catch(() => {});
  } catch {
    // device already gone
  }
}

/**
 * The page is going away: zero force, the condition effects' coefficients 0 and Stop All Effects, all handed to the
 * browser at once, without waiting for any of them. No block is freed (the next setup resets the wheel). The caller has
 * killed the writer
 */
export function emergencyStopPidSession(session: PidSession): void {
  const { device, layout, blockIndex, conditionBlocks } = session;
  const mag = getField(layout.constantForce, PID.MAGNITUDE);
  if (mag) {
    fireAndForget(() =>
      sendOutput(device, layout.constantForce, { [PID.EFFECT_BLOCK_INDEX]: blockIndex, [PID.MAGNITUDE]: forceToRaw(mag, 0) })
    );
  }
  const cond = layout.setCondition;
  for (const { kind, blockIndex: block } of cond ? conditionBlocks : []) {
    fireAndForget(() => sendOutput(device, cond as PidReportLayout, conditionReportValues(cond as PidReportLayout, block, 0, CONDITION_SATURATION[kind])));
  }
  // deviceControl sends before its first await, so the report is handed over here
  fireAndForget(() => deviceControl(device, layout, PID.DC_STOP_ALL_EFFECTS));
}

/** PID State input report flags: what the wheel says about its own motor */
const PID_STATE_FLAGS: readonly (readonly [number, string])[] = [
  [pidUsage(0x94), "effect playing"],
  [pidUsage(0x9f), "device paused"],
  [pidUsage(0xa0), "actuators enabled"],
  [pidUsage(0xa4), "safety switch"],
  [pidUsage(0xa6), "actuator power"],
];
/** PID State changes kept for diagnostics */
export const PID_STATE_CHANGES = 12;

/** The PID State input report (Effect Playing, Actuators Enabled, …); null when the descriptor has none */
export function pidStateLayout(collections: readonly HidCollectionLike[]): PidReportLayout | null {
  for (const [id, raw] of gatherReports(collections, "inputReports")) {
    const l = parseReport(id, raw.items);
    if (PID_STATE_FLAGS.some(([u]) => hasField(l, u))) return l;
  }
  return null;
}

/** "block 1: effect playing yes, actuators enabled no, …" from one PID State report's data (no report id byte) */
export function describePidState(layout: PidReportLayout, bytes: Uint8Array): string {
  const v = unpackReport(layout, bytes);
  const flags = PID_STATE_FLAGS.filter(([u]) => hasField(layout, u)).map(([u, name]) => `${name} ${v[u] ? "yes" : "no"}`);
  const block = v[PID.EFFECT_BLOCK_INDEX];
  return `${block !== undefined ? `block ${block}: ` : ""}${flags.join(", ")}`;
}

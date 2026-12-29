// SPDX-License-Identifier: LicenseRef-MIT-Credit
/**
 * USB HID PID (Physical Interface Device, usage page 0x0F): the protocol DirectInput force feedback rides on. Finds
 * its reports in a parsed descriptor, and packs and unpacks their fields
 */
import type { HidCollectionLike, HidReportItemLike } from "./types.js";
import { gatherReports } from "./hid-report.js";

/* PID usages                                                                                                    */
/* ------------------------------------------------------------------------------------------------------------ */

export const PAGE_PID = 0x0f;
export const PAGE_DESKTOP = 0x01;
export const PAGE_ORDINAL = 0x0a;
export const pidUsage = (id: number) => (PAGE_PID << 16) | id;

/** Full usages ((page << 16) | id) used as field keys in {@link PidReportLayout.fields} and buildReport values */
export const PID = {
  EFFECT_BLOCK_INDEX: pidUsage(0x22),
  PARAMETER_BLOCK_OFFSET: pidUsage(0x23),
  EFFECT_TYPE: pidUsage(0x25),
  ET_CONSTANT_FORCE: pidUsage(0x26),
  ET_DAMPER: pidUsage(0x41),
  ET_INERTIA: pidUsage(0x42),
  ET_FRICTION: pidUsage(0x43),
  DURATION: pidUsage(0x50),
  SAMPLE_PERIOD: pidUsage(0x51),
  GAIN: pidUsage(0x52),
  TRIGGER_BUTTON: pidUsage(0x53),
  TRIGGER_REPEAT_INTERVAL: pidUsage(0x54),
  AXES_ENABLE: pidUsage(0x55),
  DIRECTION_ENABLE: pidUsage(0x56),
  DIRECTION: pidUsage(0x57),
  CP_OFFSET: pidUsage(0x60),
  POSITIVE_COEFFICIENT: pidUsage(0x61),
  NEGATIVE_COEFFICIENT: pidUsage(0x62),
  POSITIVE_SATURATION: pidUsage(0x63),
  NEGATIVE_SATURATION: pidUsage(0x64),
  DEAD_BAND: pidUsage(0x65),
  MAGNITUDE: pidUsage(0x70),
  EFFECT_OPERATION: pidUsage(0x78),
  OP_EFFECT_START: pidUsage(0x79),
  OP_EFFECT_START_SOLO: pidUsage(0x7a),
  OP_EFFECT_STOP: pidUsage(0x7b),
  LOOP_COUNT: pidUsage(0x7c),
  DEVICE_GAIN: pidUsage(0x7e),
  BLOCK_LOAD_STATUS: pidUsage(0x8b),
  BLOCK_LOAD_SUCCESS: pidUsage(0x8c),
  BLOCK_LOAD_FULL: pidUsage(0x8d),
  BLOCK_LOAD_ERROR: pidUsage(0x8e),
  DEVICE_CONTROL: pidUsage(0x96),
  DC_ENABLE_ACTUATORS: pidUsage(0x97),
  DC_DISABLE_ACTUATORS: pidUsage(0x98),
  DC_STOP_ALL_EFFECTS: pidUsage(0x99),
  DC_DEVICE_RESET: pidUsage(0x9a),
  DC_DEVICE_PAUSE: pidUsage(0x9b),
  DC_DEVICE_CONTINUE: pidUsage(0x9c),
  START_DELAY: pidUsage(0xa7),
  BYTE_COUNT: pidUsage(0xac),
} as const;

/** The Device Control commands, for a report that lists them as one 1-bit flag each instead of an array */
export const DEVICE_CONTROL_FLAGS: readonly number[] = [
  PID.DC_ENABLE_ACTUATORS,
  PID.DC_DISABLE_ACTUATORS,
  PID.DC_STOP_ALL_EFFECTS,
  PID.DC_DEVICE_RESET,
  PID.DC_DEVICE_PAUSE,
  PID.DC_DEVICE_CONTINUE,
];

/** Ordinal usage n (Direction is one Ordinal-usage field per axis: ordinal 1 = X) */
export const ordinalUsage = (n: number) => (PAGE_ORDINAL << 16) | n;

/** Array ("selector") fields: the child usages that identify which selector a field is, and the key it is stored under */
const SELECTORS: readonly { key: number; lo: number; hi: number }[] = [
  { key: PID.EFFECT_TYPE, lo: 0x26, hi: 0x43 },
  { key: PID.EFFECT_OPERATION, lo: 0x79, hi: 0x7b },
  { key: PID.DEVICE_CONTROL, lo: 0x97, hi: 0x9c },
  { key: PID.BLOCK_LOAD_STATUS, lo: 0x8c, hi: 0x8e },
];
/* ------------------------------------------------------------------------------------------------------------ */
/* Layout                                                                                                        */
/* ------------------------------------------------------------------------------------------------------------ */

/** Where one field sits in a report's data (the report id byte is not counted) */
export interface PidFieldLayout {
  /** Bit offset from the start of the report data, little-endian bit packing */
  bitOffset: number;
  bitSize: number;
  /** Normalised logical range (an unsigned field described with a sign-extended maximum is repaired) */
  min: number;
  max: number;
  signed: boolean;
  /** Array / selector fields: the usages the field can select; the value is `min + index` */
  usages?: number[];
}

export interface PidFieldEntry extends PidFieldLayout {
  usage: number;
}

export interface PidReportLayout {
  /** 0 when the device uses no report ids */
  reportId: number;
  /** Total data bits including padding; sendReport needs exactly ceil(bitLength / 8) bytes */
  bitLength: number;
  /** First field per full usage ((page << 16) | id); selectors are keyed by their parent usage (PID.EFFECT_TYPE, …) */
  fields: Record<number, PidFieldLayout>;
  /**
   * Every field in report order, repeated usages included: some Set Effect descriptors name Generic Desktop X / Y
   * twice, as 1-bit Axes Enable flags and again as the multi-bit Direction
   */
  fieldList: PidFieldEntry[];
}

export interface PidLayout {
  /** Output reports */
  constantForce: PidReportLayout;
  effectOperation: PidReportLayout;
  setEffect: PidReportLayout | null;
  setCondition: PidReportLayout | null;
  deviceControl: PidReportLayout | null;
  deviceGain: PidReportLayout | null;
  blockFree: PidReportLayout | null;
  /** Feature reports */
  createNewEffect: PidReportLayout | null;
  blockLoad: PidReportLayout | null;
  /** PID Pool (RAM Pool Size 0x80 / Simultaneous Effects Max 0x83), read once at setup as DirectInput does */
  pool: PidReportLayout | null;
  /** Set Effect offers the Damper condition effect (0x41) and there is a Set Condition report */
  hasDamper: boolean;
  /** Every condition effect this driver can run that Set Effect offers, with a Set Condition report */
  conditions: ConditionKind[];
}

/**
 * Condition effects the wheel runs itself, from the rim's own motion at the firmware's rate: the damper (speed), the
 * friction (direction of motion) and the inertia (acceleration). The spring is left out: the streamed force is what
 * centres the rim
 */
export type ConditionKind = "damper" | "friction" | "inertia";
/** Condition effects set up only when asked for (the damper always is, where the wheel offers it) */
export type OptionalConditionKind = Exclude<ConditionKind, "damper">;
export const CONDITION_EFFECT: Record<ConditionKind, number> = { damper: 0x41, friction: 0x43, inertia: 0x42 };
/**
 * Saturation each condition effect is set up with (share of the wheel's range it may push with). Friction and inertia
 * stay well under full torque: a full-strength friction that flips sign as the rim stops can oscillate a direct drive
 */
export const CONDITION_SATURATION: Record<ConditionKind, number> = { damper: 1, friction: 0.3, inertia: 0.3 };

export const hasField = (l: PidReportLayout, key: number) => key in l.fields;
export const getField = (l: PidReportLayout, key: number): PidFieldLayout | undefined => l.fields[key] as PidFieldLayout | undefined;

/** Logical range of a field: repairs `0..-1` style maxima of unsigned fields and fills a missing range */
function normaliseRange(min: number | undefined, max: number | undefined, bitSize: number): { min: number; max: number } {
  const full = 2 ** Math.min(bitSize, 32) - 1;
  let lo = typeof min === "number" && Number.isFinite(min) ? min : 0;
  let hi = typeof max === "number" && Number.isFinite(max) ? max : lo < 0 ? 2 ** (Math.min(bitSize, 32) - 1) - 1 : full;
  if (hi < lo) {
    // "Logical Maximum (255)" written as a one-byte item is read back as -1: the field is unsigned
    if (lo >= 0) hi = full;
    else [lo, hi] = [hi, lo];
  }
  // A range of 0..0 holds nothing: the MOZA R9 Base declares its 1-bit Axes Enable, Direction Enable and Device Control
  // flags so. The field takes its full width, as the HID stacks that write these bits do
  if (lo === 0 && hi === 0) hi = full;
  return { min: lo, max: hi };
}

export function expandUsages(item: HidReportItemLike): number[] {
  const out = item.usages ? [...item.usages] : [];
  if (out.length === 0 && item.isRange && typeof item.usageMinimum === "number" && typeof item.usageMaximum === "number") {
    for (let u = item.usageMinimum; u <= item.usageMaximum && out.length < 512; u++) out.push(u);
  }
  return out;
}

/**
 * How the browser lists the usages of an array item, whose value is `logical minimum + index` in that list.
 * "descriptor": in report descriptor order, as Chrome gives them on macOS, Linux and ChromeOS, where it parses the raw
 * descriptor. "unordered": in no fixed order. Chrome on Windows has no raw descriptor: it rebuilds the items from
 * Windows' preparsed data, one per usage, and sorts them by report id and bit position with an unstable sort
 * (CreateReportDescriptions in services/device/hid/hid_service_win.cc), so the usages of one array item, which share a
 * position, come out shuffled (MOZA R9 Base: the effect types reversed, Effect Operation as Start, Stop, Start Solo).
 * A {@link SelectorOrder}: in no fixed order either, but put back into the order a wheel's descriptor is known to
 * declare (a PID_QUIRKS entry), where that is not the PID spec's.
 */
export type UsageOrder = "descriptor" | "unordered" | SelectorOrder;

/**
 * The PID selector usages in the order one wheel's descriptor declares them, for a browser that lists them unordered;
 * a usage it does not name goes after those it does, in the PID spec's order
 */
export interface SelectorOrder {
  /** Who the order was measured on, for diagnostics */
  readonly name: string;
  readonly usages: readonly number[];
}

/** The usage order of the browser this runs in (Windows: "unordered") */
export function platformUsageOrder(): "descriptor" | "unordered" {
  const ua = typeof navigator !== "undefined" && typeof navigator.userAgent === "string" ? navigator.userAgent : "";
  return /\bWindows\b/.test(ua) ? "unordered" : "descriptor";
}

/**
 * The PID selector usages in the order of the USB PID 1.0 sample report descriptor, which PID firmwares copy (ET Custom
 * Force Data last, after the conditions): the order an "unordered" list is put back into
 */
const SPEC_SELECTOR_ORDER: readonly number[] = [
  0x26, 0x27, 0x30, 0x31, 0x32, 0x33, 0x34, 0x40, 0x41, 0x42, 0x43, 0x28, // Effect Type
  0x79, 0x7a, 0x7b, // Effect Operation: Start, Start Solo, Stop
  0x8c, 0x8d, 0x8e, // Block Load Status: Success, Full, Error
  0x97, 0x98, 0x99, 0x9a, 0x9b, 0x9c, // Device Control: Enable / Disable Actuators, Stop All, Reset, Pause, Continue
].map(pidUsage);

/**
 * `usages` in the order `first` names them, then in {@link SPEC_SELECTOR_ORDER}; any usage neither names goes last, by
 * id
 */
function inSelectorOrder(usages: readonly number[], first: readonly number[] = []): number[] {
  const rank = (u: number) => {
    const own = first.indexOf(u);
    if (own >= 0) return own;
    const i = SPEC_SELECTOR_ORDER.indexOf(u);
    return first.length + (i >= 0 ? i : SPEC_SELECTOR_ORDER.length + (u & 0xffff));
  };
  return [...usages].sort((a, b) => rank(a) - rank(b));
}

/**
 * Which selector an array item is (by the page-0x0F child usages it lists), with its list reduced to those usages; an
 * "unordered" list is put into the PID spec's order, and a {@link SelectorOrder} into its own
 */
function detectSelector(usages: readonly number[], order: UsageOrder): { key: number; usages: number[] } | null {
  for (const s of SELECTORS) {
    const mine = usages.filter((u) => u >>> 16 === PAGE_PID && (u & 0xffff) >= s.lo && (u & 0xffff) <= s.hi);
    if (mine.length === 0) continue;
    if (order === "descriptor") return { key: s.key, usages: mine };
    return { key: s.key, usages: inSelectorOrder(mine, order === "unordered" ? [] : order.usages) };
  }
  return null;
}

export function parseReport(reportId: number, items: readonly HidReportItemLike[], order: UsageOrder = "descriptor"): PidReportLayout {
  const fields: Record<number, PidFieldLayout> = {};
  const fieldList: PidFieldEntry[] = [];
  let offset = 0;
  const add = (key: number, f: PidFieldLayout) => {
    if (!(key in fields)) fields[key] = f;
    fieldList.push({ ...f, usage: key });
  };
  for (const item of items) {
    const size = Math.max(0, Math.floor(item.reportSize ?? 0));
    const count = Math.max(0, Math.floor(item.reportCount ?? 0));
    if (!item.isConstant && size > 0 && count > 0) {
      const usages = expandUsages(item);
      const range = normaliseRange(item.logicalMinimum, item.logicalMaximum, size);
      const signed = range.min < 0;
      if (item.isArray) {
        const sel = detectSelector(usages, order);
        if (sel) add(sel.key, { bitOffset: offset, bitSize: size, ...range, signed, usages: sel.usages });
        else if (usages.length > 0) add(usages[0] as number, { bitOffset: offset, bitSize: size, ...range, signed, usages });
      } else if (usages.length > 0) {
        // fewer usages than count: the last usage applies to the remaining fields (HID rule)
        for (let k = 0; k < count; k++) {
          const u = usages[Math.min(k, usages.length - 1)] as number;
          add(u, { bitOffset: offset + k * size, bitSize: size, ...range, signed });
        }
      }
    }
    offset += size * count;
  }
  return { reportId, bitLength: offset, fields, fieldList };
}

/**
 * Finds the PID reports in a device's parsed report descriptor and computes every field's bit position.
 *
 * Reports are recognised by their contents (the descriptor does not carry the usage of the logical collection that
 * names them): Set Constant Force = block index + Magnitude without the periodic/condition fields; Effect Operation
 * = the Op Effect Start/Solo/Stop selector; Device Control = the DC_* selector; Set Effect = output report with the
 * Effect Type selector; Set Condition = output report with CP Offset and Positive Coefficient; Create New Effect =
 * the Effect Type selector in a feature report; Block Load = the Block Load Status selector (feature: it is read back
 * with receiveFeatureReport). Bit offsets are summed over the items in order (size x count, constant items are
 * padding), report ids are never hard-coded. Returns null without a usable Set Constant Force + Effect Operation.
 */
export function parsePidLayout(
  collections: readonly HidCollectionLike[],
  order: UsageOrder = platformUsageOrder()
): PidLayout | null {
  let constantForce: PidReportLayout | null = null;
  let effectOperation: PidReportLayout | null = null;
  let setEffect: PidReportLayout | null = null;
  let setCondition: PidReportLayout | null = null;
  let deviceControl: PidReportLayout | null = null;
  let deviceGain: PidReportLayout | null = null;
  let blockFree: PidReportLayout | null = null;
  let createNewEffect: PidReportLayout | null = null;
  let blockLoad: PidReportLayout | null = null;
  let pool: PidReportLayout | null = null;

  for (const [id, raw] of gatherReports(collections, "outputReports")) {
    const l = parseReport(id, raw.items, order);
    const keys = Object.keys(l.fields).length;
    if (hasField(l, PID.EFFECT_TYPE)) {
      if (!setEffect) setEffect = l;
    } else if (hasField(l, PID.CP_OFFSET) && hasField(l, PID.POSITIVE_COEFFICIENT)) {
      if (!setCondition) setCondition = l;
    } else if (hasField(l, PID.EFFECT_OPERATION)) {
      const f = getField(l, PID.EFFECT_OPERATION);
      if (!effectOperation && f?.usages?.includes(PID.OP_EFFECT_START) && hasField(l, PID.EFFECT_BLOCK_INDEX)) effectOperation = l;
    } else if (hasField(l, PID.DEVICE_CONTROL) || DEVICE_CONTROL_FLAGS.some((u) => hasField(l, u))) {
      // An array of DC_* usages, or (MOZA R9 Base) one 1-bit flag per command
      if (!deviceControl) deviceControl = l;
    } else if (hasField(l, PID.DEVICE_GAIN)) {
      if (!deviceGain) deviceGain = l;
    } else if (hasField(l, PID.MAGNITUDE) && hasField(l, PID.EFFECT_BLOCK_INDEX)) {
      // Set Periodic (offset 0x6F / phase 0x71 / period 0x72) also carries a Magnitude; Constant Force has none of those
      const periodicLike = hasField(l, pidUsage(0x72)) || hasField(l, pidUsage(0x6f)) || hasField(l, pidUsage(0x71));
      if (!periodicLike && (!constantForce || keys < Object.keys(constantForce.fields).length)) constantForce = l;
    } else if (keys === 1 && hasField(l, PID.EFFECT_BLOCK_INDEX)) {
      if (!blockFree) blockFree = l;
    }
  }
  for (const [id, raw] of gatherReports(collections, "featureReports")) {
    const l = parseReport(id, raw.items, order);
    if (hasField(l, PID.EFFECT_TYPE)) {
      if (!createNewEffect) createNewEffect = l;
    } else if (hasField(l, PID.BLOCK_LOAD_STATUS)) {
      if (!blockLoad) blockLoad = l;
    } else if (hasField(l, pidUsage(0x80)) || hasField(l, pidUsage(0x83))) {
      if (!pool) pool = l;
    }
  }

  if (!constantForce || !effectOperation) return null;
  const effectTypes = setEffect ? (getField(setEffect, PID.EFFECT_TYPE)?.usages ?? []) : [];
  const hasDamper = setCondition !== null && effectTypes.includes(PID.ET_DAMPER);
  const conditions = setCondition
    ? (Object.keys(CONDITION_EFFECT) as ConditionKind[]).filter((k) => effectTypes.includes(pidUsage(CONDITION_EFFECT[k])))
    : [];
  return {
    constantForce,
    effectOperation,
    setEffect,
    setCondition,
    deviceControl,
    deviceGain,
    blockFree,
    createNewEffect,
    blockLoad,
    pool,
    hasDamper,
    conditions,
  };
}

/* ------------------------------------------------------------------------------------------------------------ */
/* Bit packing                                                                                                   */
/* ------------------------------------------------------------------------------------------------------------ */

export function writeBits(data: Uint8Array, bitOffset: number, bitSize: number, value: number) {
  const u = value < 0 ? value + 2 ** bitSize : value;
  for (let i = 0; i < bitSize; i++) {
    const pos = bitOffset + i;
    const byte = pos >> 3;
    if (byte >= data.length) break;
    const mask = 1 << (pos & 7);
    if (Math.floor(u / 2 ** i) % 2 === 1) data[byte] = (data[byte] as number) | mask;
    else data[byte] = (data[byte] as number) & ~mask;
  }
}

function readBits(data: Uint8Array, bitOffset: number, bitSize: number, signed: boolean): number {
  let u = 0;
  for (let i = 0; i < bitSize; i++) {
    const pos = bitOffset + i;
    const byte = data[pos >> 3];
    if (byte !== undefined && (byte >> (pos & 7)) & 1) u += 2 ** i;
  }
  return signed && bitSize > 0 && u >= 2 ** (bitSize - 1) ? u - 2 ** bitSize : u;
}

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Builds a report's data bytes (without the report id) from `values` keyed by full usage. Each value is rounded and
 * clamped to its field's logical range; fields not named stay zero; unknown keys are ignored.
 */
export function buildReport(layout: PidReportLayout, values: Record<number, number>): { reportId: number; data: Uint8Array } {
  const data = new Uint8Array(Math.ceil(layout.bitLength / 8));
  for (const [key, value] of Object.entries(values)) {
    const f = getField(layout, Number(key));
    if (!f || !Number.isFinite(value)) continue;
    writeBits(data, f.bitOffset, f.bitSize, clamp(Math.round(value), f.min, f.max));
  }
  return { reportId: layout.reportId, data };
}

/** Reads every field of a report back (used for the PID Block Load feature report); selectors give their raw value */
export function unpackReport(layout: PidReportLayout, bytes: Uint8Array): Record<number, number> {
  const out: Record<number, number> = {};
  for (const [key, f] of Object.entries(layout.fields)) out[Number(key)] = readBits(bytes, f.bitOffset, f.bitSize, f.signed);
  return out;
}

/** Raw value that selects `usage` in an array field (`min + index`), or null when the field cannot select it */
export function selectorValue(field: PidFieldLayout, usage: number): number | null {
  const i = field.usages?.indexOf(usage) ?? -1;
  return i < 0 ? null : field.min + i;
}

/** The usage a raw selector value stands for, or null */
export function selectedUsage(field: PidFieldLayout, raw: number): number | null {
  return field.usages?.[raw - field.min] ?? null;
}

/**
 * Force −1..1 (+ = right) → raw magnitude. A signed range (−10000..10000, −32768..32767) maps 0 to 0 exactly and each
 * side to its own end. An unsigned range (0..255) has no zero, so the midpoint stands for it: −1 → min, +1 → max,
 * 0 → the (rounded) middle, 128 for 0..255. Most 8-bit PID firmwares read the field that way.
 */
export function forceToRaw(field: PidFieldLayout, force: number): number {
  const f = Number.isFinite(force) ? clamp(force, -1, 1) : 0;
  if (field.min < 0 && field.max > 0) return (f >= 0 ? Math.round(f * field.max) : Math.round(f * -field.min)) + 0;
  const mid = (field.min + field.max) / 2;
  return Math.round(mid + (f * (field.max - field.min)) / 2) + 0;
}

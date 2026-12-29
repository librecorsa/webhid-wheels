// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** A plain-text account of a device and of the traffic to it, for bug reports */
import { defaultFfbDeps, errorMessage, type HidCollectionLike, type HidDeviceLike, type HidInputReportEventLike, type HidReportItemLike } from "./types.js";
import {
  expandUsages,
  getField,
  PAGE_DESKTOP,
  PAGE_ORDINAL,
  parsePidLayout,
  PID,
  pidUsage,
  type PidFieldEntry,
  type PidLayout,
  type PidReportLayout,
} from "./pid-descriptor.js";
import { pidProfileName, pidUsageOrderFor } from "./pid-profiles.js";
import {
  isThrustmasterRefused,
  LOGITECH_VENDOR_ID,
  logitechClassicModel,
  logitechHidppModel,
  THRUSTMASTER_VENDOR_ID,
  thrustmasterModel,
} from "./models.js";
import { deviceName, LOGITECH_MESSAGE, thrustmasterRefusal } from "./messages.js";
import { classicOutputReport } from "./logitech-classic.js";
import { describeLogitechHidppInterface, describeLogitechHidppSession } from "./logitech-hidpp.js";
import { THRUSTMASTER_COMMAND_REPORT, thrustmasterInterfaceFits } from "./thrustmaster.js";
import type { FfbSession } from "./sessions.js";

/** Setup / teardown traffic lines remembered for diagnostics */
export const HID_TRACE_SIZE = 60;

export const hex = (n: number, width = 2) => n.toString(16).padStart(width, "0");
const hexBytes = (bytes: ArrayLike<number>, max = 64) => {
  const out: string[] = [];
  for (let i = 0; i < Math.min(bytes.length, max); i++) out.push(hex(bytes[i] as number));
  return out.join(" ") + (bytes.length > max ? ` … (${bytes.length} bytes)` : "");
};

/**
 * The last {@link HID_TRACE_SIZE} reports written to (and Block Load replies read from) the wheel while `recording`,
 * which the driver switches on for setup and teardown only: the 500 Hz force stream is never kept
 */
export class HidTrace {
  recording = false;
  private readonly lines: string[] = [];
  private readonly t0: number;

  constructor(private readonly now: () => number = defaultFfbDeps.now) {
    this.t0 = now();
  }

  /** A line of the trace, prefixed with the time since the driver started (ms) */
  note(text: string): void {
    if (this.lines.length >= HID_TRACE_SIZE) this.lines.shift();
    this.lines.push(`${(this.now() - this.t0).toFixed(0).padStart(7)} ms  ${text}`);
  }

  report(kind: string, reportId: number, bytes: ArrayLike<number>): void {
    if (this.recording) this.note(`${kind.padEnd(11)} id ${String(reportId).padStart(3)}  ${hexBytes(bytes)}`);
  }

  entries(): readonly string[] {
    return this.lines;
  }

  /** Writes outside setup and teardown (the force, condition and LED streams), counted, the last few kept raw */
  private readonly stream: { t: number; id: number; head: number[] }[] = [];
  streamCount = 0;
  streamFailures = 0;
  lastStreamError: string | null = null;

  /** The last head kept per report id: a write that repeats it (a keepalive) is counted, not kept */
  private readonly lastHead = new Map<number, string>();

  streamWrite(reportId: number, bytes: ArrayLike<number>): void {
    this.streamCount++;
    const head: number[] = [];
    for (let i = 0; i < Math.min(8, bytes.length); i++) head.push(bytes[i] as number);
    const key = head.join(",");
    if (this.lastHead.get(reportId) === key) return;
    this.lastHead.set(reportId, key);
    if (this.stream.length >= HID_STREAM_TRACE_SIZE) this.stream.shift();
    this.stream.push({ t: this.now() - this.t0, id: reportId, head });
  }

  streamFailed(message: string): void {
    this.streamFailures++;
    this.lastStreamError = message;
  }

  streamEntries(): string[] {
    return this.stream.map((s) => `${s.t.toFixed(0).padStart(7)} ms  out id ${String(s.id).padStart(3)}  ${hexBytes(s.head)}`);
  }
}

/** Stream writes diagnostics show (their first 8 bytes) */
export const HID_STREAM_TRACE_SIZE = 24;

/** Logs WebHID transport errors to DevTools in browser environments without spamming Node test runs */
const defaultHidWarn = (message: string): void => {
  if (typeof window !== "undefined" && typeof console !== "undefined" && typeof console.warn === "function") {
    console.warn(message);
  }
};

/**
 * `device` with every report it sends, every feature report read back and every input report its listeners get (the
 * replies of a HID++ wheel) written to `trace` while it records
 */
export function tracedDevice(
  device: HidDeviceLike,
  trace: HidTrace,
  warn: (message: string) => void = defaultHidWarn
): HidDeviceLike {
  const tag = `${deviceName(device)} [${hex(device.vendorId, 4)}:${hex(device.productId, 4)}]`;
  const failed = (kind: string, id: number, len?: number) => (e: unknown) => {
    const err = errorMessage(e);
    const size = len !== undefined ? ` (${len}B)` : "";
    if (trace.recording) trace.note(`${kind} id ${id}${size} FAILED: ${err}`);
    warn(`[webhid-wheels] ${tag} ${kind} report 0x${hex(id)}${size} failed: ${err}`);
    throw e;
  };
  type InputListener = (e: HidInputReportEventLike) => void;
  const wrapped = new Map<InputListener, InputListener>();
  const listen = device.addEventListener?.bind(device);
  const unlisten = device.removeEventListener?.bind(device);
  const traced: HidDeviceLike = {
    get opened() {
      return device.opened;
    },
    vendorId: device.vendorId,
    productId: device.productId,
    productName: device.productName,
    collections: device.collections,
    open: () => device.open(),
    close: () => device.close(),
    sendReport: (id, data) => {
      if (!trace.recording) {
        trace.streamWrite(id, data);
        return device.sendReport(id, data).catch((e: unknown) => {
          const err = errorMessage(e);
          trace.streamFailed(`id ${id} (${data.byteLength}B): ${err}`);
          if (trace.streamFailures <= 3 || trace.streamFailures % 50 === 0) {
            warn(`[webhid-wheels] ${tag} stream sendReport id 0x${hex(id)} (${data.byteLength}B) failed (#${trace.streamFailures}): ${err}`);
          }
          throw e;
        });
      }
      trace.report("out", id, data);
      return device.sendReport(id, data).catch(failed("out", id, data.byteLength));
    },
    sendFeatureReport: (id, data) => {
      trace.report("feature out", id, data);
      return device.sendFeatureReport(id, data).catch(failed("feature out", id, data.byteLength));
    },
    receiveFeatureReport: (id) =>
      device.receiveFeatureReport(id).then((view) => {
        trace.report("feature in", id, new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
        return view;
      }, failed("feature in", id)),
  };
  if (listen) {
    traced.addEventListener = (type, listener) => {
      const w: InputListener = (e) => {
        trace.report("in", e.reportId, new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength));
        listener(e);
      };
      wrapped.set(listener, w);
      listen(type, w);
    };
    traced.removeEventListener = (type, listener) => {
      const w = wrapped.get(listener);
      if (!w) return;
      wrapped.delete(listener);
      unlisten?.(type, w);
    };
  }
  return traced;
}

/** Names for the usages the driver knows; anything else is shown as page:id */
const USAGE_NAMES: ReadonlyMap<number, string> = new Map<number, string>([
  ...Object.entries(PID).map(([name, usage]) => [usage, name] as [number, string]),
  [(PAGE_DESKTOP << 16) | 0x30, "X"],
  [(PAGE_DESKTOP << 16) | 0x31, "Y"],
  [(PAGE_DESKTOP << 16) | 0x32, "Z"],
  [(PAGE_DESKTOP << 16) | 0x3b, "DESKTOP_BYTE_COUNT"],
  [pidUsage(0x01), "PID_PHYSICAL_INTERFACE"],
  [pidUsage(0x02), "PID_NORMAL"],
  [pidUsage(0x21), "SET_EFFECT_REPORT"],
  [pidUsage(0x27), "ET_RAMP"],
  [pidUsage(0x28), "ET_CUSTOM_FORCE_DATA"],
  [pidUsage(0x30), "ET_SQUARE"],
  [pidUsage(0x31), "ET_SINE"],
  [pidUsage(0x32), "ET_TRIANGLE"],
  [pidUsage(0x33), "ET_SAWTOOTH_UP"],
  [pidUsage(0x34), "ET_SAWTOOTH_DOWN"],
  [pidUsage(0x40), "ET_SPRING"],
  [pidUsage(0x42), "ET_INERTIA"],
  [pidUsage(0x43), "ET_FRICTION"],
  [pidUsage(0x6f), "OFFSET"],
  [pidUsage(0x71), "PHASE"],
  [pidUsage(0x72), "PERIOD"],
  [pidUsage(0xad), "RAM_POOL_AVAILABLE"],
]);

function usageName(usage: number): string {
  const page = usage >>> 16;
  const id = usage & 0xffff;
  const known = USAGE_NAMES.get(usage);
  if (known) return known;
  if (page === PAGE_ORDINAL) return `ORDINAL_${id}`;
  return `${hex(page, 4)}:${hex(id, 4)}`;
}

function describeItem(item: HidReportItemLike): string {
  const usages = expandUsages(item);
  const list =
    item.isRange && typeof item.usageMinimum === "number" && typeof item.usageMaximum === "number"
      ? `${usageName(item.usageMinimum)}..${usageName(item.usageMaximum)}`
      : usages.length > 6
        ? `${usages.slice(0, 6).map(usageName).join(", ")}, … (${usages.length})`
        : usages.map(usageName).join(", ") || "(no usage)";
  const kind = item.isConstant ? "constant" : item.isArray ? "array" : "variable";
  return `${item.reportSize ?? 0} bit x ${item.reportCount ?? 0}, ${kind}, logical ${item.logicalMinimum ?? "?"}..${item.logicalMaximum ?? "?"}: ${list}`;
}

function describeCollections(collections: readonly HidCollectionLike[], depth: number, out: string[]): void {
  const pad = "  ".repeat(depth);
  for (const c of collections) {
    out.push(`${pad}collection ${hex(c.usagePage ?? 0, 4)}:${hex(c.usage ?? 0, 4)} type ${c.type ?? "?"}`);
    for (const [kind, reports] of [
      ["input", c.inputReports],
      ["output", c.outputReports],
      ["feature", c.featureReports],
    ] as const) {
      for (const r of reports ?? []) {
        const items = r.items ?? [];
        const bits = items.reduce((sum, i) => sum + Math.max(0, i.reportSize ?? 0) * Math.max(0, i.reportCount ?? 0), 0);
        out.push(`${pad}  ${kind} report ${r.reportId ?? 0} (${bits} bits)`);
        for (const item of items) out.push(`${pad}    ${describeItem(item)}`);
      }
    }
    describeCollections(c.children ?? [], depth + 1, out);
  }
}

const PID_REPORT_NAMES: readonly [keyof PidLayout, string][] = [
  ["setEffect", "Set Effect"],
  ["constantForce", "Set Constant Force"],
  ["effectOperation", "Effect Operation"],
  ["setCondition", "Set Condition"],
  ["blockFree", "PID Block Free"],
  ["deviceControl", "PID Device Control"],
  ["deviceGain", "Device Gain"],
  ["createNewEffect", "Create New Effect"],
  ["blockLoad", "PID Block Load"],
  ["pool", "PID Pool"],
];

function describeField(f: PidFieldEntry): string {
  const range = `${f.min}..${f.max}${f.signed ? " signed" : ""}`;
  // Only array (selector) fields carry a usage list
  const selects = f.usages ? ` selects ${f.usages.map(usageName).join(", ")}` : "";
  return `${usageName(f.usage).padEnd(24)} bit ${String(f.bitOffset).padStart(3)}, ${f.bitSize} bits, ${range}${selects}`;
}

/** Which driver path a device without a usable HID PID layout takes, for {@link describeHidDevice} */
function describeNonPid(device: HidDeviceLike): string {
  const model = logitechClassicModel(device.vendorId, device.productId);
  if (model) {
    const report = classicOutputReport(device.collections);
    return report
      ? `HID PID: none. Logitech ${model.name}: driven with the classic Logitech commands on output report ${report.reportId} (${report.bytes} bytes)`
      : `HID PID: none. Logitech ${model.name}, but this interface has no 7-byte output report for the classic Logitech commands`;
  }
  const hidpp = logitechHidppModel(device.vendorId, device.productId);
  if (hidpp) return describeLogitechHidppInterface(device, hidpp);
  if (device.vendorId === LOGITECH_VENDOR_ID) return `HID PID: none. ${LOGITECH_MESSAGE}`;
  const tm = thrustmasterModel(device.vendorId, device.productId);
  if (tm) {
    return thrustmasterInterfaceFits(device.collections, tm)
      ? `HID PID: none. Thrustmaster ${tm.name}: driven with the Thrustmaster commands as report 0x${hex(THRUSTMASTER_COMMAND_REPORT)} (${tm.reportBytes} bytes)`
      : `HID PID: none. Thrustmaster ${tm.name}, but this interface has no ${tm.reportBytes}-byte output report for the Thrustmaster commands`;
  }
  if (device.vendorId === THRUSTMASTER_VENDOR_ID) return `HID PID: none. ${thrustmasterRefusal(device).message}`;
  return "HID PID: no usable Set Constant Force + Effect Operation report";
}

/**
 * Everything the driver knows about a device, as text for a bug report: ids and name, the raw report descriptor
 * (collections, reports, items), then the HID PID reports as {@link parsePidLayout} reads them and the firmware
 * profile, or which other path it takes (a listed classic or HID++ Logitech wheel) or why there is none
 */
export function describeHidDevice(device: HidDeviceLike): string {
  const out: string[] = [];
  out.push(`${deviceName(device)}  [${hex(device.vendorId, 4)}:${hex(device.productId, 4)}]${device.opened ? "  (open)" : ""}`);
  out.push("Report descriptor:");
  describeCollections(device.collections, 1, out);
  const layout = parsePidLayout(device.collections, pidUsageOrderFor(device));
  if (!layout) {
    out.push(describeNonPid(device));
    return out.join("\n");
  }
  if (isThrustmasterRefused(device.vendorId, device.productId)) {
    out.push(`Refused (HID PID ignored): ${thrustmasterRefusal(device).message}`);
  }
  out.push(`PID profile: ${pidProfileName(device)}`);
  const order = pidUsageOrderFor(device);
  out.push(
    order === "descriptor"
      ? "Selector order: the report descriptor's"
      : order === "unordered"
        ? "Selector order: the PID spec's (this browser lists array usages in no fixed order)"
        : `Selector order: ${order.name}'s (this browser lists array usages in no fixed order)`
  );
  out.push("HID PID reports:");
  for (const [key, name] of PID_REPORT_NAMES) {
    const r = layout[key] as PidReportLayout | null | undefined;
    if (!r) {
      out.push(`  ${name}: MISSING`);
      continue;
    }
    out.push(`  ${name}: report ${r.reportId}, ${r.bitLength} bits`);
    for (const f of r.fieldList ?? []) out.push(`    ${describeField(f)}`);
  }
  const types = layout.setEffect ? (getField(layout.setEffect, PID.EFFECT_TYPE)?.usages ?? []) : [];
  out.push(`Effect types: ${types.length > 0 ? types.map(usageName).join(", ") : "(no Set Effect type list)"}`);
  out.push(`Hardware damper: ${layout.hasDamper ? "yes (Damper effect type and a Set Condition report)" : "no"}`);
  out.push(`Condition effects this driver can run: ${layout.conditions.length > 0 ? layout.conditions.join(", ") : "none"}`);
  return out.join("\n");
}

/** One line on the running session, for diagnostics and the trace */
export function describeSession(session: FfbSession): string {
  if (session.kind === "pid") {
    return (
      `pid driver, constant force on effect block ${session.blockIndex}, ` +
      `hardware damper ${session.damperBlockIndex !== null ? `on block ${session.damperBlockIndex}` : "none"}` +
      session.conditionBlocks
        .filter((c) => c.kind !== "damper")
        .map((c) => `, ${c.kind} on block ${c.blockIndex}`)
        .join("") +
      (session.requestedConditions.length > 0 ? ` (asked for: ${session.requestedConditions.join(", ")})` : "")
    );
  }
  if (session.kind === "logitech-hidpp") return describeLogitechHidppSession(session);
  const range = session.rangeChanged ? "range set from the rotation setting" : "the wheel's own range";
  if (session.kind === "thrustmaster") return `thrustmaster driver (report 0x60 commands), ${session.model.name}, ${range}`;
  return `logitech-classic driver, ${session.model.name}, ${range}`;
}

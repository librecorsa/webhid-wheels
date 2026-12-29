// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** Which driver a granted device takes, and how any running session is shut down */
import type { HidDeviceLike, UsbIds } from "./types.js";
import { parsePidLayout, type PidLayout } from "./pid-descriptor.js";
import { pidUsageOrderFor } from "./pid-profiles.js";
import { emergencyStopPidSession, fireAndForget, teardownPidSession, type PidSession } from "./pid-session.js";
import {
  isThrustmasterRefused,
  LOGITECH_HIDPP_WHEELS,
  LOGITECH_VENDOR_ID,
  logitechClassicModel,
  logitechHidppModel,
  THRUSTMASTER_VENDOR_ID,
  THRUSTMASTER_WHEELS,
  thrustmasterModel,
  type LogitechClassicModel,
  type LogitechHidppModel,
  type ThrustmasterModel,
} from "./models.js";
import {
  classicOutputReport,
  logitechClassicReleaseCommands,
  teardownLogitechClassicSession,
  type LogitechClassicSession,
} from "./logitech-classic.js";
import {
  emergencyStopLogitechHidppSession,
  hidppReports,
  teardownLogitechHidppSession,
  type LogitechHidppSession,
} from "./logitech-hidpp.js";
import {
  teardownThrustmasterSession,
  thrustmasterHasCommandReport,
  thrustmasterInterfaceFits,
  thrustmasterReleaseCommands,
  type ThrustmasterSession,
} from "./thrustmaster.js";

export type FfbSession = PidSession | LogitechClassicSession | LogitechHidppSession | ThrustmasterSession;

/** Best-effort shutdown of any session: zero force first. Never throws */
export function teardownSession(session: FfbSession): Promise<void> {
  if (session.kind === "pid") return teardownPidSession(session);
  if (session.kind === "logitech-hidpp") return teardownLogitechHidppSession(session);
  if (session.kind === "thrustmaster") return teardownThrustmasterSession(session);
  return teardownLogitechClassicSession(session);
}

/**
 * The page is going away (pagehide): every stop command is handed to the browser at once, in order, without waiting
 * for any of them, since no later promise may get to run. The writer is killed first, so nothing it queued goes out
 * after them
 */
export function emergencyStopSession(session: FfbSession): void {
  session.writer.kill();
  if (session.kind === "logitech-classic") {
    for (const bytes of logitechClassicReleaseCommands(session)) fireAndForget(() => session.send(bytes));
  } else if (session.kind === "logitech-hidpp") {
    emergencyStopLogitechHidppSession(session);
  } else if (session.kind === "thrustmaster") {
    for (const c of thrustmasterReleaseCommands(session)) fireAndForget(() => session.send(c));
  } else {
    emergencyStopPidSession(session);
  }
}

/**
 * The browser's picker lists joysticks, gamepads, multi-axis controllers and PID devices, plus every interface of the
 * listed HID++ Logitech and Thrustmaster wheels by their USB ids: the vendor-defined collections carrying their reports
 * may not match a generic usage filter.
 */
export const REQUEST_FILTERS = [
  { usagePage: 0x01, usage: 0x04 },
  { usagePage: 0x01, usage: 0x05 },
  { usagePage: 0x01, usage: 0x08 },
  { usagePage: 0x0f },
  ...LOGITECH_HIDPP_WHEELS.map((m) => ({ vendorId: LOGITECH_VENDOR_ID, productId: m.productId })),
  ...THRUSTMASTER_WHEELS.map((m) => ({ vendorId: THRUSTMASTER_VENDOR_ID, productId: m.productId })),
];

/** A device that can be driven, and how (the PID layout is parsed once, here) */
export type FfbPick =
  | { kind: "pid"; device: HidDeviceLike; layout: PidLayout }
  | { kind: "logitech-classic"; device: HidDeviceLike; model: LogitechClassicModel }
  | { kind: "logitech-hidpp"; device: HidDeviceLike; model: LogitechHidppModel }
  | { kind: "thrustmaster"; device: HidDeviceLike; model: ThrustmasterModel };

/** Completeness score of a parsed PID layout so multi-interface bases pick their primary FFB collection reliably */
function pidLayoutScore(layout: PidLayout): number {
  return (
    (layout.setEffect ? 4 : 0) +
    (layout.createNewEffect ? 2 : 0) +
    (layout.blockLoad ? 2 : 0) +
    (layout.deviceControl ? 2 : 0) +
    (layout.deviceGain ? 1 : 0) +
    (layout.setCondition ? 1 : 0)
  );
}

const isPreferred = (d: HidDeviceLike, ids: UsbIds) => d.vendorId === ids.vendorId && d.productId === ids.productId;

/**
 * The interface to drive among the HIDDevices a pick or a grant returned (a wheel may list an input-only interface
 * next to its force-feedback one): the most complete HID PID layout, else the first listed classic Logitech wheel with
 * its output report, else the first listed HID++ wheel interface with a HID++ long report, else a listed Thrustmaster
 * base, preferring an interface that declares report 0x60 before any interface with an output report long enough for
 * its commands. Null when there is none. With `prefer` (the USB ids of the wheel that steers), that wheel's interfaces
 * are picked from first, and the rest only when none of them can be driven.
 */
export function pickFfbDevice(devices: readonly HidDeviceLike[], prefer: UsbIds | null = null): FfbPick | null {
  // The steering wheel's own interfaces first: a rig can grant more than one force-feedback device (active pedals, a
  // second base), and the force belongs on the one that steers
  if (prefer) {
    const own = devices.filter((d) => isPreferred(d, prefer));
    if (own.length > 0 && own.length < devices.length) {
      const pick = pickFfbDevice(own);
      if (pick) return pick;
      return pickFfbDevice(devices.filter((d) => !isPreferred(d, prefer)));
    }
  }
  let bestPid: { device: HidDeviceLike; layout: PidLayout; score: number } | null = null;
  for (const device of devices) {
    // The T500RS and start-up ids are refused even if the browser shows a HID PID collection for them
    if (isThrustmasterRefused(device.vendorId, device.productId)) continue;
    const layout = parsePidLayout(device.collections, pidUsageOrderFor(device));
    if (!layout) continue;
    const score = pidLayoutScore(layout);
    if (!bestPid || score > bestPid.score) bestPid = { device, layout, score };
  }
  if (bestPid) return { kind: "pid", device: bestPid.device, layout: bestPid.layout };
  for (const device of devices) {
    const model = logitechClassicModel(device.vendorId, device.productId);
    if (model && classicOutputReport(device.collections)) return { kind: "logitech-classic", device, model };
  }
  for (const device of devices) {
    const model = logitechHidppModel(device.vendorId, device.productId);
    if (model && hidppReports(device.collections)) return { kind: "logitech-hidpp", device, model };
  }
  for (const device of devices) {
    const model = thrustmasterModel(device.vendorId, device.productId);
    if (model && thrustmasterHasCommandReport(device.collections, model)) return { kind: "thrustmaster", device, model };
  }
  for (const device of devices) {
    const model = thrustmasterModel(device.vendorId, device.productId);
    if (model && thrustmasterInterfaceFits(device.collections, model)) return { kind: "thrustmaster", device, model };
  }
  return null;
}

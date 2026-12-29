// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** The values HID PID firmwares disagree on, per wheel */
import { pidUsage, platformUsageOrder, type SelectorOrder, type UsageOrder } from "./pid-descriptor.js";
import { THRUSTMASTER_VENDOR_ID } from "./models.js";
import type { HidDeviceLike } from "./types.js";

export interface PidProfile {
  /**
   * Set Effect Trigger Button meaning "none". 0xFF on a byte-wide field (DirectInput's "no trigger" is all ones),
   * written past a Logical Maximum of 8 (MOZA R9 Base); 0 is "no button" in USB PID numbering, where buttons count
   * from 1
   */
  noTriggerButton: 0xff | 0;
  /**
   * Set Effect Direction Enable. "unless-axes": cleared when the report has an Axes Enable mask, so the mask (X alone)
   * picks the axis and the angle only counts without one. "always": set
   */
  directionEnable: "unless-axes" | "always";
  /**
   * Set Effect Axes Enable flags. "x": X alone is set. "none": every flag left clear, so Direction Enable and the
   * direction pick the axis
   */
  axisFlags: "x" | "none";
  /**
   * Effect Operation loop count on start. "max" (at most 255) keeps the effect playing for 255 x Duration should a
   * firmware read Duration 0xFFFF as 65.535 s rather than infinite; 1 stops after one Duration in that case
   */
  loopCount: "max" | 1;
  /** Pause after Device Reset (ms) */
  resetSleepMs: number;
  /** Device Control Stop All Effects between the reset and Enable Actuators */
  stopAllAfterReset: boolean;
  /** Pause between Create New Effect and the first PID Block Load read (ms) */
  createSettleMs: number;
}

/**
 * Sent to every PID wheel without an entry of its own, and the values the Linux PID driver sends too: Trigger Button 0,
 * Direction Enable set with no axis flag, Reset then Stop All before Enable Actuators. Confirmed on a MOZA R9 Base on
 * Windows
 */
export const GENERIC_PID_PROFILE: PidProfile = {
  noTriggerButton: 0,
  directionEnable: "always",
  axisFlags: "none",
  loopCount: "max",
  resetSleepMs: 60,
  stopAllAfterReset: true,
  createSettleMs: 0,
};

/**
 * For the reports Thrustmaster's Windows driver adds to its wheels. Set Effect goes out with X alone in the Axes Enable
 * mask and Direction Enable cleared (byte 2 = 0x40), and Create New Effect gets a short pause before PID Block Load is
 * read
 */
export const THRUSTMASTER_PID_PROFILE: PidProfile = {
  noTriggerButton: 0,
  directionEnable: "unless-axes",
  axisFlags: "x",
  loopCount: "max",
  resetSleepMs: 60,
  stopAllAfterReset: true,
  createSettleMs: 20,
};

/**
 * The PID selector order of the descriptor Thrustmaster's Windows driver (2.11.57) gives its wheels: the order Windows'
 * HID parser encodes each usage in, measured on a TS-PC Racer. Effect Operation 1 is Stop there, not Start, and Device
 * Control 1 is Reset, not Enable Actuators: with the PID spec's order a Start is a Stop, every write is accepted and
 * the wheel never moves. The effect types swap Sine and Triangle; Block Load is the spec's. A T150 works with it too.
 * Not measured on another model
 */
const THRUSTMASTER_WINDOWS_SELECTOR_ORDER: SelectorOrder = {
  name: "Thrustmaster Windows driver",
  usages: [
    0x26, 0x30, 0x32, 0x31, 0x33, 0x34, 0x40, 0x41, // Effect Type: Constant, Square, Triangle, Sine, Saw Up / Down, Spring, Damper
    0x7b, 0x79, 0x7a, // Effect Operation: Stop, Start, Start Solo
    0x8c, 0x8d, 0x8e, // Block Load Status: Success, Full, Error
    0x9a, 0x99, 0x97, 0x98, 0x9b, 0x9c, // Device Control: Reset, Stop All, Enable / Disable Actuators, Pause, Continue
  ].map(pidUsage),
};

/**
 * Wheels with their own profile, by USB vendor / product id (an entry without `productId` applies to that vendor's HID
 * PID devices when no product-specific entry matches). `selectorOrder`: the order the wheel's descriptor declares its
 * PID selectors in, where it is not the PID spec's and the browser lists them unordered (Chrome on Windows)
 */
export const PID_QUIRKS: readonly {
  vendorId: number;
  productId?: number;
  name: string;
  profile: PidProfile;
  selectorOrder?: SelectorOrder;
}[] = [
  {
    vendorId: 0x11ff,
    productId: 0x3245,
    name: "PXN V10 / V99",
    profile: {
      noTriggerButton: 0,
      directionEnable: "always",
      axisFlags: "x",
      loopCount: 1,
      resetSleepMs: 30,
      stopAllAfterReset: true,
      createSettleMs: 20,
    },
  },
  {
    vendorId: THRUSTMASTER_VENDOR_ID,
    name: "Thrustmaster",
    profile: THRUSTMASTER_PID_PROFILE,
    selectorOrder: THRUSTMASTER_WINDOWS_SELECTOR_ORDER,
  },
];

type Ids = Pick<HidDeviceLike, "vendorId" | "productId">;

function pidQuirkFor(device: Ids) {
  return (
    PID_QUIRKS.find((q) => q.vendorId === device.vendorId && q.productId === device.productId) ??
    PID_QUIRKS.find((q) => q.vendorId === device.vendorId && q.productId === undefined)
  );
}

/**
 * The selector order to parse a device's PID reports with: the browser's own where it keeps the descriptor's order,
 * else the device's {@link PID_QUIRKS} `selectorOrder`, else the PID spec's ("unordered"). `platform` is the browser's
 * platformUsageOrder()
 */
export function pidUsageOrderFor(device: Ids, platform: "descriptor" | "unordered" = platformUsageOrder()): UsageOrder {
  if (platform === "descriptor") return platform;
  return pidQuirkFor(device)?.selectorOrder ?? platform;
}

export function pidProfileFor(device: Ids): PidProfile {
  return pidQuirkFor(device)?.profile ?? GENERIC_PID_PROFILE;
}

/** "generic", or the entry's wheel name, for diagnostics */
export function pidProfileName(device: Ids): string {
  return pidQuirkFor(device)?.name ?? "generic";
}

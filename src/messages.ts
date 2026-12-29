// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** Why a device cannot be driven, in plain English, each with its status code */
import {
  isThrustmasterPidWheel,
  LOGITECH_VENDOR_ID,
  LOGITECH_WEBHID_NAMES,
  logitechClassicModel,
  logitechHidppModel,
  THRUSTMASTER_NAMES,
  THRUSTMASTER_STARTUP_PRODUCT_IDS,
  THRUSTMASTER_VENDOR_ID,
  thrustmasterModel,
} from "./models.js";
import type { HidDeviceLike, WheelStatusCode } from "./types.js";

export interface Refusal {
  code: WheelStatusCode;
  message: string;
}

export const NO_PID_MESSAGE = "This device does not expose HID PID force feedback (no Set Constant Force / Effect Operation report)";
export const LOGITECH_MESSAGE = `Only the Logitech ${LOGITECH_WEBHID_NAMES} take force feedback from a web page`;
const THRUSTMASTER_MESSAGE = `Only the Thrustmaster ${THRUSTMASTER_NAMES} take force feedback from a web page`;

export function deviceName(d: HidDeviceLike): string {
  return d.productName?.trim() || `HID device ${d.vendorId.toString(16).padStart(4, "0")}:${d.productId.toString(16).padStart(4, "0")}`;
}

/** Why a Thrustmaster device that is not a listed base is refused */
export function thrustmasterRefusal(device: HidDeviceLike): Refusal {
  if (isThrustmasterPidWheel(device.vendorId, device.productId)) {
    return {
      code: "unsupported-interface",
      message:
        "The browser drives this Thrustmaster wheel through its HID PID force-feedback reports, and this interface shows none (Chrome on Windows does)",
    };
  }
  if (!THRUSTMASTER_STARTUP_PRODUCT_IDS.includes(device.productId)) return { code: "unsupported-wheel", message: THRUSTMASTER_MESSAGE };
  return {
    code: "startup-mode",
    message:
      `This Thrustmaster wheel is still in its start-up mode (044f:${device.productId.toString(16).padStart(4, "0")}), ` +
      "which a driver has to switch it out of (Thrustmaster's on Windows, hid-tminit on Linux); a web page cannot",
  };
}

/** Why a picked device cannot be driven */
export function refusalFor(device: HidDeviceLike): Refusal {
  const model = logitechClassicModel(device.vendorId, device.productId);
  if (model) return { code: "unsupported-interface", message: `This ${model.name} interface has no 7-byte output report for force feedback` };
  const hidpp = logitechHidppModel(device.vendorId, device.productId);
  if (hidpp) {
    return { code: "unsupported-interface", message: `This ${hidpp.name} interface has no HID++ long report (output report 0x11) for force feedback` };
  }
  if (device.vendorId === LOGITECH_VENDOR_ID) return { code: "unsupported-wheel", message: LOGITECH_MESSAGE };
  const tm = thrustmasterModel(device.vendorId, device.productId);
  if (tm) return { code: "unsupported-interface", message: `This ${tm.name} interface has no ${tm.reportBytes}-byte output report for force feedback` };
  if (device.vendorId === THRUSTMASTER_VENDOR_ID) return thrustmasterRefusal(device);
  return { code: "no-force-feedback", message: NO_PID_MESSAGE };
}

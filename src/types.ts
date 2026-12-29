// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** Types shared by every module. Nothing here touches the page or a device. */

/* ------------------------------------------------------------------------------------------------------------ */
/* The slice of WebHID that is used (TypeScript's DOM library does not include it)                               */
/* ------------------------------------------------------------------------------------------------------------ */

/** One field group of a report descriptor (HIDReportItem) */
export interface HidReportItemLike {
  /** Each usage is (usagePage << 16) | usageId */
  usages?: readonly number[];
  usageMinimum?: number;
  usageMaximum?: number;
  isRange?: boolean;
  reportSize?: number;
  reportCount?: number;
  logicalMinimum?: number;
  logicalMaximum?: number;
  isArray?: boolean;
  isConstant?: boolean;
}

export interface HidReportInfoLike {
  reportId?: number;
  items?: readonly HidReportItemLike[];
}

export interface HidCollectionLike {
  usagePage?: number;
  usage?: number;
  type?: number;
  children?: readonly HidCollectionLike[];
  inputReports?: readonly HidReportInfoLike[];
  outputReports?: readonly HidReportInfoLike[];
  featureReports?: readonly HidReportInfoLike[];
}

/** An input report as HIDInputReportEvent hands it over: the data without the report id */
export interface HidInputReportEventLike {
  reportId: number;
  data: DataView;
}

/** The slice of HIDDevice that is used */
export interface HidDeviceLike {
  opened: boolean;
  vendorId: number;
  productId: number;
  productName: string;
  collections: readonly HidCollectionLike[];
  open(): Promise<void>;
  close(): Promise<void>;
  sendReport(reportId: number, data: Uint8Array): Promise<void>;
  sendFeatureReport(reportId: number, data: Uint8Array): Promise<void>;
  receiveFeatureReport(reportId: number): Promise<DataView>;
  /** Input reports: the replies of a HID++ wheel. Optional, as only that driver needs them */
  addEventListener?(type: "inputreport", listener: (e: HidInputReportEventLike) => void): void;
  removeEventListener?(type: "inputreport", listener: (e: HidInputReportEventLike) => void): void;
}

/** The slice of navigator.hid that is used */
export interface HidApiLike {
  requestDevice(options: { filters: { vendorId?: number; productId?: number; usagePage?: number; usage?: number }[] }): Promise<HidDeviceLike[]>;
  getDevices(): Promise<HidDeviceLike[]>;
  addEventListener(type: "connect" | "disconnect", listener: (e: { device: HidDeviceLike }) => void): void;
  removeEventListener(type: "connect" | "disconnect", listener: (e: { device: HidDeviceLike }) => void): void;
}

/** A device's USB vendor and product ids */
export interface UsbIds {
  vendorId: number;
  productId: number;
}

/* ------------------------------------------------------------------------------------------------------------ */
/* Clock and timers                                                                                              */
/* ------------------------------------------------------------------------------------------------------------ */

/** Clock and timers, injectable so the rate limiting can be tested without waiting */
export interface FfbDeps {
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  sleep: (ms: number) => Promise<void>;
}

export const defaultFfbDeps: FfbDeps = {
  now: () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/* ------------------------------------------------------------------------------------------------------------ */
/* Status                                                                                                        */
/* ------------------------------------------------------------------------------------------------------------ */

export type WheelState = "unsupported" | "idle" | "connecting" | "ready" | "error";

/** Stable names for what a status says, so an app can show its own words for each */
export type WheelStatusCode =
  /** Nothing is connected and there is nothing to report */
  | "idle"
  /** No WebHID here: another browser, or the page is not on https or localhost */
  | "unsupported-browser"
  /** The user has not allowed a wheel on this site yet: connect from a click */
  | "pair"
  /** The browser's device list was closed without a pick */
  | "none-selected"
  /** The wheel was unplugged or switched off */
  | "disconnected"
  | "connecting"
  /** A setup failed and is being tried again */
  | "retrying"
  | "ready"
  /** The browser's device picker failed */
  | "picker-failed"
  /** The browser would not list the allowed devices */
  | "devices-failed"
  /** The device shows no force feedback a page can drive */
  | "no-force-feedback"
  /** A wheel that is driven, on an interface that cannot carry its commands */
  | "unsupported-interface"
  /** A Logitech or Thrustmaster model that takes no force feedback from a page */
  | "unsupported-wheel"
  /** A Thrustmaster wheel that a driver has not switched out of its start-up id yet */
  | "startup-mode"
  /** The system would not open the device (on Linux: a missing udev rule) */
  | "open-refused"
  /** The system would not send the wheel its commands */
  | "write-refused"
  | "setup-failed"
  /** Writes failed while the wheel was running */
  | "write-failed"
  /** The wheel kept restarting after its setup, so it is left alone */
  | "restart-loop"
  /** Held off with setSuspended */
  | "suspended";

export interface WheelStatus {
  state: WheelState;
  code: WheelStatusCode;
  /** The wheel's name as the browser gives it, where there is one */
  device: string | null;
  /** Plain English; null when the state says it all */
  message: string | null;
}

/* ------------------------------------------------------------------------------------------------------------ */
/* Setup results                                                                                                 */
/* ------------------------------------------------------------------------------------------------------------ */

export type SetupResult<S> =
  | { ok: true; session: S }
  | {
      ok: false;
      /** The device has no force feedback that can be used (as opposed to a failure worth trying again) */
      unsupported: boolean;
      code: WheelStatusCode;
      message: string;
    };

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The code for a setup that threw: the system refusing the open is told apart from everything else */
export function failureCode(message: string): WheelStatusCode {
  return /failed to open the device/i.test(message) ? "open-refused" : "setup-failed";
}

/** Runs a write whose failure must not stop a cleanup (the device may already be gone) */
export async function bestEffort(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch {
    // device may already be gone
  }
}

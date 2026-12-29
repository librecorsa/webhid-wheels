// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** Racing wheel force feedback in the browser over WebHID. The API is described in docs/API.md */
export { connectWheel, createWheel, isWebHidSupported, reconnectWheel, Wheel, WheelError, type PageEvents, type WheelOptions } from "./wheel.js";
export { createForceLimiter, type ForceLimiter, type ForceLimiterOptions } from "./limiter.js";
export { REV_LIGHT_COUNT, revLightMask } from "./rev-lights.js";
export {
  gamepadUsbIds,
  knownDevice,
  KNOWN_DEVICES,
  lookupWheel,
  WHEEL_MAKER_VENDORS,
  wheelMakerOf,
  wheelSupport,
  WHEEL_SUPPORT,
  type DeviceKind,
  type DeviceMode,
  type KnownDevice,
  type PedalLayout,
  type SupportLevel,
  type WheelInfo,
  type WheelProtocol,
  type WheelSupport,
  type WheelSupportRow,
} from "./devices.js";
export { hidPlatform, isHidOpenRefusal, UDEV_RULE_FILE, udevCommands, type HidPlatform } from "./platform.js";
export { IDLE_ZERO_MS } from "./driver.js";
export type { FfbDeps, HidApiLike, HidDeviceLike, UsbIds, WheelState, WheelStatus, WheelStatusCode } from "./types.js";
export { VERSION } from "./version.js";

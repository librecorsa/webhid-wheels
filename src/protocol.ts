// SPDX-License-Identifier: LicenseRef-MIT-Credit
/**
 * The lower-level pieces, for apps that want to drive a wheel their own way. Forces here are raw PID magnitudes along
 * +X: + pushes the rim LEFT, the opposite of the main entry. These carry only the guards written in docs/SAFETY.md
 * for the driver; the tab-hidden stop and the strength cap belong to the main entry's `Wheel`.
 */
export {
  DISCONNECTED_MESSAGE,
  HOTPLUG_DELAY_MS,
  IDLE_ZERO_MS,
  isFatalStatus,
  NONE_SELECTED_MESSAGE,
  PAIR_MESSAGE,
  RESTART_LIMIT,
  RESTART_WINDOW_MS,
  SETUP_ATTEMPTS,
  SETUP_RETRY_MS,
  WheelDriver,
} from "./driver.js";
export {
  buildReport,
  CONDITION_SATURATION,
  forceToRaw,
  ordinalUsage,
  parsePidLayout,
  PID,
  platformUsageOrder,
  selectedUsage,
  selectorValue,
  unpackReport,
  type ConditionKind,
  type OptionalConditionKind,
  type PidFieldEntry,
  type PidFieldLayout,
  type PidLayout,
  type PidReportLayout,
  type SelectorOrder,
  type UsageOrder,
} from "./pid-descriptor.js";
export { GENERIC_PID_PROFILE, PID_QUIRKS, pidProfileFor, pidUsageOrderFor, THRUSTMASTER_PID_PROFILE, type PidProfile } from "./pid-profiles.js";
export {
  buildSetEffectReport,
  conditionReportValues,
  describePidState,
  pidStateLayout,
  setupPidDevice,
  teardownPidSession,
  type PidSession,
  type PidSetupOptions,
  type PidSetupResult,
} from "./pid-session.js";
export {
  classicOutputReport,
  setupLogitechClassicDevice,
  teardownLogitechClassicSession,
  type LogitechClassicSession,
  type LogitechClassicSetupOptions,
} from "./logitech-classic.js";
export {
  HIDPP_FEATURE_FORCE_FEEDBACK,
  HIDPP_LONG_REPORT,
  HIDPP_REPLY_TIMEOUT_MS,
  HIDPP_SOFTWARE_ID,
  HIDPP_STREAM_REPLY_MS,
  HIDPP_VERY_LONG_REPORT,
  HidppError,
  HidppLink,
  hidppReports,
  setupLogitechHidppDevice,
  teardownLogitechHidppSession,
  type HidppReports,
  type LogitechHidppSession,
  type LogitechHidppSetupOptions,
} from "./logitech-hidpp.js";
export {
  setupThrustmasterDevice,
  teardownThrustmasterSession,
  THRUSTMASTER_COMMAND_REPORT,
  THRUSTMASTER_GAIN,
  THRUSTMASTER_WRITE_SPACING_MS,
  thrustmasterHasCommandReport,
  thrustmasterInterfaceFits,
  type ThrustmasterCommand,
  type ThrustmasterSession,
  type ThrustmasterSetupOptions,
} from "./thrustmaster.js";
export { emergencyStopSession, pickFfbDevice, REQUEST_FILTERS, teardownSession, type FfbPick, type FfbSession } from "./sessions.js";
export { describeHidDevice, HID_STREAM_TRACE_SIZE, HID_TRACE_SIZE, HidTrace, tracedDevice } from "./diagnostics.js";
export {
  LOGITECH_CLASSIC_MAX_RANGE_DEG,
  LOGITECH_CLASSIC_MIN_RANGE_DEG,
  LOGITECH_CLASSIC_WHEELS,
  LOGITECH_HIDPP_MAX_RANGE_DEG,
  LOGITECH_HIDPP_MIN_RANGE_DEG,
  LOGITECH_HIDPP_WHEELS,
  LOGITECH_VENDOR_ID,
  THRUSTMASTER_PID_PRODUCT_IDS,
  THRUSTMASTER_REFUSED_PRODUCT_IDS,
  THRUSTMASTER_STARTUP_PRODUCT_IDS,
  THRUSTMASTER_VENDOR_ID,
  THRUSTMASTER_WHEELS,
  type LogitechClassicModel,
  type LogitechHidppModel,
  type ThrustmasterModel,
} from "./models.js";
export { ForceWriter, FORCE_KEEPALIVE_MS, WRITE_TIMEOUT_MS, type SessionBase, type WriterChannel } from "./writer.js";
export {
  defaultFfbDeps,
  type FfbDeps,
  type HidApiLike,
  type HidDeviceLike,
  type HidCollectionLike,
  type HidInputReportEventLike,
  type HidReportInfoLike,
  type HidReportItemLike,
  type SetupResult,
} from "./types.js";

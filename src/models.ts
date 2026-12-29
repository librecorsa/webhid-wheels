// SPDX-License-Identifier: LicenseRef-MIT-Credit
/**
 * The wheels that need their maker's own commands (they have no HID PID descriptor), by USB id, and the ones that are
 * refused. Ids and ranges are facts gathered from the open Linux drivers for these wheels: hid-lg4ff, new-lg4ff,
 * hid-logitech-hidpp, hid-tmff2 and hid-tminit.
 */

export const LOGITECH_VENDOR_ID = 0x046d;

export interface LogitechClassicModel {
  productId: number;
  name: string;
  /** Five rev lights on the rim */
  revLeds?: boolean;
}

/**
 * Logitech wheels that take the classic 7-byte commands, all with a rotation of 40 to 900 degrees.
 *
 * The G923 for PlayStation is listed by its PC-mode id (c266) and behaves as a G29. Its centring spring, constant
 * force, stop and rev light commands were checked by hand on a c266 wheel in Chrome on macOS. Its PlayStation-mode id
 * (c267) is left out: it has to be switched first, after which it is another USB device.
 *
 * Also left out: the Driving Force Pro (c298), whose steering axis keeps its full range after a range change; a wheel
 * in a compatibility mode (c294, which a G29 can show); and the G PRO.
 */
export const LOGITECH_CLASSIC_WHEELS: readonly LogitechClassicModel[] = [
  { productId: 0xc299, name: "G25" },
  { productId: 0xc29b, name: "G27", revLeds: true },
  { productId: 0xc29a, name: "Driving Force GT" },
  { productId: 0xc24f, name: "G29", revLeds: true },
  { productId: 0xc266, name: "G923 for PlayStation (PC mode)", revLeds: true },
];
export const LOGITECH_CLASSIC_MIN_RANGE_DEG = 40;
export const LOGITECH_CLASSIC_MAX_RANGE_DEG = 900;

export function logitechClassicModel(vendorId: number, productId: number): LogitechClassicModel | null {
  if (vendorId !== LOGITECH_VENDOR_ID) return null;
  return LOGITECH_CLASSIC_WHEELS.find((m) => m.productId === productId) ?? null;
}

export interface LogitechHidppModel {
  productId: number;
  name: string;
}

/**
 * Logitech wheels with HID++ 2.0 force feedback (feature 0x8123), by their PC-mode ids. In Xbox mode, how they start
 * until Logitech G HUB switches them, they are not HID devices and the browser cannot see them. The G923 for
 * PlayStation is not one of them. The G PRO (c268 / c272) is left out: it does not use this feature, and c272 is also
 * the RS50's id in compatibility mode.
 */
export const LOGITECH_HIDPP_WHEELS: readonly LogitechHidppModel[] = [
  { productId: 0xc262, name: "G920" },
  { productId: 0xc26e, name: "G923 for Xbox" },
];
export const LOGITECH_HIDPP_MIN_RANGE_DEG = 180;
export const LOGITECH_HIDPP_MAX_RANGE_DEG = 900;

export function logitechHidppModel(vendorId: number, productId: number): LogitechHidppModel | null {
  if (vendorId !== LOGITECH_VENDOR_ID) return null;
  return LOGITECH_HIDPP_WHEELS.find((m) => m.productId === productId) ?? null;
}

const nameList = (names: readonly string[]) =>
  names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : (names[0] ?? "");

/** "G25, G27, Driving Force GT, G29 and G923 for PlayStation (PC mode)" */
export const LOGITECH_CLASSIC_NAMES = nameList(LOGITECH_CLASSIC_WHEELS.map((m) => m.name));
/** "G920 and G923 for Xbox" */
export const LOGITECH_HIDPP_NAMES = nameList(LOGITECH_HIDPP_WHEELS.map((m) => m.name));
/** Every Logitech wheel a page can drive */
export const LOGITECH_WEBHID_NAMES = nameList([...LOGITECH_CLASSIC_WHEELS, ...LOGITECH_HIDPP_WHEELS].map((m) => m.name));

export const THRUSTMASTER_VENDOR_ID = 0x044f;

/**
 * Start-up ids: a Thrustmaster wheel first shows itself without force feedback, until a driver sends it a USB control
 * request that switches it to its own id. WebHID cannot send that request.
 */
export const THRUSTMASTER_STARTUP_PRODUCT_IDS: readonly number[] = [0xb65d, 0xb664, 0xb69c, 0xb691, 0xb688];

/** Refused even when the browser sees a HID PID collection for them: the T500RS */
export const THRUSTMASTER_REFUSED_PRODUCT_IDS: readonly number[] = [0xb65e];

/**
 * The T150 and TMX take another command set than the belt bases below, but Chrome on Windows shows them with HID PID
 * reports, so the HID PID driver takes them. Where the browser shows no PID collection they are refused.
 */
export const THRUSTMASTER_PID_PRODUCT_IDS: readonly number[] = [0xb677, 0xb67f];

export interface ThrustmasterModel {
  productId: number;
  name: string;
  /** Rotation lock to lock (degrees) the base takes */
  minRangeDeg: number;
  maxRangeDeg: number;
  /**
   * "t300rs": open and close are one command each. "t248" (also TX, TS-XW, TS-PC): seven setup packets first, and
   * open and close are two commands each. The effect commands are the same for both
   */
  family: "t300rs" | "t248";
  /** Data bytes of the command report: 63, or 31 for the T300RS in PS4 mode */
  reportBytes: 63 | 31;
}

/**
 * Thrustmaster belt bases driven with the report 0x60 command set. The T-GT II shares the T300RS id and the T128 the
 * T248's.
 */
export const THRUSTMASTER_WHEELS: readonly ThrustmasterModel[] = [
  { productId: 0xb66e, name: "T300RS or T-GT II", minRangeDeg: 40, maxRangeDeg: 1080, family: "t300rs", reportBytes: 63 },
  { productId: 0xb66f, name: "T300RS (F1 mode)", minRangeDeg: 40, maxRangeDeg: 1080, family: "t300rs", reportBytes: 63 },
  { productId: 0xb66d, name: "T300RS (PS4 mode)", minRangeDeg: 40, maxRangeDeg: 1080, family: "t300rs", reportBytes: 31 },
  // "Advanced Mode Racer": also any base in Advanced mode with an SF1000 or Hypercar rim
  { productId: 0xb696, name: "T248, T128, or a base in Advanced mode", minRangeDeg: 140, maxRangeDeg: 900, family: "t248", reportBytes: 63 },
  { productId: 0xb669, name: "TX", minRangeDeg: 140, maxRangeDeg: 900, family: "t248", reportBytes: 63 },
  { productId: 0xb692, name: "TS-XW", minRangeDeg: 140, maxRangeDeg: 1080, family: "t248", reportBytes: 63 },
  { productId: 0xb689, name: "TS-PC Racer", minRangeDeg: 140, maxRangeDeg: 1080, family: "t248", reportBytes: 63 },
];

export function thrustmasterModel(vendorId: number, productId: number): ThrustmasterModel | null {
  if (vendorId !== THRUSTMASTER_VENDOR_ID) return null;
  return THRUSTMASTER_WHEELS.find((m) => m.productId === productId) ?? null;
}

/** True for a Thrustmaster wheel that is refused whatever its descriptor shows (T500RS, start-up ids) */
export function isThrustmasterRefused(vendorId: number, productId: number): boolean {
  if (vendorId !== THRUSTMASTER_VENDOR_ID) return false;
  return THRUSTMASTER_REFUSED_PRODUCT_IDS.includes(productId) || THRUSTMASTER_STARTUP_PRODUCT_IDS.includes(productId);
}

/** True for the T150 or TMX */
export function isThrustmasterPidWheel(vendorId: number, productId: number): boolean {
  return vendorId === THRUSTMASTER_VENDOR_ID && THRUSTMASTER_PID_PRODUCT_IDS.includes(productId);
}

export const THRUSTMASTER_NAMES = "T300RS, T-GT II, T248, TX, TS-XW and TS-PC";

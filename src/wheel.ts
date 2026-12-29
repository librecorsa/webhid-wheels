// SPDX-License-Identifier: LicenseRef-MIT-Credit
/**
 * The wheel as an app sees it: + force turns the rim to the right, a strength cap, and the force stopping by itself
 * when it is not renewed, when the tab hides, when the page goes away and when the wheel is unplugged
 */
import { lookupWheel, type WheelInfo, type WheelProtocol } from "./devices.js";
import { IDLE_ZERO_MS, WheelDriver } from "./driver.js";
import {
  defaultFfbDeps,
  type FfbDeps,
  type HidApiLike,
  type UsbIds,
  type WheelStatus,
  type WheelStatusCode,
} from "./types.js";

/** The slice of `window` and `document` that is listened to (tests and pages without them pass their own, or null) */
export interface PageEvents {
  window: {
    addEventListener(type: string, listener: (e: any) => void): void;
    removeEventListener(type: string, listener: (e: any) => void): void;
  };
  document: {
    visibilityState: string;
    addEventListener(type: string, listener: (e: any) => void): void;
    removeEventListener(type: string, listener: (e: any) => void): void;
  };
}

/** The cap when an app sets none */
const DEFAULT_MAX_FORCE = 0.3;

export interface WheelOptions {
  /** Cap on the force, 0..1. Default 0.3: a direct-drive wheel at full strength can hurt. Let the player raise it */
  maxForce?: number;
  /** Flip the direction, for a wheel that turns the wrong way */
  invert?: boolean;
  /** Rotation to set, lock to lock (degrees), where the wheel takes one from a page */
  rotationDeg?: number;
  /** USB ids of the wheel that steers: it is picked first when several devices are allowed */
  preferDevice?: UsbIds;
  onStatus?: (status: WheelStatus) => void;
  /** Replaces navigator.hid (tests, a fake wheel) */
  hid?: HidApiLike;
  /** Replaces the clock and timers (tests) */
  deps?: FfbDeps;
  /** Replaces window and document */
  page?: PageEvents | null;
}

const clampUnit = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);

function browserPage(): PageEvents | null {
  return typeof window !== "undefined" && typeof document !== "undefined" ? { window, document } : null;
}

export class Wheel {
  private readonly driver: WheelDriver;
  private readonly deps: FfbDeps;
  private readonly page: PageEvents | null;
  private readonly listeners = new Set<(s: WheelStatus) => void>();
  private cap: number;
  private inverted: boolean;
  /** The force last asked for, −1..1, + right; 0 once anything stopped it */
  private requested = 0;
  private lastForceMs = 0;
  private watchdog: unknown = null;
  private closing: Promise<void> | null = null;
  private wantedFriction = false;
  private wantedInertia = false;

  constructor(options: WheelOptions = {}) {
    this.deps = options.deps ?? defaultFfbDeps;
    this.driver = new WheelDriver(options.hid, this.deps);
    this.page = options.page === undefined ? browserPage() : options.page;
    this.cap = clampUnit(options.maxForce ?? DEFAULT_MAX_FORCE);
    this.inverted = options.invert ?? false;
    if (options.rotationDeg !== undefined) this.driver.setRotationDeg(options.rotationDeg);
    if (options.preferDevice) this.driver.preferDevice(options.preferDevice);
    if (options.onStatus) this.listeners.add(options.onStatus);
    this.driver.subscribe(this.onDriverStatus);
    this.page?.document.addEventListener("visibilitychange", this.onVisibility);
    this.page?.window.addEventListener("pagehide", this.onPageHide);
    this.page?.window.addEventListener("pageshow", this.onPageShow);
  }

  get status(): WheelStatus {
    return this.driver.status;
  }

  /** The wheel's name as the browser gives it; null when none is in play */
  get name(): string | null {
    return this.driver.status.device;
  }

  /** The command set of the connected wheel; null when none is ready */
  get protocol(): WheelProtocol | null {
    const kind = this.driver.sessionKind();
    return kind === "pid" ? "hid-pid" : kind;
  }

  /** What is known about the connected wheel's USB id; null when none is ready */
  get info(): WheelInfo | null {
    const ids = this.driver.usbIds();
    return ids ? lookupWheel(ids.vendorId, ids.productId) : null;
  }

  /** The USB vendor id of the wheel in use or last tried (a Linux udev rule names it); null before any */
  get vendorId(): number | null {
    return this.driver.lastVendorId();
  }

  /** Listens for status changes; returns the unsubscribe */
  onStatus(listener: (status: WheelStatus) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /**
   * Opens the browser's device picker and sets the picked wheel up. Call it straight from a click handler. Resolves to
   * whether a wheel is ready; `status` says why not
   */
  connect(): Promise<boolean> {
    if (this.closing) return Promise.resolve(false);
    return this.driver.connect().then((name) => name !== null);
  }

  /** Sets up a wheel the user allowed earlier, without a picker (page load) */
  reconnect(): Promise<boolean> {
    if (this.closing) return Promise.resolve(false);
    return this.driver.reconnect().then((name) => name !== null);
  }

  /**
   * −1..1, + turns the rim to the right. Call it every frame: a force that is not renewed for {@link IDLE_ZERO_MS} ms is
   * zeroed. While the tab is hidden it is zero whatever is asked
   */
  setForce(force: number): void {
    if (this.closing) return;
    // Nothing asked of a wheel that is not ready is remembered
    const ready = this.driver.sessionKind() !== null;
    this.requested = ready && Number.isFinite(force) ? Math.min(1, Math.max(-1, force)) : 0;
    this.lastForceMs = this.deps.now();
    this.driver.setForce(this.outgoing());
    if (this.watchdog === null && this.requested !== 0) this.armWatchdog(IDLE_ZERO_MS);
  }

  get maxForce(): number {
    return this.cap;
  }

  /** A lower cap takes effect at once; a higher one with the next setForce */
  set maxForce(value: number) {
    const before = Math.abs(this.outgoing());
    this.cap = clampUnit(value);
    if (Math.abs(this.outgoing()) < before) this.driver.holdForce(this.outgoing());
  }

  get invert(): boolean {
    return this.inverted;
  }

  /** A change zeroes the force: the next setForce goes out the other way round */
  set invert(value: boolean) {
    if (value === this.inverted) return;
    this.inverted = value;
    this.requested = 0;
    this.driver.zeroForce();
  }

  /** Zero force and the condition effects, rev lights off, now */
  stop(): void {
    this.requested = 0;
    this.driver.stop();
  }

  /** Whether the connected wheel takes a rotation from a page (the Logitech and Thrustmaster command sets) */
  get hasRotation(): boolean {
    const kind = this.driver.sessionKind();
    return kind !== null && kind !== "pid";
  }

  /** Rotation lock to lock (degrees); ignored by HID PID wheels. Kept for the next connect */
  setRotation(deg: number): void {
    if (!this.closing) this.driver.setRotationDeg(deg);
  }

  get hasRevLights(): boolean {
    return this.driver.hasRevLeds();
  }

  /** Bit 0 = the first light … bit 4 = the fifth (see revLightMask) */
  setRevLights(mask: number): void {
    if (!this.closing) this.driver.setRevLeds(this.hidden() ? 0 : mask);
  }

  /** Whether the wheel runs a damper of its own (HID PID) */
  get hasDamper(): boolean {
    return this.driver.hasHardwareDamper();
  }

  /** The wheel's own damper, 0..1. Like the force, renew it: it is zeroed when nothing drives the wheel */
  setDamper(coeff: number): void {
    if (!this.closing) this.driver.setDamper(this.hidden() ? 0 : coeff);
  }

  get hasFriction(): boolean {
    return this.driver.offersCondition("friction");
  }

  get hasInertia(): boolean {
    return this.driver.offersCondition("inertia");
  }

  /** The wheel's own friction, 0..1 (HID PID). The first value above 0 sets the wheel up again with the effect */
  setFriction(coeff: number): void {
    this.condition("friction", coeff);
  }

  /** The wheel's own inertia, 0..1 (HID PID). The first value above 0 sets the wheel up again with the effect */
  setInertia(coeff: number): void {
    this.condition("inertia", coeff);
  }

  /** Which wheel steers, when several devices are allowed */
  preferDevice(ids: UsbIds | null): void {
    this.driver.preferDevice(ids);
  }

  /** Let go of the wheel while another program drives it, and take it back */
  setSuspended(suspended: boolean, keepRotation = false): void {
    if (this.closing) return;
    this.requested = 0;
    this.driver.setSuspended(suspended, keepRotation);
  }

  /** A plain-text report for a bug report */
  diagnose(): Promise<string> {
    return this.driver.diagnose();
  }

  /** Zero force, then release the wheel. The object is done with afterwards */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.requested = 0;
    this.clearWatchdog();
    this.driver.zeroForce();
    // The page listeners stay until the teardown is through, so a page closed meanwhile is still stopped
    this.closing = this.driver.dispose().finally(() => {
      this.page?.document.removeEventListener("visibilitychange", this.onVisibility);
      this.page?.window.removeEventListener("pagehide", this.onPageHide);
      this.page?.window.removeEventListener("pageshow", this.onPageShow);
    });
    return this.closing;
  }

  private hidden(): boolean {
    return this.page?.document.visibilityState === "hidden";
  }

  /** The raw PID magnitude for the driver: + pushes the rim left, so the sign flips */
  private outgoing(): number {
    if (this.hidden()) return 0;
    const capped = Math.min(this.cap, Math.max(-this.cap, this.requested));
    return (this.inverted ? capped : -capped) || 0;
  }

  private condition(kind: "friction" | "inertia", coeff: number): void {
    if (this.closing) return;
    const wanted = kind === "friction" ? this.wantedFriction : this.wantedInertia;
    if (!wanted && coeff > 0) {
      if (kind === "friction") this.wantedFriction = true;
      else this.wantedInertia = true;
      this.driver.setWantedConditions({ friction: this.wantedFriction, inertia: this.wantedInertia });
    }
    this.driver.setCondition(kind, this.hidden() ? 0 : coeff);
  }

  /** The force's own idle stop: a page that keeps sending rev lights or a damper does not keep an old force on */
  private armWatchdog(ms: number): void {
    this.watchdog = this.deps.setTimer(() => {
      this.watchdog = null;
      if (this.requested === 0) return;
      const idle = this.deps.now() - this.lastForceMs;
      if (idle < IDLE_ZERO_MS) return this.armWatchdog(IDLE_ZERO_MS - idle);
      this.requested = 0;
      this.driver.zeroForce();
    }, ms);
  }

  private clearWatchdog(): void {
    if (this.watchdog === null) return;
    this.deps.clearTimer(this.watchdog);
    this.watchdog = null;
  }

  private readonly onDriverStatus = (): void => {
    const status = this.driver.status;
    // Nothing asked for earlier is ever sent to a wheel set up later
    if (status.state !== "ready") {
      this.requested = 0;
      this.clearWatchdog();
    }
    for (const listener of this.listeners) {
      // An app's listener that throws must not break a setup or a teardown half way
      try {
        listener(status);
      } catch (e) {
        queueMicrotask(() => {
          throw e;
        });
      }
    }
  };

  private readonly onVisibility = (): void => {
    if (this.hidden()) this.stop();
  };

  private readonly onPageHide = (): void => {
    this.requested = 0;
    this.driver.emergencyStop();
  };

  /** Back from the back/forward cache: the wheel was stopped on the way out */
  private readonly onPageShow = (e: { persisted?: boolean }): void => {
    if (e.persisted && !this.closing) void this.driver.resume();
  };
}

/** A connection that did not work out, with the status that says why */
export class WheelError extends Error {
  readonly code: WheelStatusCode;
  readonly device: string | null;
  /** The USB vendor id of the wheel that was tried; null when none was */
  readonly vendorId: number | null;
  /** The text of diagnose() at the time, for a bug report */
  readonly diagnostics: string;
  constructor(status: WheelStatus, diagnostics: string, vendorId: number | null = null) {
    super(status.message ?? status.code);
    this.name = "WheelError";
    this.code = status.code;
    this.device = status.device;
    this.diagnostics = diagnostics;
    this.vendorId = vendorId;
  }
}

/** WebHID is there and the page is a secure context */
export function isWebHidSupported(): boolean {
  return WheelDriver.isSupported();
}

/** A wheel not yet connected: call connect() from a click, or reconnect() on page load */
export function createWheel(options: WheelOptions = {}): Wheel {
  return new Wheel(options);
}

async function failed(wheel: Wheel): Promise<WheelError> {
  const status = wheel.status;
  const error = new WheelError(status, await wheel.diagnose(), wheel.vendorId);
  await wheel.close();
  return error;
}

/**
 * Asks for a wheel (from a click) and resolves to it, ready. Rejects with a {@link WheelError} otherwise, "none-selected"
 * when the picker was closed
 */
export async function connectWheel(options: WheelOptions = {}): Promise<Wheel> {
  const wheel = createWheel(options);
  if (await wheel.connect()) return wheel;
  throw await failed(wheel);
}

/**
 * The wheel the user allowed earlier, ready, without a picker; null when there is none (or no WebHID). Rejects with a
 * {@link WheelError} when a wheel is there and cannot be set up
 */
export async function reconnectWheel(options: WheelOptions = {}): Promise<Wheel | null> {
  const wheel = createWheel(options);
  if (await wheel.reconnect()) return wheel;
  const { state } = wheel.status;
  if (state === "error" || (state === "unsupported" && wheel.status.code !== "unsupported-browser")) throw await failed(wheel);
  await wheel.close();
  return null;
}

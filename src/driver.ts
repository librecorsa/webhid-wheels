// SPDX-License-Identifier: LicenseRef-MIT-Credit
/**
 * The connection to one wheel: asking for it, setting it up, streaming to it, and letting go. `setForce` here takes the
 * raw PID magnitude along +X (+ pushes the rim left); the `Wheel` class of the main entry flips it
 */
import {
  defaultFfbDeps,
  errorMessage,
  type FfbDeps,
  type HidApiLike,
  type HidDeviceLike,
  type HidInputReportEventLike,
  type SetupResult,
  type UsbIds,
  type WheelState,
  type WheelStatus,
  type WheelStatusCode,
} from "./types.js";
import type { ConditionKind, OptionalConditionKind, PidReportLayout } from "./pid-descriptor.js";
import { pidProfileName } from "./pid-profiles.js";
import { describePidState, PID_STATE_CHANGES, pidStateLayout, setupPidDevice } from "./pid-session.js";
import { setupLogitechClassicDevice, type LogitechClassicSetupOptions } from "./logitech-classic.js";
import { setupLogitechHidppDevice } from "./logitech-hidpp.js";
import { setupThrustmasterDevice } from "./thrustmaster.js";
import { emergencyStopSession, pickFfbDevice, REQUEST_FILTERS, teardownSession, type FfbPick, type FfbSession } from "./sessions.js";
import { describeHidDevice, describeSession, HID_STREAM_TRACE_SIZE, HID_TRACE_SIZE, hex, HidTrace, tracedDevice } from "./diagnostics.js";
import { deviceName, refusalFor } from "./messages.js";
import { VERSION } from "./version.js";

/** A failure that will not clear up by itself: connect again from a click */
export function isFatalStatus(s: WheelStatus): boolean {
  return s.state === "error" || s.state === "unsupported";
}

const UNSUPPORTED_BROWSER = "WebHID needs Chrome or Edge on https or localhost";
/** Status message when no wheel has been allowed on this site yet (allowing one needs a click) */
export const PAIR_MESSAGE = "Connect from a click to allow your wheel";
/** Status message when the browser's device list was closed without a pick */
export const NONE_SELECTED_MESSAGE = "No wheel was selected";
/** Status message when the wheel was unplugged or switched off */
export const DISCONNECTED_MESSAGE = "Wheel disconnected";

/**
 * With no force, condition or rev light call for this long (stalled loop, a page that stopped driving) the driver zeroes
 * the force and the condition effects itself
 */
export const IDLE_ZERO_MS = 250;
/** Wait after an allowed wheel's connect event before re-opening it (ms): a multi-interface base arrives one at a time */
export const HOTPLUG_DELAY_MS = 1500;
/** Setup attempts when an allowed wheel is re-opened (page load, power-cycle): one just switched on may refuse at first */
export const SETUP_ATTEMPTS = 5;
/** Wait between those attempts (ms) */
export const SETUP_RETRY_MS = 2000;
/** A wheel that drops off this soon after its setup (ms) counts as one that restarted because of it */
export const RESTART_WINDOW_MS = 60_000;
/**
 * Restarts like that in a row after which the driver stops re-opening the wheel by itself. Each re-open sets the wheel
 * up again, so a setup that makes the base restart (and run its calibration) would otherwise repeat for as long as
 * the page stays open
 */
export const RESTART_LIMIT = 2;

const hex4 = (n: number) => n.toString(16).padStart(4, "0");

const isPreferred = (d: HidDeviceLike, ids: UsbIds) => d.vendorId === ids.vendorId && d.productId === ids.productId;

function nativeHid(): HidApiLike | null {
  if (typeof navigator === "undefined" || !("hid" in navigator)) return null;
  if (typeof globalThis.isSecureContext === "boolean" && !globalThis.isSecureContext) return null;
  return (navigator as unknown as { hid: HidApiLike }).hid;
}

export class WheelDriver {
  /** WebHID exists and the page is a secure context */
  static isSupported(): boolean {
    return nativeHid() !== null;
  }

  status: WheelStatus;
  onStatus?: (s: WheelStatus) => void;

  private session: FfbSession | null = null;
  private device: HidDeviceLike | null = null;
  private busy: Promise<string | null> | null = null;
  private busyClosing = false;
  private listening: HidApiLike | null = null;
  private listeners = new Set<() => void>();
  private lastDriveMs = 0;
  private idleTimer: unknown = null;
  private rotationDeg: number | null = null;
  /** Friction / inertia asked for: set up with the wheel (see {@link setWantedConditions}) */
  private wantedConditions: OptionalConditionKind[] = [];
  /**
   * Condition effects the wheel set up last offers and can allocate (Create New Effect / Block Load). Kept while that
   * wheel is set up again, so controls for them can stay on screen through it
   */
  private offeredConditions: ConditionKind[] = [];
  /**
   * From reconnect() (or a connect() whose picker returned a wheel) until dispose(): a granted wheel that comes back
   * is re-opened. A cancelled picker arms nothing.
   */
  private wanted = false;
  /** dispose() calls so far: a picker that resolves after one does not arm `wanted` again */
  private disposals = 0;
  /** When the running wheel's setup finished (deps.now()) */
  private setupAt = 0;
  /** Drops in a row that came within {@link RESTART_WINDOW_MS} of the setup before them; Connect and dispose() clear it */
  private quickDrops = 0;
  /**
   * A session let go of outside any operation (a fatal write failure) while its teardown still runs: every later
   * release waits for that teardown first, so no setup reaches the device under it
   */
  private dropping: { session: FfbSession | null; done: Promise<void> } | null = null;
  private hotplugApi: HidApiLike | null = null;
  private hotplugTimer: unknown = null;
  /** Held off the wheel (see {@link setSuspended}) */
  private suspended = false;
  /** Whether the driver was armed (`wanted`) when it was suspended: re-armed when resumed */
  private wantedBeforeSuspend = false;
  /** Ends the wait between setup attempts early (dispose) */
  private wakeRetry: (() => void) | null = null;
  /** Setup / teardown traffic and status changes, for {@link diagnose} */
  private readonly trace: HidTrace;
  /** The device last set up (or tried), kept after a failure so diagnose() can describe it */
  private lastDevice: HidDeviceLike | null = null;
  /** The PID State input reports of the running PID wheel (effect playing, actuators enabled, …), for diagnose() */
  private pidState: {
    device: HidDeviceLike;
    layout: PidReportLayout;
    listener: (e: HidInputReportEventLike) => void;
    count: number;
    last: string | null;
    lastAt: number;
    /** The first states seen and each change, with times (at most PID_STATE_CHANGES) */
    changes: string[];
  } | null = null;

  private readonly hidOverride: HidApiLike | undefined;
  private readonly deps: FfbDeps;

  /**
   * The USB ids of the wheel that steers ({@link preferDevice}): of several granted force-feedback devices, the
   * one that steers is set up. Null: none bound, or its ids are not known
   */
  private preferIds: UsbIds | null = null;

  /** `hid` and `deps` replace navigator.hid and the timers (tests, a fake wheel) */
  constructor(hid?: HidApiLike, deps: FfbDeps = defaultFfbDeps) {
    this.hidOverride = hid;
    this.deps = deps;
    this.status = this.hidApi()
      ? { state: "idle", code: "idle", device: null, message: null }
      : { state: "unsupported", code: "unsupported-browser", device: null, message: UNSUPPORTED_BROWSER };
    this.trace = new HidTrace(deps.now);
  }

  /**
   * Tells the driver which wheel steers (its USB ids, see gamepadUsbIds), so that a connect or a re-open picks that
   * wheel's force-feedback interface over any other allowed device. Cheap to call every frame
   */
  preferDevice(ids: UsbIds | null): void {
    if (ids?.vendorId === this.preferIds?.vendorId && ids?.productId === this.preferIds?.productId) return;
    this.preferIds = ids ? { vendorId: ids.vendorId, productId: ids.productId } : null;
  }

  /**
   * Must be called straight from a user gesture (the click handler itself): requestDevice is called before anything
   * is awaited, since the prompt needs the click's user activation. Opens the picked wheel and sets the effect up.
   * Resolves to the device name, or null when nothing was picked or setup failed (see `status`). Cancelling the
   * picker, or a picker that fails (a second Connect while one is open), keeps a wheel that is already running. A
   * failed setup is reported at once, not retried. Only a chosen wheel arms the re-open on hotplug (see `wanted`).
   */
  connect(): Promise<string | null> {
    if (this.suspended) return Promise.resolve(null);
    const hid = this.hidApi();
    if (!hid) return Promise.resolve(this.fail("unsupported", "unsupported-browser", null, UNSUPPORTED_BROWSER));
    // A Connect click starts the restart count again
    this.quickDrops = 0;
    // A dispose() while the picker is open wins: the wheel picked afterwards is set up, then let go, never re-armed
    const disposals = this.disposals;
    let picking: Promise<{ devices: HidDeviceLike[] } | { error: string }>;
    try {
      picking = hid.requestDevice({ filters: REQUEST_FILTERS }).then(
        (devices) => ({ devices }),
        (e: unknown) => ({ error: errorMessage(e) })
      );
    } catch (e) {
      picking = Promise.resolve({ error: errorMessage(e) });
    }
    // Queued behind any reconnect in flight rather than swallowed by it: the picker is already open
    return this.guard(async () => {
      const picked = await picking;
      if ("error" in picked) {
        if (this.session && this.device) return deviceName(this.device);
        await this.release();
        return this.fail("error", "picker-failed", null, picked.error);
      }
      const first = picked.devices[0];
      if (!first) {
        if (this.session && this.device) return deviceName(this.device);
        this.setStatus("idle", "none-selected", null, NONE_SELECTED_MESSAGE);
        return null;
      }
      if (this.disposals === disposals) this.want(hid);
      const pick = pickFfbDevice(picked.devices, this.preferIds);
      await this.release();
      if (!pick) {
        const why = refusalFor(first);
        return this.fail("unsupported", why.code, deviceName(first), why.message);
      }
      return this.attach(hid, pick);
    }, true);
  }

  /**
   * Re-opens a wheel the user granted earlier, without a prompt (page load, the wheel switched back on); null when
   * there is none, with the status asking for a Connect click ({@link PAIR_MESSAGE}). Only a device
   * {@link pickFfbDevice} accepts is opened: any other granted device (a DualSense, an unlisted Logitech) leaves the driver
   * idle, not failed. Never shows the picker. A running wheel is kept. A setup that fails (not an unsupported wheel) is
   * tried {@link SETUP_ATTEMPTS} times, staying "connecting" in between, since a base that was just powered on may not
   * take it yet.
   */
  reconnect(): Promise<string | null> {
    if (this.suspended) return Promise.resolve(null);
    const api = this.hidApi();
    if (api) this.want(api);
    return this.guard(async () => {
      const hid = this.hidApi();
      if (!hid) return this.fail("unsupported", "unsupported-browser", null, UNSUPPORTED_BROWSER);
      if (!this.wanted || this.suspended) return null;
      if (this.session && this.device) return deviceName(this.device);
      let devices: HidDeviceLike[];
      try {
        devices = await hid.getDevices();
      } catch (e) {
        return this.fail("error", "devices-failed", null, errorMessage(e));
      }
      const pick = pickFfbDevice(devices, this.preferIds);
      if (!pick) {
        this.setStatus("idle", "pair", null, PAIR_MESSAGE);
        return null;
      }
      await this.release();
      return this.setUpWithRetries(hid, pick);
    });
  }

  /**
   * Sets a picked wheel up, staying "connecting" between up to {@link SETUP_ATTEMPTS} tries (a base just switched on may
   * refuse at first); an unsupported wheel is not retried. Inside an operation ({@link guard})
   */
  private async setUpWithRetries(hid: HidApiLike, pick: FfbPick): Promise<string | null> {
    const name = deviceName(pick.device);
    this.setStatus("connecting", "connecting", name, null);
    for (let attempt = 1; ; attempt++) {
      const result = await this.setUp(hid, pick);
      if (result.ok) return name;
      if (!this.wanted) {
        this.setStatus("idle", "idle", null, null);
        return null;
      }
      if (result.unsupported || attempt >= SETUP_ATTEMPTS) {
        return this.fail(result.unsupported ? "unsupported" : "error", result.code, name, result.message);
      }
      this.setStatus("connecting", "retrying", name, `${result.message}; trying again (${attempt + 1}/${SETUP_ATTEMPTS})`);
      await this.waitForRetry(SETUP_RETRY_MS);
      if (!this.wanted) {
        this.setStatus("idle", "idle", null, null);
        return null;
      }
    }
  }

  /**
   * PID magnitude −1..1 (+ pushes the rim left, − right; see the sign convention above). Cheap to call every frame:
   * writes are spaced by at least 2 ms, one in flight at a time, always carrying the latest value.
   */
  setForce(force: number): void {
    this.session?.writer.setForce(force);
    this.noteDrive();
  }

  /** Zero force now, without counting as a call that keeps the idle stop away */
  zeroForce(): void {
    this.session?.writer.setForce(0, true);
  }

  /** A new force now, without counting as a call that keeps the idle stop away (a cap lowered on a held force) */
  holdForce(force: number): void {
    this.session?.writer.setForce(force, true);
  }

  /** The running session's protocol, null when no wheel is ready */
  sessionKind(): FfbSession["kind"] | null {
    return this.session?.kind ?? null;
  }

  /** The USB ids of the wheel in use, null when none is ready */
  usbIds(): UsbIds | null {
    return this.session && this.device ? { vendorId: this.device.vendorId, productId: this.device.productId } : null;
  }

  /** Whether the connected wheel runs a hardware PID Damper condition effect */
  hasHardwareDamper(): boolean {
    return Boolean(this.session?.setDamper);
  }

  /** Hardware damper coefficient 0..1; ignored without one. Changes under 0.025 are not sent */
  setDamper(coeff: number): void {
    this.session?.setDamper?.(coeff);
    this.noteDrive();
  }

  /**
   * Whether the wheel set up last offers this condition effect and hands out effect blocks for it (whether or not it
   * runs yet); stays true while that wheel is set up again
   */
  offersCondition(kind: ConditionKind): boolean {
    return this.offeredConditions.includes(kind);
  }

  /** Whether this condition effect runs on the connected wheel */
  hasHardwareCondition(kind: ConditionKind): boolean {
    return this.session?.kind === "pid" && Boolean(this.session.setCondition[kind]);
  }

  /** Coefficient 0..1 of a running condition effect (see {@link CONDITION_SATURATION}); ignored without it */
  setCondition(kind: ConditionKind, coeff: number): void {
    if (this.session?.kind === "pid") this.session.setCondition[kind]?.(coeff);
    this.noteDrive();
  }

  /**
   * Which optional condition effects are wanted (a settings change, not a per-frame call). A wheel
   * sets one up only when asked, so the default setup stays as it was; one switched on while the wheel
   * runs, which the wheel offers and this session was not set up with, sets the wheel up again with it.
   */
  setWantedConditions(want: Partial<Record<OptionalConditionKind, boolean>>): void {
    const next = (["friction", "inertia"] as const).filter((k) => want[k] === true);
    this.wantedConditions = next;
    const s = this.session;
    if (s?.kind !== "pid") return;
    if (next.some((k) => this.offeredConditions.includes(k) && !s.requestedConditions.includes(k))) void this.resetup();
  }

  /** Whether the connected wheel has rev lights that can be set (Logitech G27, G29 or G923 for PlayStation) */
  hasRevLeds(): boolean {
    return this.session?.kind === "logitech-classic" && Boolean(this.session.setLeds);
  }

  /** Rev light mask, bit 0 = the first light … bit 4 = the fifth; ignored without them. Only a change is written */
  setRevLeds(mask: number): void {
    if (this.session?.kind === "logitech-classic") this.session.setLeds?.(mask);
    this.noteDrive();
  }

  /**
   * The rotation, lock to lock (deg). A classic Logitech wheel is set to it when it connects and when it changes
   * (40..900°; anything else leaves the wheel's own range), a HID++ wheel too (clamped to 180..900°), and a
   * Thrustmaster base, clamped to its range; a PID wheel ignores it.
   */
  setRotationDeg(deg: number): void {
    this.rotationDeg = Number.isFinite(deg) ? deg : null;
    const s = this.session;
    if (this.rotationDeg !== null && (s?.kind === "logitech-classic" || s?.kind === "logitech-hidpp" || s?.kind === "thrustmaster")) {
      s.setRange(this.rotationDeg);
    }
  }

  /** Zero force and the hardware condition effects, rev lights off, now */
  stop(): void {
    const s = this.session;
    s?.writer.setForce(0, true);
    if (s?.kind === "pid") for (const set of Object.values(s.setCondition)) set?.(0, true);
    if (s?.kind === "logitech-classic") s.setLeds?.(0, true);
  }

  /**
   * The page is going away (pagehide): the wheel's stop commands go out at once, without waiting for anything, since
   * no later promise may get to run ({@link emergencyStopSession}: zero force, damper 0 and Stop All on a PID wheel;
   * force off, range and centring spring back on a classic Logitech). The session is dropped (the device stays
   * referenced, so the next release closes it); {@link resume} sets the wheel up again if the page comes back from
   * the back/forward cache.
   */
  emergencyStop(): void {
    const session = this.session;
    // A session still being torn down after a fatal failure gets the stop commands too (its writer is dead already)
    const dropped = this.dropping?.session ?? null;
    if (!session && !dropped) return;
    this.session = null;
    this.clearIdle();
    this.trace.note("page hidden: emergency stop");
    this.trace.recording = true;
    try {
      if (session) emergencyStopSession(session);
      if (dropped && dropped !== session) emergencyStopSession(dropped);
    } finally {
      this.trace.recording = false;
    }
    // A fatal error stays on screen; a running wheel goes idle
    if (session) this.setStatus("idle", "idle", null, null);
  }

  /** The page came back from the back/forward cache: set the wheel up again if the driver is still wanted */
  resume(): Promise<string | null> {
    return this.wanted ? this.reconnect() : Promise.resolve(null);
  }

  /** The USB vendor id of the wheel in use, or of the last one tried (null before any): a Linux udev rule names it */
  lastVendorId(): number | null {
    return (this.device ?? this.lastDevice)?.vendorId ?? null;
  }

  /**
   * A plain-text report for a bug report about a wheel: browser, status and session, every allowed HID device
   * described in full ({@link describeHidDevice}), and the last setup / teardown reports sent ({@link HidTrace}).
   */
  async diagnose(): Promise<string> {
    const out: string[] = [`webhid-wheels ${VERSION} diagnostics`, `Time: ${new Date().toISOString()}`];
    if (typeof navigator !== "undefined" && typeof navigator.userAgent === "string") out.push(`Browser: ${navigator.userAgent}`);
    const hid = this.hidApi();
    out.push(`WebHID: ${hid ? "available" : `unavailable (${UNSUPPORTED_BROWSER})`}`);
    const s = this.status;
    out.push(`Status: ${s.state} (${s.code})${s.device ? ` | ${s.device}` : ""}${s.message ? ` | ${s.message}` : ""}`);
    const ses = this.session;
    out.push(ses ? `Session: ${describeSession(ses)}` : "Session: none");
    let devices: HidDeviceLike[] = [];
    if (hid) {
      try {
        devices = await hid.getDevices();
      } catch (e) {
        out.push(`getDevices() failed: ${errorMessage(e)}`);
      }
    }
    const current = this.device ?? this.lastDevice;
    if (current && !devices.includes(current)) devices = [current, ...devices];
    const picked = pickFfbDevice(devices, this.preferIds)?.device ?? null;
    const pref = this.preferIds;
    out.push(`Steering wheel: ${pref ? `${hex4(pref.vendorId)}:${hex4(pref.productId)} (its interfaces are picked first)` : "none bound by USB id"}`);
    out.push(`Granted devices: ${devices.length}${devices.length === 0 ? " (pair the wheel with Connect first)" : ""}`);
    for (const d of devices) {
      const tags = [d === current ? (ses ? "in use" : "last tried") : "", d === picked ? "the one reconnect picks" : ""].filter(Boolean);
      out.push("", `--- ${deviceName(d)}${tags.length > 0 ? ` (${tags.join(", ")})` : ""}`, describeHidDevice(d));
    }
    const lines = this.trace.entries();
    out.push("", `Setup and teardown traffic (last ${HID_TRACE_SIZE} lines):`);
    out.push(...(lines.length > 0 ? lines.map((l) => `  ${l}`) : ["  (none yet)"]));
    const t = this.trace;
    out.push(
      "",
      `Stream writes (force, condition effects, LEDs): ${t.streamCount} sent, ${t.streamFailures} failed` +
        (t.lastStreamError ? ` (last: ${t.lastStreamError})` : "") +
        `; the last ${HID_STREAM_TRACE_SIZE} changes (repeats are counted, not listed), first 8 bytes:`
    );
    const stream = t.streamEntries();
    out.push(...(stream.length > 0 ? stream.map((l) => `  ${l}`) : ["  (none yet)"]));
    const st = this.pidState;
    out.push("");
    if (!st) out.push("PID State input report: none watched (no PID session, or the descriptor has none)");
    else {
      out.push(
        `PID State input report ${st.layout.reportId}: ${st.count} received` +
          (st.last ? `; the last ${(this.deps.now() - st.lastAt).toFixed(0)} ms ago: ${st.last}` : "")
      );
      out.push(...st.changes.map((c) => `  ${c}`));
    }
    return out.join("\n");
  }

  /**
   * Stops all effects, disables actuators and closes the device (after any connect in flight). An error status is
   * kept, so the reason stays on screen once the driver is switched off because of it. A granted wheel coming back
   * afterwards is left alone.
   */
  async dispose(): Promise<void> {
    this.unwant();
    this.quickDrops = 0;
    await this.guard(async () => {
      await this.release();
      if (!isFatalStatus(this.status)) this.setStatus("idle", "idle", null, null);
      return null;
    }, true, true);
  }

  /**
   * Another program drives the wheel (a native app's own force feedback): keep off it. On: the open session is
   * released, hotplug disarmed, and connect() / reconnect() resolve to null without listing or opening any device. Off
   * again: a driver that was armed before reconnects to a wheel allowed earlier (no prompt). `keepRotation`: the other
   * program has set the wheel's rotation and puts it back itself, so a classic Logitech wheel's range is left alone (it
   * is reset to 900° otherwise)
   */
  setSuspended(suspended: boolean, keepRotation = false): void {
    if (suspended === this.suspended) return;
    this.suspended = suspended;
    if (suspended) {
      this.wantedBeforeSuspend = this.wanted || this.session !== null;
      this.trace.note("suspended: letting go of the wheel");
      this.unwant();
      void this.guard(
        async () => {
          if (keepRotation && this.session?.kind === "logitech-classic") this.session.rangeChanged = false;
          await this.release();
          if (this.status.state !== "unsupported") this.setStatus("idle", "suspended", null, null);
          return null;
        },
        true,
        true
      );
      return;
    }
    this.trace.note("resumed");
    const rearm = this.wantedBeforeSuspend;
    this.wantedBeforeSuspend = false;
    if (rearm) void this.reconnect();
  }

  isSuspended(): boolean {
    return this.suspended;
  }

  /** useSyncExternalStore pair (bound, so they can be passed as they are) */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getStatus = (): WheelStatus => this.status;

  private hidApi(): HidApiLike | null {
    return this.hidOverride ?? nativeHid();
  }

  /** One operation at a time; `queue` runs after the one in flight, otherwise the one in flight is the answer */
  private guard(fn: () => Promise<string | null>, queue = false, closing = false): Promise<string | null> {
    // A shutdown in flight never answers for a (re)connect: that queues behind it
    if (this.busy && !queue && !this.busyClosing) return this.busy;
    const prev = this.busy;
    const p = (prev ? prev.then(fn, fn) : fn()).finally(() => {
      if (this.busy === p) {
        this.busy = null;
        this.busyClosing = false;
      }
    });
    this.busy = p;
    this.busyClosing = closing;
    return p;
  }

  /**
   * The running wheel set up again (an optional condition effect was switched on), retried as {@link reconnect} retries
   * a wheel that refuses its setup at first
   */
  private resetup(): Promise<string | null> {
    return this.guard(async () => {
      const hid = this.hidApi();
      const device = this.device;
      if (!hid || !device || !this.session || this.suspended) return null;
      const pick = pickFfbDevice([device]);
      if (!pick) return null;
      this.trace.note("setting the wheel up again for a condition effect switched on");
      await this.release();
      return this.setUpWithRetries(hid, pick);
    }, true);
  }

  /** Sets the wheel up and makes it the force output; on failure the status is "error" / "unsupported" */
  private async attach(hid: HidApiLike, pick: FfbPick): Promise<string | null> {
    const r = await this.setUp(hid, pick);
    return r.ok ? r.name : this.fail(r.unsupported ? "unsupported" : "error", r.code, r.name, r.message);
  }

  /**
   * {@link attach} without reporting a failure (the reconnect retries decide when it is one). The setup runs on the
   * device seen through the trace, so the session's own writes (teardown, emergency stop) are traced too while it
   * records.
   */
  private async setUp(
    hid: HidApiLike,
    pick: FfbPick
  ): Promise<{ ok: true; name: string } | { ok: false; name: string; unsupported: boolean; code: WheelStatusCode; message: string }> {
    const { device } = pick;
    const name = deviceName(device);
    if (this.status.state !== "connecting" || this.status.device !== name) this.setStatus("connecting", "connecting", name, null);
    this.lastDevice = device;
    const how =
      pick.kind === "pid"
        ? `the HID PID driver (${pidProfileName(device)} profile)`
        : pick.kind === "logitech-hidpp"
          ? `the Logitech HID++ driver (${pick.model.name})`
          : pick.kind === "logitech-classic"
            ? `the Logitech classic driver (${pick.model.name})`
            : `the Thrustmaster driver (${pick.model.name})`;
    this.trace.note(`setup ${name} [${hex(device.vendorId, 4)}:${hex(device.productId, 4)}] with ${how}`);
    const options: LogitechClassicSetupOptions = {
      deps: this.deps,
      rotationDeg: this.rotationDeg,
      onFail: (message, fatal) => {
        if (fatal && this.device === device) {
          // The session goes at once (reconnect, hotplug and the hardware damper all see none), the error stays
          this.drop();
          this.setStatus("error", "write-failed", name, `Force feedback stopped: ${message}`);
        }
      },
    };
    const traced = tracedDevice(device, this.trace);
    this.trace.recording = true;
    let result: SetupResult<FfbSession>;
    try {
      result =
        pick.kind === "pid"
          ? await setupPidDevice(traced, { ...options, layout: pick.layout, conditions: this.wantedConditions })
          : pick.kind === "logitech-hidpp"
            ? await setupLogitechHidppDevice(traced, pick.model, options)
            : pick.kind === "logitech-classic"
              ? await setupLogitechClassicDevice(traced, pick.model, options)
              : await setupThrustmasterDevice(traced, pick.model, options);
    } finally {
      this.trace.recording = false;
    }
    if (!result.ok) {
      this.trace.note(`setup failed${result.unsupported ? " (unsupported)" : ""}: ${result.message}`);
      try {
        if (device.opened) await device.close();
      } catch {
        // already gone
      }
      return { ok: false, name, unsupported: result.unsupported, code: result.code, message: result.message };
    }
    this.trace.note(`setup ok: ${describeSession(result.session)}`);
    this.session = result.session;
    this.setupAt = this.deps.now();
    if (result.session.kind === "pid") this.watchPidState(device);
    else this.unwatchPidState();
    const l = result.session.kind === "pid" ? result.session.layout : null;
    this.offeredConditions = l && l.setCondition && l.createNewEffect && l.blockLoad ? l.conditions : [];
    this.device = device;
    if (this.listening !== hid) {
      hid.addEventListener("disconnect", this.onDisconnect);
      this.listening = hid;
    }
    this.setStatus("ready", "ready", name, null);
    // Friction or inertia switched on while this setup ran (setWantedConditions saw no session) goes on now
    const s = result.session;
    if (s.kind === "pid" && this.wantedConditions.some((k) => this.offeredConditions.includes(k) && !s.requestedConditions.includes(k))) {
      void this.resetup();
    }
    return { ok: true, name };
  }

  /** Listens to the wheel's PID State input report, where it has one (kept for diagnose(), changes nothing) */
  private watchPidState(device: HidDeviceLike): void {
    this.unwatchPidState();
    const layout = pidStateLayout(device.collections);
    if (!layout || !device.addEventListener) return;
    const state = {
      device,
      layout,
      count: 0,
      last: null as string | null,
      lastAt: 0,
      changes: [] as string[],
      listener: (e: HidInputReportEventLike) => {
        if (e.reportId !== layout.reportId) return;
        const text = describePidState(layout, new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength));
        state.count++;
        state.lastAt = this.deps.now();
        if (text !== state.last && state.changes.length < PID_STATE_CHANGES) {
          state.changes.push(`${(state.lastAt % 1e7).toFixed(0).padStart(7)} ms  ${text}`);
        }
        state.last = text;
      },
    };
    device.addEventListener("inputreport", state.listener);
    this.pidState = state;
  }

  private unwatchPidState(): void {
    const st = this.pidState;
    if (!st) return;
    st.device.removeEventListener?.("inputreport", st.listener);
    // diagnose() then says none is watched instead of reporting the last wheel's
    this.pidState = null;
  }

  /** From reconnect() (or a wheel picked in connect()) until dispose(): listen for a granted wheel coming back */
  private want(hid: HidApiLike): void {
    this.wanted = true;
    if (this.hotplugApi === hid) return;
    this.hotplugApi?.removeEventListener("connect", this.onConnect);
    hid.addEventListener("connect", this.onConnect);
    this.hotplugApi = hid;
  }

  private unwant(): void {
    this.wanted = false;
    this.disposals++;
    this.hotplugApi?.removeEventListener("connect", this.onConnect);
    this.hotplugApi = null;
    if (this.hotplugTimer !== null) {
      this.deps.clearTimer(this.hotplugTimer);
      this.hotplugTimer = null;
    }
    this.wakeRetry?.();
  }

  /**
   * A granted device appeared (the wheel switched back on): re-open it once it has settled. Only a device
   * {@link pickFfbDevice} accepts (a HID PID interface, a listed classic or HID++ Logitech wheel) schedules the re-open.
   */
  private onConnect = (e: { device: HidDeviceLike }) => {
    if (!this.wanted || this.session || this.suspended || !pickFfbDevice([e.device])) return;
    this.trace.note(`connect event: ${deviceName(e.device)}; re-opening in ${HOTPLUG_DELAY_MS} ms`);
    if (this.hotplugTimer !== null) this.deps.clearTimer(this.hotplugTimer);
    this.hotplugTimer = this.deps.setTimer(() => {
      this.hotplugTimer = null;
      if (this.wanted && !this.session && !this.suspended) void this.reconnect();
    }, HOTPLUG_DELAY_MS);
  };

  private waitForRetry(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        if (this.wakeRetry === done) this.wakeRetry = null;
        this.deps.clearTimer(timer);
        resolve();
      };
      const timer = this.deps.setTimer(done, ms);
      this.wakeRetry = done;
    });
  }

  private onDisconnect = (e: { device: HidDeviceLike }) => {
    const d = this.device;
    if (!d) return;
    const same = e.device === d || (e.device.vendorId === d.vendorId && e.device.productId === d.productId);
    if (!same) return;
    const sinceSetup = this.deps.now() - this.setupAt;
    this.trace.note(`disconnect event: ${deviceName(e.device)}, ${(sinceSetup / 1000).toFixed(1)} s after its setup`);
    this.session?.writer.kill();
    this.session = null;
    this.device = null;
    this.clearIdle();
    this.quickDrops = sinceSetup < RESTART_WINDOW_MS ? this.quickDrops + 1 : 0;
    if (this.quickDrops >= RESTART_LIMIT) {
      // Re-opening would set it up again and restart it again: the wheel is left alone until the next connect()
      this.unwant();
      this.setStatus(
        "error",
        "restart-loop",
        deviceName(d),
        `The wheel restarted ${this.quickDrops} times in a row within a minute of its force-feedback setup, so it is ` +
          "left alone; connect again to try once more"
      );
      return;
    }
    this.setStatus("idle", "disconnected", null, DISCONNECTED_MESSAGE);
  };

  /** Arms the idle backstop ({@link IDLE_ZERO_MS}): one timer, re-armed from its own callback while calls keep coming */
  private noteDrive(): void {
    if (!this.session) return;
    this.lastDriveMs = this.deps.now();
    if (this.idleTimer === null) this.armIdle(IDLE_ZERO_MS);
  }

  private armIdle(ms: number): void {
    this.idleTimer = this.deps.setTimer(() => {
      this.idleTimer = null;
      if (!this.session) return;
      const idle = this.deps.now() - this.lastDriveMs;
      if (idle < IDLE_ZERO_MS) this.armIdle(IDLE_ZERO_MS - idle);
      else this.stop();
    }, ms);
  }

  private clearIdle(): void {
    if (this.idleTimer === null) return;
    this.deps.clearTimer(this.idleTimer);
    this.idleTimer = null;
  }

  /** Shuts the current session down (best effort) and forgets it, once a dropped session's teardown has finished */
  private async release(): Promise<void> {
    const { session, device } = this.detach();
    const dropping = this.dropping;
    if (dropping) await dropping.done;
    await this.shutDown(session, device);
  }

  /**
   * A fatal write failure: the session is forgotten at once, outside any operation, and torn down in the background
   * as dispose() would (zero force, stop and free the effects, Stop All, disable actuators, close), best effort
   */
  private drop(): void {
    const { session, device } = this.detach();
    if (!session && !device) return;
    const before = this.dropping?.done;
    const done: Promise<void> = (async () => {
      await before;
      await this.shutDown(session, device);
    })()
      .catch(() => {})
      .finally(() => {
        if (this.dropping?.done === done) this.dropping = null;
      });
    this.dropping = { session, done };
  }

  /** Forgets the current session and device at once (every later call sees none) and returns them */
  private detach(): { session: FfbSession | null; device: HidDeviceLike | null } {
    const held = { session: this.session, device: this.device };
    this.unwatchPidState();
    this.session = null;
    this.device = null;
    this.clearIdle();
    if (this.listening) {
      this.listening.removeEventListener("disconnect", this.onDisconnect);
      this.listening = null;
    }
    return held;
  }

  /** Best-effort shutdown of a detached session, then its device closed */
  private async shutDown(session: FfbSession | null, device: HidDeviceLike | null): Promise<void> {
    if (session) {
      this.trace.note("teardown");
      this.trace.recording = true;
      try {
        await teardownSession(session);
      } finally {
        this.trace.recording = false;
      }
    }
    if (device) {
      try {
        if (device.opened) await device.close();
      } catch {
        // already gone
      }
    }
  }

  private fail(state: WheelState, code: WheelStatusCode, device: string | null, message: string): null {
    this.setStatus(state, code, device, message);
    return null;
  }

  private setStatus(state: WheelState, code: WheelStatusCode, device: string | null, message: string | null): void {
    const s = this.status;
    if (s.state === state && s.code === code && s.device === device && s.message === message) return;
    this.status = { state, code, device, message };
    this.trace.note(`status ${state}${device ? ` | ${device}` : ""}${message ? ` | ${message}` : ""}`);
    this.onStatus?.(this.status);
    for (const l of this.listeners) l();
  }
}

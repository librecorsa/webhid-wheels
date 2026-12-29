// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** The one path every streamed value takes to a wheel: one write in flight, spaced, latest value only */
import { errorMessage, type FfbDeps, type HidDeviceLike } from "./types.js";
import { forceToRaw, type PidFieldLayout } from "./pid-descriptor.js";

export const MIN_WRITE_INTERVAL_MS = 2;
/** Consecutive failed writes after which the driver gives up and reports an error */
const MAX_WRITE_FAILURES = 3;
/** Maximum time a single in-flight sendReport may stay pending before counting as a write failure (ms) */
export const WRITE_TIMEOUT_MS = 1000;
/** An unchanged force is written again after this long (ms): covers a write the wheel dropped without an error */
export const FORCE_KEEPALIVE_MS = 200;
/** One latest-value stream of a {@link ForceWriter} */
export interface WriterChannel {
  /** Value → raw field value; equal raws are never sent twice in a row */
  toRaw: (value: number) => number;
  /** Raw changes smaller than this are skipped, except a change to `zeroRaw` */
  threshold: number;
  zeroRaw?: number;
  send: (raw: number) => Promise<void>;
  /** What the wheel already holds when the stream starts (null: the first value always goes out) */
  initialRaw?: number | null;
  /**
   * After this long (ms) without a write on this stream, a value goes out again even if it is unchanged or inside the
   * threshold; absent: an unchanged value is never resent
   */
  keepaliveMs?: number;
}

interface ChannelState extends WriterChannel {
  lastRaw: number | null;
  /** When this stream last went out (deps.now ms) */
  lastSentMs: number;
  pending: number | null;
  urgent: boolean;
}

/**
 * Streams values to the wheel: at most one sendReport in flight for the device, at least 2 ms between writes, only the
 * latest value of each stream is kept (intermediate ones are dropped) and changes below a stream's threshold are
 * skipped (for the force: 1/1000 of the field's range). The force is the first stream; {@link addChannel} adds others
 * (the hardware damper, the Logitech range) that share the write slot, the spacing and the failure count, taking turns
 * when several are waiting. The force alone has a keepalive: once {@link FORCE_KEEPALIVE_MS} has passed since it last
 * went out, the next value is written even if unchanged, covering a write the wheel dropped without an error.
 */
export class ForceWriter {
  private readonly channels: ChannelState[] = [];
  /** Index of the stream written last; the force (0) is first when nothing was written yet */
  private lastChannel = -1;
  private current: Promise<void> | null = null;
  private lastSendMs = -Infinity;
  private timer: unknown = null;
  private writeTimer: unknown = null;
  private failures = 0;
  private dead = false;
  private readonly force: ChannelState;

  constructor(
    field: PidFieldLayout,
    send: (raw: number) => Promise<void>,
    private readonly deps: FfbDeps,
    private readonly onFail?: (message: string, fatal: boolean) => void
  ) {
    this.force = this.add({
      toRaw: (f) => forceToRaw(field, f),
      threshold: (field.max - field.min) / 1000,
      zeroRaw: forceToRaw(field, 0),
      send,
      keepaliveMs: FORCE_KEEPALIVE_MS,
    });
  }

  /** `urgent` skips the 2 ms spacing (used to zero the wheel at once) */
  setForce(force: number, urgent = false): void {
    this.set(this.force, force, urgent);
  }

  /** Another stream on the same device; returns its setter (`urgent` as in {@link setForce}) */
  addChannel(channel: WriterChannel): (value: number, urgent?: boolean) => void {
    const state = this.add(channel);
    return (value, urgent = false) => this.set(state, value, urgent);
  }

  /** Stops writing and waits for the write in flight; nothing is sent afterwards */
  async close(): Promise<void> {
    this.kill();
    await this.current;
  }

  /** Stops writing without waiting (device vanished) */
  kill(): void {
    this.dead = true;
    for (const c of this.channels) c.pending = null;
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer);
      this.timer = null;
    }
    if (this.writeTimer !== null) {
      this.deps.clearTimer(this.writeTimer);
      this.writeTimer = null;
    }
  }

  private add(channel: WriterChannel): ChannelState {
    const state: ChannelState = { ...channel, lastRaw: channel.initialRaw ?? null, lastSentMs: -Infinity, pending: null, urgent: false };
    this.channels.push(state);
    return state;
  }

  private set(c: ChannelState, value: number, urgent: boolean): void {
    if (this.dead) return;
    const raw = c.toRaw(value);
    // Nothing written on this stream for a while: the value goes out again, whatever the threshold says
    const stale = c.keepaliveMs !== undefined && c.lastRaw !== null && this.deps.now() - c.lastSentMs >= c.keepaliveMs;
    if (!stale && (raw === c.lastRaw || (c.lastRaw !== null && raw !== c.zeroRaw && Math.abs(raw - c.lastRaw) < c.threshold))) {
      // The wheel already holds (nearly) this value; drop any older queued one, and its urgency with it
      c.pending = null;
      c.urgent = false;
      return;
    }
    // Urgency belongs to the queued value: a newer ordinary value that replaces an urgent one keeps the spacing
    c.pending = raw;
    c.urgent = urgent;
    if (urgent) {
      if (this.timer !== null) {
        this.deps.clearTimer(this.timer);
        this.timer = null;
      }
    }
    this.pump();
  }

  /** An urgent value first, else the next waiting stream after the one sent last, so a 500 Hz force cannot starve the rest */
  private next(): ChannelState | undefined {
    const urgent = this.channels.find((x) => x.pending !== null && x.urgent);
    if (urgent) return urgent;
    const n = this.channels.length;
    for (let k = 1; k <= n; k++) {
      const c = this.channels[(this.lastChannel + k) % n] as ChannelState;
      if (c.pending !== null) return c;
    }
    return undefined;
  }

  private pump(): void {
    if (this.dead || this.current !== null) return;
    const c = this.next();
    if (!c || c.pending === null) return;
    const wait = c.urgent ? 0 : this.lastSendMs + MIN_WRITE_INTERVAL_MS - this.deps.now();
    if (wait > 0) {
      if (this.timer === null) {
        this.timer = this.deps.setTimer(() => {
          this.timer = null;
          this.pump();
        }, wait);
      }
      return;
    }
    const raw = c.pending;
    c.pending = null;
    c.urgent = false;
    c.lastRaw = raw;
    this.lastChannel = this.channels.indexOf(c);
    this.lastSendMs = this.deps.now();
    c.lastSentMs = this.lastSendMs;
    const write = new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: unknown = null;
      const clearWriteTimer = () => {
        if (timer !== null) {
          this.deps.clearTimer(timer);
          if (this.writeTimer === timer) this.writeTimer = null;
          timer = null;
        }
      };
      timer = this.deps.setTimer(() => {
        if (this.writeTimer === timer) this.writeTimer = null;
        timer = null;
        if (settled) return;
        settled = true;
        if (this.dead) {
          // Settle cleanly on kill()/stop() so a hung sendReport never blocks shutdown forever
          resolve();
          return;
        }
        reject(new Error(`HID output report timed out after ${WRITE_TIMEOUT_MS} ms`));
      }, WRITE_TIMEOUT_MS);
      this.writeTimer = timer;
      c.send(raw).then(
        () => {
          clearWriteTimer();
          if (!settled) {
            settled = true;
            resolve();
          }
        },
        (e: unknown) => {
          clearWriteTimer();
          if (!settled) {
            settled = true;
            reject(e);
          }
        }
      );
    });
    this.current = write
      .then(
        () => {
          this.failures = 0;
        },
        (e: unknown) => {
          if (this.dead) return;
          this.failures++;
          c.lastRaw = null; // resend the next value whatever it is
          const fatal = this.failures >= MAX_WRITE_FAILURES;
          if (fatal) this.dead = true;
          this.onFail?.(errorMessage(e), fatal);
        }
      )
      .then(() => {
        this.current = null;
        this.lastSendMs = this.deps.now();
        this.pump();
      });
  }
}
export interface SessionBase {
  device: HidDeviceLike;
  /** Every write to the wheel goes through it: the force, and any other stream the session adds */
  writer: ForceWriter;
  /** Hardware damper coefficient 0..1, a stream of `writer`; absent without a hardware damper */
  setDamper?: (coeff: number, urgent?: boolean) => void;
}

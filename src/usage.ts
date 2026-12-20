/**
 * Token accounting and limit watchdog.
 *
 * The token ceiling is cumulative `tokens.input + tokens.output` (cache reads
 * and writes are reported separately and do not replace the ceiling).
 */
import type { EconomicHandoffOptions } from "./options.ts"

export interface TokenUsage {
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}

export interface UsageSnapshot extends TokenUsage {
  input: number
  output: number
}

/** Cumulative input + output tokens, clamped to non-negative finite numbers. */
export function totalUsage(tokens: TokenUsage | undefined | null): number {
  const input = Number.isFinite(tokens?.input) ? Math.max(0, tokens!.input!) : 0
  const output = Number.isFinite(tokens?.output) ? Math.max(0, tokens!.output!) : 0
  return input + output
}

export function snapshotUsage(tokens: TokenUsage | undefined | null): UsageSnapshot {
  return {
    input: Number.isFinite(tokens?.input) ? Math.max(0, tokens!.input!) : 0,
    output: Number.isFinite(tokens?.output) ? Math.max(0, tokens!.output!) : 0,
    reasoning: Number.isFinite(tokens?.reasoning) ? Math.max(0, tokens!.reasoning!) : 0,
    cache: tokens?.cache,
  }
}

export type LimitZone = "below" | "watchdog" | "pipeline"

export interface Thresholds {
  /** Absolute usage at which the watchdog arms. */
  warnAt: number
  /** Absolute usage at which the pipeline fires. */
  compactAt: number
}

/**
 * Thresholds for the current cycle. After a successful cycle the next cycle is
 * measured relative to the usage at completion, so cumulative usage crossing
 * the limits again later arms/fires a new cycle instead of re-firing forever.
 */
export function cycleThresholds(options: EconomicHandoffOptions, cycleFloor = 0): Thresholds {
  return { warnAt: cycleFloor + options.limit1, compactAt: cycleFloor + options.limit2 }
}

export function classifyUsage(usage: number, thresholds: Thresholds): LimitZone {
  if (usage >= thresholds.compactAt) return "pipeline"
  if (usage >= thresholds.warnAt) return "watchdog"
  return "below"
}

export type WatchdogEvent =
  | { type: "arm"; usage: number; warnAt: number; compactAt: number }
  | { type: "fire"; usage: number }
  | { type: "cancel"; usage: number; reason: "below-limit1" | "session-removed" | "disposed" | "pipeline-started" }
  | { type: "noop"; usage: number }

export interface WatchdogState {
  zone: LimitZone
  armed: boolean
}

/**
 * Pure watchdog reducer. `armed` means a timer/watch is expecting usage to grow
 * toward limit2; `fire` is emitted when usage reaches limit2 while armed (or on
 * the transition into the pipeline zone).
 */
export function reduceWatchdog(
  state: WatchdogState,
  usage: number,
  thresholds: Thresholds,
): { state: WatchdogState; event: WatchdogEvent } {
  const zone = classifyUsage(usage, thresholds)

  if (zone === "pipeline") {
    if (state.armed || state.zone !== "pipeline") {
      return { state: { zone, armed: false }, event: { type: "fire", usage } }
    }
    return { state: { zone, armed: false }, event: { type: "noop", usage } }
  }

  if (zone === "watchdog") {
    if (!state.armed) {
      return {
        state: { zone, armed: true },
        event: { type: "arm", usage, warnAt: thresholds.warnAt, compactAt: thresholds.compactAt },
      }
    }
    return { state: { zone, armed: true }, event: { type: "noop", usage } }
  }

  if (state.armed) {
    return { state: { zone, armed: false }, event: { type: "cancel", usage, reason: "below-limit1" } }
  }
  if (state.zone !== zone) {
    return { state: { zone, armed: false }, event: { type: "noop", usage } }
  }
  return { state: { zone, armed: false }, event: { type: "noop", usage } }
}

export interface WatchdogTimerApi {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface WatchdogCallbacks {
  onArm?(info: { usage: number; warnAt: number; compactAt: number; nextCheckAt: number }): void
  /** Periodic re-check while armed; the host should re-read usage and call update(). */
  onTick?(): void
  onFire(info: { usage: number }): void
  onCancel?(info: { reason: string }): void
}

/** Default watchdog poll interval while armed; the session usage event also triggers checks. */
export const WATCHDOG_INTERVAL_MS = 30_000

/**
 * Side-effecting watchdog around `reduceWatchdog`. While armed it re-checks on
 * a bounded timer (never a busy loop) and cancels on remove/dispose.
 */
export class LimitWatchdog {
  private state: WatchdogState = { zone: "below", armed: false }
  private timer: unknown = undefined
  private disposed = false

  constructor(
    private readonly thresholds: () => Thresholds,
    private readonly callbacks: WatchdogCallbacks,
    private readonly timerApi: WatchdogTimerApi = {
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    private readonly intervalMs = WATCHDOG_INTERVAL_MS,
  ) {}

  get isArmed(): boolean {
    return this.state.armed
  }

  update(usage: number): void {
    if (this.disposed) return
    const { state, event } = reduceWatchdog(this.state, usage, this.thresholds())
    this.state = state
    switch (event.type) {
      case "arm":
        this.schedule()
        this.callbacks.onArm?.({ usage: event.usage, warnAt: event.warnAt, compactAt: event.compactAt, nextCheckAt: this.intervalMs })
        break
      case "fire":
        this.clearTimer()
        this.callbacks.onFire({ usage: event.usage })
        break
      case "cancel":
        this.clearTimer()
        this.callbacks.onCancel?.({ reason: event.reason })
        break
      default:
        break
    }
  }

  /** Cancel with an explicit reason (session removed or plugin disposed). */
  cancel(reason: "session-removed" | "disposed" | "pipeline-started"): void {
    if (this.state.armed) {
      this.state = { zone: this.state.zone, armed: false }
      this.clearTimer()
      this.callbacks.onCancel?.({ reason })
    }
    if (reason === "disposed") {
      this.disposed = true
      this.clearTimer()
    }
  }

  private schedule(): void {
    this.clearTimer()
    this.timer = this.timerApi.setTimeout(() => {
      this.timer = undefined
      if (this.disposed || !this.state.armed) return
      // The host re-reads session usage and calls update() again. If the
      // watchdog is still armed afterwards, keep a bounded recurring check.
      this.callbacks.onTick?.()
      if (!this.disposed && this.state.armed && this.timer === undefined) this.schedule()
    }, this.intervalMs)
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      this.timerApi.clearTimeout(this.timer)
      this.timer = undefined
    }
  }
}

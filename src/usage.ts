/**
 * Context-window accounting and limit watchdog.
 *
 * The metric is the context current usage that OpenChamber displays as
 * "Contexto": the total tokens of the last completed assistant response
 * (`input + output + reasoning + cache.read + cache.write`, the same value as
 * `TokenUsage.total`). It grows as the conversation fills and drops when the
 * session is compacted, whether by this pipeline or manually.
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

/**
 * Context-window tokens of one response: input + output + reasoning + cache
 * read + cache write, clamped to non-negative finite numbers. Matches the
 * value OpenChamber shows as "Contexto" for the latest assistant message.
 */
export function contextUsage(tokens: TokenUsage | undefined | null): number {
  const input = Number.isFinite(tokens?.input) ? Math.max(0, tokens!.input!) : 0
  const output = Number.isFinite(tokens?.output) ? Math.max(0, tokens!.output!) : 0
  const reasoning = Number.isFinite(tokens?.reasoning) ? Math.max(0, tokens!.reasoning!) : 0
  const cacheRead = Number.isFinite(tokens?.cache?.read) ? Math.max(0, tokens!.cache!.read!) : 0
  const cacheWrite = Number.isFinite(tokens?.cache?.write) ? Math.max(0, tokens!.cache!.write!) : 0
  return input + output + reasoning + cacheRead + cacheWrite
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
  /** Context usage at which the watchdog arms. */
  warnAt: number
  /** Context usage at which the pipeline fires. */
  compactAt: number
}

/**
 * Absolute context thresholds. Compaction lowers the context naturally, so the
 * same limit1/limit2 apply after every cycle without a cumulative floor; the
 * watchdog state machine only re-fires after usage has left the pipeline zone.
 */
export function cycleThresholds(options: EconomicHandoffOptions): Thresholds {
  return { warnAt: options.limit1, compactAt: options.limit2 }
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
  /** Periodic re-check while armed; the host should re-read context and call update(). */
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

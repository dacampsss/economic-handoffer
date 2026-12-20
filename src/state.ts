/**
 * Per-session handoff pipeline state machine.
 *
 * Pure controller: owns phases, limits, retries and cancellation, and drives
 * every side effect through `HandoffRuntimeAdapter` so it can be unit-tested
 * deterministically with fake timers and fake OpenCode APIs.
 *
 * Phases:
 *   idle -> (limit1 crossed) watchdog armed
 *        -> (limit2 crossed) writing -> compacting -> reading -> idle
 *   Any step failure -> backoff -> retry same step (bounded attempts)
 *   Interruption / session removal / exhausted retries -> safe idle/aborted
 *
 * The plugin side (src/index.ts) translates OpenCode events/hooks into these
 * handler calls and performs the actual prompt/compact calls.
 */
import type { EconomicHandoffOptions } from "./options.ts"
import {
  buildHandoffReadInstruction,
  buildHandoffWriteInstruction,
  buildPromptMetadata,
  handoffDirectory,
  nextNewHandoffPath,
  resolveHandoffPath,
  type HandoffPromptMetadata,
} from "./handoff.ts"
import { cycleThresholds, LimitWatchdog, WATCHDOG_INTERVAL_MS } from "./usage.ts"

export type PipelinePhase = "idle" | "writing" | "compacting" | "reading" | "backoff" | "aborted"

export interface HandoffFileState {
  exists: boolean
  mtimeMs?: number
}

export interface PromptResult {
  id?: string
}

export interface CompactResult {
  id?: string
}

/** Side-effect boundary implemented over OpenCode APIs (or fakes in tests). */
export interface HandoffRuntimeAdapter {
  now(): number
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  prompt(input: {
    sessionID: string
    text: string
    delivery: "queue"
    metadata: Record<string, unknown>
  }): Promise<PromptResult>
  compact(input: { sessionID: string; delivery: "queue" }): Promise<CompactResult>
  readUsage(sessionID: string): Promise<number>
  handoffState(path: string): HandoffFileState
  log(level: "info" | "warn" | "error", message: string): void
}

export interface SessionPipelineConfig {
  sessionID: string
  projectName: string
  options: EconomicHandoffOptions
  home?: string
  task?: string
  baseCommit?: string
  lastCommit?: string
  /** Maximum attempts per step (write / compact / read), including the first. Default 3. */
  maxAttempts?: number
  /** Base backoff delay in ms; doubles per retry. Default 1000. */
  retryBaseMs?: number
  /** Clock tolerance when checking that the handoff file was freshly written. Default 2000 ms. */
  writeFreshnessToleranceMs?: number
  /** Watchdog timer interval while armed. Default 30000 ms. */
  watchdogIntervalMs?: number
}

export interface PipelineSnapshot {
  readonly phase: PipelinePhase
  readonly cycle: number
  readonly cycleFloor: number
  readonly usage: number
  readonly readingTurn: boolean
  readonly handoffPath?: string
  readonly round?: number
  readonly incremental?: boolean
  readonly attempts: Readonly<{ write: number; compact: number; read: number }>
  readonly watchdogArmed: boolean
}

interface HandoffPlan {
  path: string
  round: number
  incremental: boolean
  existing: boolean
}

const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_RETRY_BASE_MS = 1000
const DEFAULT_FRESHNESS_MS = 2000

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export class SessionPipeline {
  private phase: PipelinePhase = "idle"
  private cycle = 0
  private cycleFloor = 0
  private usage = 0
  private readingTurn = false
  private plan: HandoffPlan | undefined
  private attempts = { write: 0, compact: 0, read: 0 }
  private maxAttempts: number
  private retryBaseMs: number
  private freshnessMs: number
  private lastWriteInjectedAt = 0
  private pendingInboxID: string | undefined
  private retryTimer: unknown = undefined
  /** True while the post-cycle usage baseline is being read from the session. */
  private settling = false
  private readonly watchdog: LimitWatchdog

  constructor(
    private readonly config: SessionPipelineConfig,
    private readonly adapter: HandoffRuntimeAdapter,
  ) {
    this.maxAttempts = Math.max(1, Math.floor(config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS))
    this.retryBaseMs = Math.max(0, config.retryBaseMs ?? DEFAULT_RETRY_BASE_MS)
    this.freshnessMs = Math.max(0, config.writeFreshnessToleranceMs ?? DEFAULT_FRESHNESS_MS)
    const interval = config.watchdogIntervalMs ?? WATCHDOG_INTERVAL_MS
    this.watchdog = new LimitWatchdog(
      () => cycleThresholds(this.config.options, this.cycleFloor),
      {
        onArm: (info) => this.log("info", `watchdog armed at ${info.usage} (warn ${info.warnAt}, compact ${info.compactAt})`),
        onTick: () => this.refreshUsageForWatchdog(),
        onFire: (info) => {
          this.log("info", `limit2 reached at ${info.usage}; starting handoff pipeline`)
          this.startPipeline()
        },
        onCancel: (info) => this.log("info", `watchdog cancelled: ${info.reason}`),
      },
      {
        setTimeout: (fn, ms) => this.adapter.setTimeout(fn, ms),
        clearTimeout: (handle) => this.adapter.clearTimeout(handle),
      },
      interval,
    )
  }

  snapshot(): PipelineSnapshot {
    return {
      phase: this.phase,
      cycle: this.cycle,
      cycleFloor: this.cycleFloor,
      usage: this.usage,
      readingTurn: this.readingTurn,
      handoffPath: this.plan?.path,
      round: this.plan?.round,
      incremental: this.plan?.incremental,
      attempts: { ...this.attempts },
      watchdogArmed: this.watchdog.isArmed,
    }
  }

  /** True while the post-compaction reading turn owns primary reasoning overrides. */
  isReadingTurn(): boolean {
    return this.readingTurn
  }

  /** True while a pipeline phase is active (used to queue concurrent user prompts). */
  isPipelineActive(): boolean {
    return this.phase === "writing" || this.phase === "compacting" || this.phase === "reading" || this.phase === "backoff"
  }

  /**
   * Feed cumulative usage (tokens.input + tokens.output). When idle this arms,
   * fires or cancels the watchdog; while a pipeline is active it only records
   * the latest usage so duplicate triggers are impossible.
   */
  handleUsage(usage: number): void {
    if (this.phase === "aborted") return
    if (!Number.isFinite(usage) || usage < 0) return
    this.usage = usage
    if (this.phase !== "idle") return
    if (this.settling) return
    this.watchdog.update(usage)
  }

  /**
   * Attach to a session that existed before activation (or was missed by a
   * plugin restart). The observed usage becomes the cycle baseline, shifted by
   * one token so the attach event itself can never trigger a handoff. Any later
   * growth is evaluated against the normal limits, which keeps the cumulative
   * ceiling intact without replaying history or flooding old sessions with
   * prompts at enable time.
   */
  attachExistingSession(usage: number): void {
    if (this.phase !== "idle" || this.cycle !== 0) return
    if (!Number.isFinite(usage) || usage < 0) return
    this.usage = usage
    const compactAt = Math.max(usage + 1, this.config.options.limit2)
    this.cycleFloor = Math.max(0, compactAt - this.config.options.limit2)
    this.log(
      "info",
      `lazy-attached at usage ${usage}; no action until usage grows (next warn at ${this.cycleFloor + this.config.options.limit1}, compact at ${this.cycleFloor + this.config.options.limit2})`,
    )
  }

  private refreshUsageForWatchdog(): void {
    if (this.phase !== "idle") return
    let pending: Promise<number>
    try {
      pending = this.adapter.readUsage(this.config.sessionID)
    } catch {
      return
    }
    pending.then(
      (usage) => {
        if (this.phase === "idle") this.handleUsage(usage)
      },
      () => undefined,
    )
  }

  /** Session finished model work with no pending input (success/idle path). */
  handleIdle(): void {
    if (this.phase === "writing") {
      this.onWriteTurnFinished()
    } else if (this.phase === "reading") {
      this.readingTurn = false
      this.pendingInboxID = undefined
      this.finishCycle()
    } else if (this.phase === "idle") {
      this.refreshUsageForWatchdog()
    }
  }

  /** Compaction admitted by this pipeline completed successfully. */
  handleCompactionEnded(): void {
    if (this.phase !== "compacting") return
    this.pendingInboxID = undefined
    this.startReading()
  }

  /** Compaction admitted by this pipeline failed. */
  handleCompactionFailed(reason?: unknown): void {
    if (this.phase !== "compacting") return
    this.handleStepFailure("compact", reason)
  }

  /** A model execution of the session failed (idle hook does not fire on failure). */
  handleExecutionFailed(reason?: unknown): void {
    if (this.phase === "writing") this.handleStepFailure("write", reason)
    else if (this.phase === "reading") {
      this.readingTurn = false
      this.handleStepFailure("read", reason)
    }
  }

  /** A model execution was interrupted (user stop): abort the cycle, do not fight the user. */
  handleExecutionInterrupted(): void {
    if (this.phase === "writing" || this.phase === "compacting" || this.phase === "reading") {
      this.abortCycle("interrupted")
    }
  }

  /** One of our injected inbox items was cancelled before delivery. */
  handleInboxCancelled(inboxID?: string): void {
    if (!inboxID || inboxID !== this.pendingInboxID) return
    if (this.phase === "writing") this.handleStepFailure("write", "inbox item cancelled")
    else if (this.phase === "compacting") this.handleStepFailure("compact", "inbox item cancelled")
    else if (this.phase === "reading") {
      this.readingTurn = false
      this.handleStepFailure("read", "inbox item cancelled")
    }
  }

  handleDeleted(): void {
    this.clearRetryTimer()
    this.phase = "aborted"
    this.readingTurn = false
    this.pendingInboxID = undefined
    this.watchdog.cancel("session-removed")
  }

  dispose(): void {
    this.clearRetryTimer()
    this.phase = "aborted"
    this.readingTurn = false
    this.pendingInboxID = undefined
    this.watchdog.cancel("disposed")
  }

  private startPipeline(): void {
    if (this.phase !== "idle") return
    this.cycle += 1
    this.readingTurn = false
    this.pendingInboxID = undefined
    this.attempts = { write: 0, compact: 0, read: 0 }
    this.plan = this.chooseHandoffPlan()
    this.attempts.write = 1
    this.phase = "writing"
    this.injectWritePrompt(false)
  }

  private chooseHandoffPlan(): HandoffPlan {
    const { sessionID, options, projectName, home } = this.config
    if (options.incrementalHandoffs) {
      const path = resolveHandoffPath({ home, projectNameOrPath: projectName, sessionID, cycle: this.cycle, options })
      return { path, round: this.cycle, incremental: true, existing: this.adapter.handoffState(path).exists }
    }
    const next = nextNewHandoffPath(
      { home, projectNameOrPath: projectName, sessionID, options },
      (candidate) => this.adapter.handoffState(candidate).exists,
    )
    return { path: next.path, round: next.round, incremental: false, existing: false }
  }

  private injectWritePrompt(retry: boolean): void {
    const plan = this.plan
    if (!plan) return
    const now = this.adapter.now()
    this.lastWriteInjectedAt = now
    const text = buildHandoffWriteInstruction({
      handoffPath: plan.path,
      sessionID: this.config.sessionID,
      task: this.config.task,
      baseCommit: this.config.baseCommit,
      lastCommit: this.config.lastCommit,
      now: new Date(now),
      incremental: plan.incremental,
      existing: plan.existing,
      retry,
    })
    this.admit("write", text, buildPromptMetadata({ kind: "write", sessionID: this.config.sessionID, cycle: this.cycle, handoffPath: plan.path }))
  }

  private startCompaction(): void {
    if (this.phase === "aborted") return
    this.phase = "compacting"
    this.attempts.compact += 1
    this.pendingInboxID = undefined
    let pending: Promise<CompactResult>
    try {
      pending = this.adapter.compact({ sessionID: this.config.sessionID, delivery: "queue" })
    } catch (error) {
      this.handleStepFailure("compact", error)
      return
    }
    pending.then(
      (item) => {
        if (this.phase === "compacting" && item?.id) this.pendingInboxID = item.id
      },
      (error) => this.handleStepFailure("compact", error),
    )
  }

  private startReading(): void {
    const plan = this.plan
    if (!plan) return
    this.phase = "reading"
    this.readingTurn = true
    this.attempts.read += 1
    this.pendingInboxID = undefined
    const text = buildHandoffReadInstruction(plan.path)
    this.admit("read", text, buildPromptMetadata({ kind: "read", sessionID: this.config.sessionID, cycle: this.cycle, handoffPath: plan.path }))
  }

  private admit(kind: HandoffPromptMetadata["kind"], text: string, metadata: Record<string, unknown>): void {
    let pending: Promise<PromptResult>
    try {
      pending = this.adapter.prompt({ sessionID: this.config.sessionID, text, delivery: "queue", metadata })
    } catch (error) {
      this.onAdmissionRejected(kind, error)
      return
    }
    pending.then(
      (item) => {
        const phaseMatches = kind === "write" ? this.phase === "writing" : kind === "read" ? this.phase === "reading" : false
        if (phaseMatches && item?.id) this.pendingInboxID = item.id
      },
      (error) => this.onAdmissionRejected(kind, error),
    )
  }

  private onAdmissionRejected(kind: HandoffPromptMetadata["kind"], error: unknown): void {
    if (kind === "write" && this.phase === "writing") this.handleStepFailure("write", error)
    else if (kind === "read" && this.phase === "reading") {
      this.readingTurn = false
      this.handleStepFailure("read", error)
    }
  }

  private onWriteTurnFinished(): void {
    const plan = this.plan
    if (!plan) return
    this.pendingInboxID = undefined
    const file = this.adapter.handoffState(plan.path)
    const fresh = file.exists && (file.mtimeMs === undefined || file.mtimeMs >= this.lastWriteInjectedAt - this.freshnessMs)
    if (!fresh) {
      if (this.attempts.write < this.maxAttempts) {
        this.log("warn", `handoff file was not written/updated at ${plan.path}; retrying (attempt ${this.attempts.write + 1})`)
        this.attempts.write += 1
        this.phase = "writing"
        this.injectWritePrompt(true)
        return
      }
      this.log("warn", `handoff file still missing/stale after ${this.attempts.write} attempts at ${plan.path}; continuing to compaction`)
    }
    this.startCompaction()
  }

  private handleStepFailure(step: "write" | "compact" | "read", error: unknown): void {
    if (this.phase === "backoff" || this.phase === "aborted") return
    if (this.phase === "idle") return
    this.readingTurn = false
    this.pendingInboxID = undefined
    const attempt = this.attempts[step]
    if (attempt >= this.maxAttempts) {
      this.log("error", `${step} step failed after ${attempt} attempts: ${errorMessage(error)}`)
      this.abortCycle("retries-exhausted")
      return
    }
    const delay = this.retryBaseMs * 2 ** Math.max(0, attempt - 1)
    this.log("warn", `${step} step failed (attempt ${attempt}/${this.maxAttempts}): ${errorMessage(error)}; retrying in ${delay}ms`)
    this.phase = "backoff"
    this.clearRetryTimer()
    this.retryTimer = this.adapter.setTimeout(() => {
      this.retryTimer = undefined
      if (this.phase !== "backoff") return
      this.performRetry(step)
    }, delay)
  }

  private performRetry(step: "write" | "compact" | "read"): void {
    if (step === "write") {
      this.phase = "writing"
      this.attempts.write += 1
      this.injectWritePrompt(false)
    } else if (step === "compact") {
      this.startCompaction()
    } else {
      this.startReading()
    }
  }

  private finishCycle(): void {
    this.phase = "idle"
    this.readingTurn = false
    this.pendingInboxID = undefined
    this.clearRetryTimer()
    const cycle = this.cycle
    const baseline = this.usage
    // Provisional floor from the latest event keeps the watchdog quiet while the
    // authoritative usage is read from the session (reading-turn tokens may not
    // have been delivered as an event yet).
    this.settling = true
    this.cycleFloor = baseline
    this.watchdog.update(baseline)
    const apply = (measured: number | undefined): void => {
      this.settling = false
      if (this.phase !== "idle" || this.cycle !== cycle) return
      // Events that arrived while settling must not become the baseline: they are
      // post-cycle usage and are evaluated against the completion floor below.
      this.cycleFloor = Math.max(baseline, measured !== undefined && Number.isFinite(measured) && measured >= 0 ? measured : 0)
      // Re-evaluate with the raised thresholds; usage that advanced during
      // settling can legitimately start the next cycle.
      this.watchdog.update(this.usage)
      const floor = this.cycleFloor
      this.log(
        "info",
        `handoff cycle ${cycle} completed; next warn at ${floor + this.config.options.limit1}, compact at ${floor + this.config.options.limit2}`,
      )
    }
    let pending: Promise<number>
    try {
      pending = this.adapter.readUsage(this.config.sessionID)
    } catch {
      apply(undefined)
      return
    }
    pending.then(
      (measured) => apply(measured),
      () => apply(undefined),
    )
  }

  private abortCycle(reason: string): void {
    if (this.phase === "aborted") return
    this.clearRetryTimer()
    this.phase = "idle"
    this.readingTurn = false
    this.pendingInboxID = undefined
    // Do not immediately re-trigger on the same usage; require a fresh limit2 delta.
    this.cycleFloor = this.usage
    this.watchdog.update(this.usage)
    this.log("warn", `handoff cycle ${this.cycle} aborted (${reason}); re-arming from usage ${this.usage}`)
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== undefined) {
      this.adapter.clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    this.adapter.log(level, `[${this.config.sessionID}] ${message}`)
  }
}

/** Re-exported for the adapter: default handoff directory helper. */
export { handoffDirectory }

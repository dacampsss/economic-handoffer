import { describe, expect, test } from "bun:test"
import { DEFAULT_OPTIONS, type EconomicHandoffOptions } from "../src/options.ts"
import { SessionPipeline, type HandoffRuntimeAdapter, type PromptResult, type CompactResult } from "../src/state.ts"
import { WATCHDOG_INTERVAL_MS } from "../src/usage.ts"

interface FakeTimer {
  id: number
  cb: () => void
  ms: number
}

class FakeAdapter implements HandoffRuntimeAdapter {
  nowMs = 100_000
  timers = new Map<number, FakeTimer>()
  private timerSeq = 1
  calls: Array<{ type: "prompt" | "compact"; [key: string]: unknown }> = []
  files = new Map<string, number>()
  context: number | undefined = 0
  logs: Array<{ level: string; message: string }> = []
  failPrompt: Array<Error | undefined> = []
  failCompact: Array<Error | undefined> = []
  promptSeq = 0
  compactSeq = 0

  now(): number {
    return this.nowMs
  }
  setTimeout(cb: () => void, ms: number): unknown {
    const id = this.timerSeq++
    this.timers.set(id, { id, cb, ms })
    return id
  }
  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number)
  }
  prompt(input: { sessionID: string; text: string; delivery: "queue" | "steer"; metadata: Record<string, unknown> }): Promise<PromptResult> {
    this.calls.push({ type: "prompt", ...input, at: this.nowMs })
    const failure = this.failPrompt.shift()
    if (failure) return Promise.reject(failure)
    return Promise.resolve({ id: `msg_${++this.promptSeq}` })
  }
  compact(input: { sessionID: string; delivery: "queue" | "steer" }): Promise<CompactResult> {
    this.calls.push({ type: "compact", ...input, at: this.nowMs })
    const failure = this.failCompact.shift()
    if (failure) return Promise.reject(failure)
    return Promise.resolve({ id: `msg_c${++this.compactSeq}` })
  }
  readContext(): Promise<number | undefined> {
    return Promise.resolve(this.context)
  }
  handoffState(path: string): { exists: boolean; mtimeMs?: number } {
    if (!this.files.has(path)) return { exists: false }
    return { exists: true, mtimeMs: this.files.get(path) }
  }
  log(level: "info" | "warn" | "error", message: string): void {
    this.logs.push({ level, message })
  }
  /** Run all timers currently scheduled (one generation). */
  runTimers(): void {
    const due = [...this.timers.values()]
    this.timers.clear()
    for (const timer of due) timer.cb()
  }
  prompts(kind?: "write" | "read") {
    return this.calls.filter((call) => call.type === "prompt" && (!kind || (call.metadata as any).economicHandoff.kind === kind))
  }
  compacts() {
    return this.calls.filter((call) => call.type === "compact")
  }
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

function makeOptions(overrides: Partial<EconomicHandoffOptions> = {}): EconomicHandoffOptions {
  return { ...DEFAULT_OPTIONS, globalEnable: true, ...overrides }
}

function makePipeline(adapter: FakeAdapter, options: Partial<EconomicHandoffOptions> = {}, extra: Partial<ConstructorParameters<typeof SessionPipeline>[0]> = {}) {
  return new SessionPipeline(
    {
      sessionID: "ses_abc123",
      projectName: "C:\\repo\\demo",
      options: makeOptions(options),
      home: "C:\\Users\\example",
      task: "demo task",
      baseCommit: "base111",
      lastCommit: "last222",
      retryBaseMs: 1000,
      maxAttempts: 3,
      ...extra,
    },
    adapter,
  )
}

const HANDOFF_PATH = "C:\\Users\\example\\.opencode\\handoff\\handoff-demo-ses_abc123.md"

describe("limit2 pipeline order (incremental)", () => {
  test("eager mode steers the write, compaction, and read steps", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter, { eagerMode: true })
    pipeline.handleUsage(200_000)
    expect(adapter.prompts("write")[0]?.delivery).toBe("steer")
    adapter.files.set(HANDOFF_PATH, adapter.nowMs)
    pipeline.handleIdle()
    await flush()
    expect(adapter.compacts()[0]?.delivery).toBe("steer")
    pipeline.handleCompactionEnded()
    expect(adapter.prompts("read")[0]?.delivery).toBe("steer")
  })

  test("write -> compaction -> read, one step at a time, using the same path", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter)

    // limit1 arms the watchdog, below limit2 does nothing else
    pipeline.handleUsage(150_000)
    expect(pipeline.snapshot().watchdogArmed).toBe(true)
    expect(adapter.calls).toHaveLength(0)

    // limit2 fires the pipeline: write prompt admitted immediately
    pipeline.handleUsage(200_000)
    expect(adapter.prompts()).toHaveLength(1)
    let write = adapter.prompts("write")[0]!
    expect(write.sessionID).toBe("ses_abc123")
    expect(write.delivery).toBe("queue")
    expect(write.text).toContain(HANDOFF_PATH)
    expect(write.text).toContain("IN PLACE")
    expect(write.text).toContain("owner_session_id: ses_abc123")
    expect((write.metadata as any).economicHandoff).toEqual({
      plugin: "economic-handoff",
      kind: "write",
      sessionID: "ses_abc123",
      cycle: 1,
      handoffPath: HANDOFF_PATH,
    })
    expect(pipeline.snapshot()).toMatchObject({ phase: "writing", cycle: 1, readingTurn: false })
    expect(adapter.compacts()).toHaveLength(0)

    // Model writes handoff, turn ends -> compaction requested (queue)
    adapter.files.set(HANDOFF_PATH, adapter.nowMs)
    adapter.nowMs += 50
    pipeline.handleIdle()
    expect(adapter.compacts()).toHaveLength(1)
    expect(adapter.compacts()[0]).toMatchObject({ type: "compact", sessionID: "ses_abc123", delivery: "queue" })
    expect(pipeline.snapshot().phase).toBe("compacting")
    expect(adapter.prompts("read")).toHaveLength(0)

    // Compaction completes -> post-compaction reading turn injected, reading flag set
    adapter.nowMs += 100
    pipeline.handleCompactionEnded()
    expect(adapter.prompts("read")).toHaveLength(1)
    const read = adapter.prompts("read")[0]!
    expect(read.delivery).toBe("queue")
    expect(read.text).toContain("Read ONLY the handoff file at:")
    expect(read.text).toContain(HANDOFF_PATH)
    expect((read.metadata as any).economicHandoff).toMatchObject({ kind: "read", cycle: 1, handoffPath: HANDOFF_PATH })
    expect(pipeline.isReadingTurn()).toBe(true)
    expect(pipeline.snapshot().phase).toBe("reading")

    // Context dropped after compaction; the reading turn ends with a small context.
    adapter.context = 35_000
    pipeline.handleUsage(35_000)
    pipeline.handleIdle()
    await flush()
    expect(pipeline.isReadingTurn()).toBe(false)
    expect(pipeline.snapshot()).toMatchObject({ phase: "idle", cycle: 1, usage: 35_000, watchdogArmed: false })
    expect(adapter.calls.map((c) => c.type)).toEqual(["prompt", "compact", "prompt"])
    await flush()
  })

  test("finishes a cycle at the fresh post-compaction context", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter)
    adapter.files.set(HANDOFF_PATH, adapter.nowMs)
    pipeline.handleUsage(200_000)
    adapter.nowMs += 10
    pipeline.handleIdle()
    adapter.nowMs += 10
    pipeline.handleCompactionEnded()
    // The latest event still carries a pre-compaction value; the cycle completion
    // reads the authoritative context from the session instead.
    pipeline.handleUsage(190_000)
    adapter.context = 28_000
    adapter.nowMs += 10
    pipeline.handleIdle()
    await flush()
    expect(pipeline.snapshot()).toMatchObject({ phase: "idle", cycle: 1, usage: 28_000, watchdogArmed: false })
    expect(adapter.prompts()).toHaveLength(2)
    // Low post-compaction context stays quiet.
    pipeline.handleUsage(50_000)
    expect(adapter.prompts()).toHaveLength(2)
    expect(pipeline.snapshot().watchdogArmed).toBe(false)
  })
})

describe("cycle re-arm thresholds", () => {
  test("next cycle uses the same absolute limits: 150k arms and 200k fires", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter)
    adapter.files.set(HANDOFF_PATH, adapter.nowMs)
    pipeline.handleUsage(200_000)
    adapter.nowMs += 10
    adapter.files.set(HANDOFF_PATH, adapter.nowMs)
    pipeline.handleIdle()
    adapter.nowMs += 10
    pipeline.handleCompactionEnded()
    adapter.context = 30_000
    pipeline.handleUsage(30_000)
    adapter.nowMs += 10
    pipeline.handleIdle()
    await flush()
    expect(adapter.prompts()).toHaveLength(2)
    expect(pipeline.snapshot()).toMatchObject({ phase: "idle", cycle: 1, usage: 30_000, watchdogArmed: false })

    pipeline.handleUsage(149_999)
    expect(adapter.prompts()).toHaveLength(2)
    expect(pipeline.snapshot().watchdogArmed).toBe(false)
    pipeline.handleUsage(150_000)
    expect(pipeline.snapshot().watchdogArmed).toBe(true)
    pipeline.handleUsage(199_999)
    expect(adapter.prompts()).toHaveLength(2)
    pipeline.handleUsage(200_000)
    expect(adapter.prompts("write")).toHaveLength(2)
    const secondWrite = adapter.prompts("write")[1]!
    expect(secondWrite.text).toContain(HANDOFF_PATH)
    expect((secondWrite.metadata as any).economicHandoff.cycle).toBe(2)
    expect(adapter.prompts("write")[0]!.metadata).not.toEqual(secondWrite.metadata)
    expect(pipeline.snapshot().cycle).toBe(2)
    await flush()
  })
})

describe("lazy attach for existing sessions", () => {
  test("attaches at the observed context and ignores same-value updates until context changes", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter)

    pipeline.attachExistingSession(230_000)
    expect(adapter.prompts()).toHaveLength(0)
    expect(pipeline.snapshot()).toMatchObject({ phase: "idle", usage: 230_000, watchdogArmed: false })

    // The attach event itself and duplicate updates at the same context never act.
    pipeline.handleUsage(230_000)
    pipeline.handleUsage(230_000)
    expect(adapter.prompts()).toHaveLength(0)
    expect(pipeline.snapshot().watchdogArmed).toBe(false)

    // Any changed context is evaluated against the fixed limits; still over limit2 fires.
    pipeline.handleUsage(230_001)
    expect(adapter.prompts("write")).toHaveLength(1)
    expect(pipeline.snapshot().phase).toBe("writing")
    expect((adapter.prompts("write")[0]!.metadata as any).economicHandoff.cycle).toBe(1)
  })

  test("a changed drop after attaching over limit2 does not fire; absolute thresholds then apply", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter)

    pipeline.attachExistingSession(250_000)
    pipeline.handleUsage(250_000)
    expect(adapter.prompts()).toHaveLength(0)
    // Drop (e.g. manual /compact before the next growth) cancels/never fires.
    pipeline.handleUsage(40_000)
    expect(adapter.prompts()).toHaveLength(0)
    expect(pipeline.snapshot()).toMatchObject({ phase: "idle", usage: 40_000, watchdogArmed: false })
    // Fixed absolute limits still apply afterwards.
    pipeline.handleUsage(150_000)
    expect(adapter.prompts()).toHaveLength(0)
    expect(pipeline.snapshot().watchdogArmed).toBe(true)
    pipeline.handleUsage(200_000)
    expect(adapter.prompts("write")).toHaveLength(1)
  })

  test("attaching below the hard limit keeps the absolute thresholds", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter)

    pipeline.attachExistingSession(100_000)
    expect(pipeline.snapshot()).toMatchObject({ usage: 100_000, watchdogArmed: false })
    pipeline.handleUsage(100_000)
    expect(pipeline.snapshot().watchdogArmed).toBe(false)
    pipeline.handleUsage(150_000)
    expect(adapter.prompts()).toHaveLength(0)
    expect(pipeline.snapshot().watchdogArmed).toBe(true)
    pipeline.handleUsage(200_000)
    expect(adapter.prompts("write")).toHaveLength(1)
  })

  test("reattaching after compaction with low context does not re-fire", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter)
    pipeline.attachExistingSession(28_000)
    pipeline.handleUsage(28_000)
    expect(adapter.prompts()).toHaveLength(0)
    expect(pipeline.snapshot()).toMatchObject({ phase: "idle", usage: 28_000, watchdogArmed: false })
  })
})

describe("incremental vs non-incremental handoff paths", () => {
  test("incremental updates the same existing file in place", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter, { incrementalHandoffs: true })
    pipeline.handleUsage(200_000)
    const first = adapter.prompts("write")[0]!
    expect(first.text).toContain("IN PLACE")
    expect(first.text).toContain("it does not exist yet")
    adapter.files.set(HANDOFF_PATH, adapter.nowMs)
    adapter.nowMs += 10
    pipeline.handleIdle()
    adapter.nowMs += 10
    pipeline.handleCompactionEnded()
    adapter.nowMs += 10
    pipeline.handleIdle()
    adapter.files.set(HANDOFF_PATH, adapter.nowMs)
    adapter.nowMs += 10
    await flush()
    pipeline.handleUsage(400_000)
    const second = adapter.prompts("write")[1]!
    expect(second.text).toContain(HANDOFF_PATH)
    expect(second.text).toContain("Update the existing handoff file IN PLACE")
    expect(second.text).toContain("owner_session_id: ses_abc123")
    await flush()
  })

  test("non-incremental creates a new round path and skips existing rounds", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter, { incrementalHandoffs: false })
    const r1 = "C:\\Users\\example\\.opencode\\handoff\\handoff-demo-ses_abc123-r1.md"
    const r2 = "C:\\Users\\example\\.opencode\\handoff\\handoff-demo-ses_abc123-r2.md"
    pipeline.handleUsage(200_000)
    const first = adapter.prompts("write")[0]!
    expect(first.text).toContain(r1)
    expect(first.text).toContain("Create a NEW handoff file")
    expect(first.text).toContain("Do not overwrite")
    adapter.files.set(r1, adapter.nowMs)
    adapter.nowMs += 10
    pipeline.handleIdle()
    adapter.nowMs += 10
    pipeline.handleCompactionEnded()
    expect(adapter.prompts("read")[0]!.text).toContain(r1)
    adapter.nowMs += 10
    pipeline.handleIdle()
    // Even if r1 exists, the next round uses a distinct unused file
    adapter.files.set(r1, adapter.nowMs)
    adapter.nowMs += 10
    await flush()
    pipeline.handleUsage(400_000)
    const second = adapter.prompts("write")[1]!
    expect(second.text).toContain(r2)
    expect(second.text).not.toContain(r1)
    await flush()
  })
})

describe("idempotency and concurrency", () => {
  test("duplicate usage/idle/compaction events never duplicate pipeline steps", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter)
    pipeline.handleUsage(200_000)
    pipeline.handleUsage(200_000)
    pipeline.handleUsage(260_000)
    pipeline.handleCompactionEnded() // ignored while writing
    pipeline.handleIdle() // starts compaction (file missing -> retries write first)
    // file missing -> write retry admission, not compaction
    expect(adapter.compacts()).toHaveLength(0)
    expect(adapter.prompts("write")).toHaveLength(2)
    adapter.files.set(HANDOFF_PATH, adapter.nowMs)
    adapter.nowMs += 10
    pipeline.handleIdle()
    pipeline.handleIdle() // ignored while compacting
    pipeline.handleCompactionEnded()
    expect(adapter.prompts("read")).toHaveLength(1)
    pipeline.handleCompactionEnded() // ignored while reading
    pipeline.handleCompactionFailed("stale") // ignored while reading
    pipeline.handleIdle()
    pipeline.handleIdle() // idle again: no further prompts
    expect(adapter.calls.map((c) => c.type)).toEqual(["prompt", "prompt", "compact", "prompt"])
    expect(adapter.prompts("write")).toHaveLength(2)
    expect(adapter.compacts()).toHaveLength(1)
    expect(adapter.prompts("read")).toHaveLength(1)
    expect(pipeline.snapshot().phase).toBe("idle")
    await flush()
  })

  test("cancelled injected inbox item triggers a retry of the same step", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter)
    pipeline.handleUsage(200_000)
    await flush()
    const id = "msg_1"
    pipeline.handleInboxCancelled("other-id")
    expect(pipeline.snapshot().phase).toBe("writing")
    expect(adapter.timers.size).toBe(0)
    pipeline.handleInboxCancelled(id)
    expect(pipeline.snapshot().phase).toBe("backoff")
    expect(adapter.timers.size).toBe(1)
    const timer = [...adapter.timers.values()][0]!
    expect(timer.ms).toBe(1000)
    adapter.runTimers()
    expect(adapter.prompts("write")).toHaveLength(2)
  })
})

describe("limit1 watchdog arming, firing and cancelling", () => {
  test("arms a bounded timer, cancels when usage drops below limit1", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter)
    pipeline.handleUsage(150_000)
    expect(pipeline.snapshot().watchdogArmed).toBe(true)
    expect(adapter.timers.size).toBe(1)
    expect([...adapter.timers.values()][0]!.ms).toBe(WATCHDOG_INTERVAL_MS)
    expect(adapter.prompts()).toHaveLength(0)

    adapter.context = 140_000
    adapter.runTimers() // onTick re-reads context (async) -> below limit1 -> cancel
    await flush()
    expect(pipeline.snapshot().watchdogArmed).toBe(false)
    expect(adapter.timers.size).toBe(0)
    expect(adapter.prompts()).toHaveLength(0)
  })

  test("watchdog timer re-check fires pipeline when usage reached limit2", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter)
    pipeline.handleUsage(150_000)
    adapter.context = 200_000
    adapter.runTimers()
    await flush()
    expect(adapter.prompts("write")).toHaveLength(1)
    expect(adapter.timers.size).toBe(0)
  })

  test("usage jumping straight to limit2 fires directly; timer is cleared", () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter)
    pipeline.handleUsage(250_000)
    expect(adapter.prompts("write")).toHaveLength(1)
    expect(pipeline.snapshot().watchdogArmed).toBe(false)
    expect(adapter.timers.size).toBe(0)
  })
})

describe("failure handling and retries", () => {
  test("prompt admission rejection retries with exponential backoff and then aborts cleanly", async () => {
    const adapter = new FakeAdapter()
    adapter.failPrompt.push(new Error("boom1"), new Error("boom2"), new Error("boom3"))
    const pipeline = makePipeline(adapter, {}, { maxAttempts: 3 })
    pipeline.handleUsage(200_000)
    await flush()
    expect(pipeline.snapshot().phase).toBe("backoff")
    expect(adapter.timers.size).toBe(1)
    const firstTimer = [...adapter.timers.values()][0]!
    expect(firstTimer.ms).toBe(1000)
    adapter.runTimers()
    await flush()
    expect(adapter.prompts("write")).toHaveLength(2)
    const secondTimer = [...adapter.timers.values()][0]!
    expect(secondTimer.ms).toBe(2000)
    adapter.runTimers()
    await flush()
    expect(adapter.prompts("write")).toHaveLength(3)
    // Third attempt rejected -> exhausted -> idle, context kept, no timers
    expect(pipeline.snapshot()).toMatchObject({ phase: "idle", usage: 200_000, watchdogArmed: false })
    expect(adapter.timers.size).toBe(0)
    // Same context does not retrigger immediately (watchdog stays in the pipeline zone)
    pipeline.handleUsage(200_000)
    expect(adapter.prompts("write")).toHaveLength(3)
  })

  test("handoff file missing after the write turn retries the write prompt, then proceeds", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter, {}, { maxAttempts: 2 })
    pipeline.handleUsage(200_000)
    expect(adapter.prompts("write")).toHaveLength(1)
    adapter.nowMs += 10
    pipeline.handleIdle() // file missing -> retry write (attempt 2)
    expect(adapter.prompts("write")).toHaveLength(2)
    const retry = adapter.prompts("write")[1]!
    expect(retry.text).toContain("was not found or was not updated")
    expect(adapter.compacts()).toHaveLength(0)
    adapter.nowMs += 10
    pipeline.handleIdle() // still missing, attempts exhausted -> continue to compaction
    expect(adapter.compacts()).toHaveLength(1)
    expect(pipeline.snapshot().phase).toBe("compacting")
    expect(adapter.logs.some((l) => l.message.includes("still missing/stale"))).toBe(true)
    await flush()
  })

  test("stale handoff file (old mtime) is not accepted as fresh", () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter, {}, { maxAttempts: 2, writeFreshnessToleranceMs: 100 })
    adapter.files.set(HANDOFF_PATH, adapter.nowMs - 50_000)
    pipeline.handleUsage(200_000)
    adapter.nowMs += 10
    pipeline.handleIdle()
    expect(adapter.prompts("write")).toHaveLength(2)
  })

  test("compaction failure event retries compaction after backoff, then continues", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter, {}, { maxAttempts: 2 })
    pipeline.handleUsage(200_000)
    adapter.files.set(HANDOFF_PATH, adapter.nowMs)
    adapter.nowMs += 10
    pipeline.handleIdle()
    expect(adapter.compacts()).toHaveLength(1)
    pipeline.handleCompactionFailed("model error")
    expect(pipeline.snapshot().phase).toBe("backoff")
    expect(adapter.timers.size).toBe(1)
    expect(adapter.timers.values().next().value!.ms).toBe(1000)
    adapter.runTimers()
    expect(adapter.compacts()).toHaveLength(2)
    expect(pipeline.snapshot().phase).toBe("compacting")
    pipeline.handleCompactionEnded()
    expect(adapter.prompts("read")).toHaveLength(1)
    await flush()
  })

  test("compaction rejection and exhaustion abort cycle without duplicate prompts", async () => {
    const adapter = new FakeAdapter()
    adapter.failCompact.push(new Error("c1"), new Error("c2"))
    const pipeline = makePipeline(adapter, {}, { maxAttempts: 2 })
    pipeline.handleUsage(200_000)
    adapter.files.set(HANDOFF_PATH, adapter.nowMs)
    adapter.nowMs += 10
    pipeline.handleIdle()
    await flush()
    expect(pipeline.snapshot().phase).toBe("backoff")
    adapter.runTimers()
    expect(adapter.compacts()).toHaveLength(2)
    pipeline.handleCompactionFailed("second failure") // phase compacting -> failure; attempts already 2 -> abort
    await flush()
    expect(pipeline.snapshot()).toMatchObject({ phase: "idle", usage: 200_000, readingTurn: false })
    expect(adapter.prompts("read")).toHaveLength(0)
    expect(adapter.timers.size).toBe(0)
  })

  test("read prompt failure retries reading and clears readingTurn on failure", async () => {
    const adapter = new FakeAdapter()
    adapter.files.set(HANDOFF_PATH, adapter.nowMs)
    const pipeline = makePipeline(adapter, {}, { maxAttempts: 2 })
    pipeline.handleUsage(200_000)
    adapter.nowMs += 10
    adapter.files.set(HANDOFF_PATH, adapter.nowMs)
    pipeline.handleIdle()
    adapter.nowMs += 10
    adapter.failPrompt.push(new Error("read failed"))
    pipeline.handleCompactionEnded()
    await flush()
    expect(pipeline.snapshot().phase).toBe("backoff")
    expect(pipeline.isReadingTurn()).toBe(false)
    adapter.runTimers()
    expect(pipeline.isReadingTurn()).toBe(true)
    expect(adapter.prompts("read")).toHaveLength(2)
    adapter.nowMs += 10
    pipeline.handleIdle()
    expect(pipeline.snapshot()).toMatchObject({ phase: "idle", readingTurn: false })
  })

  test("execution failure during writing retries write; during reading retries read", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter, {}, { maxAttempts: 3 })
    pipeline.handleUsage(200_000)
    pipeline.handleExecutionFailed("provider error")
    expect(pipeline.snapshot().phase).toBe("backoff")
    adapter.runTimers()
    expect(adapter.prompts("write")).toHaveLength(2)
    adapter.files.set(HANDOFF_PATH, adapter.nowMs)
    adapter.nowMs += 10
    pipeline.handleIdle()
    adapter.nowMs += 10
    pipeline.handleCompactionEnded()
    expect(pipeline.isReadingTurn()).toBe(true)
    pipeline.handleExecutionFailed("provider error")
    expect(pipeline.isReadingTurn()).toBe(false)
    expect(pipeline.snapshot().phase).toBe("backoff")
    adapter.runTimers()
    expect(pipeline.isReadingTurn()).toBe(true)
    expect(adapter.prompts("read")).toHaveLength(2)
    await flush()
  })

  test("interruption aborts the cycle immediately without retry timer", async () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter, {}, { maxAttempts: 3 })
    pipeline.handleUsage(200_000)
    pipeline.handleExecutionInterrupted()
    expect(pipeline.snapshot()).toMatchObject({ phase: "idle", usage: 200_000, readingTurn: false })
    expect(adapter.timers.size).toBe(0)
    expect(adapter.prompts("write")).toHaveLength(1)
    pipeline.handleUsage(200_000)
    expect(adapter.prompts("write")).toHaveLength(1)
    await flush()
  })
})

describe("deletion and disposal", () => {
  test("handleDeleted cancels watchdog and ignores later events", () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter)
    pipeline.handleUsage(150_000)
    expect(adapter.timers.size).toBe(1)
    pipeline.handleDeleted()
    expect(adapter.timers.size).toBe(0)
    expect(pipeline.snapshot().phase).toBe("aborted")
    pipeline.handleUsage(250_000)
    expect(adapter.prompts()).toHaveLength(0)
  })

  test("dispose clears watchdog and retry timers and aborts in-flight pipeline", async () => {
    const adapter = new FakeAdapter()
    adapter.failPrompt.push(new Error("fail"))
    const pipeline = makePipeline(adapter)
    pipeline.handleUsage(200_000)
    await flush()
    expect(adapter.timers.size).toBe(1)
    pipeline.dispose()
    expect(adapter.timers.size).toBe(0)
    expect(pipeline.snapshot().phase).toBe("aborted")
    adapter.runTimers()
    expect(adapter.prompts()).toHaveLength(1)
  })

  test("dispose while watchdog armed clears its timer", () => {
    const adapter = new FakeAdapter()
    const pipeline = makePipeline(adapter)
    pipeline.handleUsage(160_000)
    expect(adapter.timers.size).toBe(1)
    pipeline.dispose()
    expect(adapter.timers.size).toBe(0)
    expect(pipeline.snapshot().watchdogArmed).toBe(false)
  })
})

import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import plugin from "../src/index.ts"
import { GLOBAL_ENABLE_STORAGE_KEY } from "../src/gating.ts"
import { handoffDirectory, resolveHandoffPath } from "../src/handoff.ts"

class FakeEventStream implements AsyncIterable<any> {
  private queue: any[] = []
  private waiters: Array<(result: IteratorResult<any>) => void> = []
  private closed = false
  types: readonly string[] | undefined
  signal: AbortSignal | undefined

  constructor(options?: { types?: readonly string[]; signal?: AbortSignal }) {
    this.types = options?.types
    this.signal = options?.signal
    options?.signal?.addEventListener("abort", () => this.close())
  }

  push(event: any): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter) waiter({ value: event, done: false })
    else this.queue.push(event)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined, done: true })
  }

  [Symbol.asyncIterator]() {
    return {
      next: (): Promise<IteratorResult<any>> => {
        const value = this.queue.shift()
        if (value !== undefined) return Promise.resolve({ value, done: false })
        if (this.closed) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => this.waiters.push(resolve))
      },
      return: (): Promise<IteratorResult<any>> => {
        this.close()
        return Promise.resolve({ value: undefined, done: true })
      },
    }
  }
}

interface FakeCtxOptions {
  pluginOptions?: Record<string, unknown>
  location?: { directory: string; project: { id: string; directory: string; canonical: string } }
  storageSeed?: Record<string, unknown>
  models?: Record<string, any[]>
  /** Context-window tokens returned as the latest assistant message for a session. */
  contexts?: Record<string, number>
  /** Exact context messages returned by `session.context` (overrides `contexts`). */
  contextMessages?: Record<string, any[]>
  sessions?: Record<string, any>
}

function createFakeCtx(config: FakeCtxOptions = {}) {
  const location = config.location ?? {
    directory: "C:\\repo\\demo",
    project: { id: "proj_demo", directory: "C:\\repo\\demo", canonical: "C:\\repo\\demo" },
  }
  const storageData = new Map<string, unknown>(Object.entries(config.storageSeed ?? {}))
  const contexts = new Map<string, number>(Object.entries(config.contexts ?? {}))
  const contextMessages = new Map<string, any[]>(Object.entries(config.contextMessages ?? {}))
  const storageCalls: Array<{ op: string; key: string; value?: unknown }> = []
  const sessionContextCalls: string[] = []
  const sessionPromptCalls: any[] = []
  const sessionCompactCalls: any[] = []
  const hooks = new Map<string, Array<(event: any) => void>>()
  const disposed: string[] = []
  let stream: FakeEventStream | undefined
  let promptSeq = 0
  let compactSeq = 0
  const ctx: any = {
    options: config.pluginOptions ?? {},
    location,
    storage: {
      get: async (key: string) => {
        storageCalls.push({ op: "get", key })
        return storageData.get(key)
      },
      set: async (key: string, value: unknown) => {
        storageCalls.push({ op: "set", key, value })
        storageData.set(key, value)
      },
      remove: async (key: string) => {
        storageCalls.push({ op: "remove", key })
        storageData.delete(key)
      },
      scan: async () => ({ items: [] }),
    },
    event: {
      subscribe: (options?: { types?: readonly string[]; signal?: AbortSignal }) => {
        stream = new FakeEventStream(options)
        return stream
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const info = config.sessions?.[sessionID] ?? {}
        return {
          id: sessionID,
          projectID: location.project.id,
          location: { directory: location.directory },
          title: `session ${sessionID}`,
          ...info,
        }
      },
      context: async ({ sessionID }: { sessionID: string }) => {
        sessionContextCalls.push(sessionID)
        if (contextMessages.has(sessionID)) return contextMessages.get(sessionID)
        const value = contexts.get(sessionID)
        if (value === undefined) return []
        return [
          { id: "msg_user", type: "user" },
          {
            id: "msg_assistant",
            type: "assistant",
            tokens: { input: value, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          },
        ]
      },
      prompt: async (input: any) => {
        sessionPromptCalls.push(input)
        return { id: `msg_${++promptSeq}`, sessionID: input.sessionID, type: "user" }
      },
      compact: async (input: any) => {
        sessionCompactCalls.push(input)
        return { id: `msg_c${++compactSeq}`, sessionID: input.sessionID, type: "compaction" }
      },
      hook: async (name: string, callback: (event: any) => void) => {
        const array = hooks.get(name) ?? []
        array.push(callback)
        hooks.set(name, array)
        return {
          dispose: async () => {
            disposed.push(name)
            hooks.delete(name)
          },
        }
      },
    },
    model: {
      list: (providerID?: string) => config.models?.[providerID ?? ""] ?? [],
    },
  }
  return {
    ctx,
    location,
    storageData,
    storageCalls,
    sessionContextCalls,
    sessionPromptCalls,
    sessionCompactCalls,
    hooks,
    disposed,
    contexts,
    contextMessages,
    get stream() {
      return stream
    },
    callHook(name: string, event: any) {
      const callbacks = hooks.get(name) ?? []
      for (const cb of callbacks) cb(event)
    },
  }
}

async function tick(ms = 15): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

const SESSION = "ses_test_plugin_001"
const createdEvent = (overrides: Record<string, any> = {}) => {
  const created = overrides.created ?? Date.now() + 1000
  return {
    id: "evt_1",
    created,
    type: "session.created",
    data: {
      sessionID: SESSION,
      projectID: "proj_demo",
      location: { directory: "C:\\repo\\demo" },
      title: "demo session",
      ...(overrides.data ?? {}),
    },
  }
}

const usageEvent = (total: number, sessionID = SESSION) => ({
  id: "evt_usage",
  created: Date.now(),
  type: "session.usage.updated",
  data: { sessionID, cost: 0, tokens: { input: total, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
})

/**
 * Set the fake's current context for the session, push a usage update event and
 * let the plugin's async context read settle. `payloadTokens` is the cumulative
 * session total in the event payload, which the plugin must ignore.
 */
async function pushUsage(
  fake: ReturnType<typeof createFakeCtx>,
  context: number,
  sessionID = SESSION,
  payloadTokens = context,
): Promise<void> {
  fake.contexts.set(sessionID, context)
  fake.stream!.push(usageEvent(payloadTokens, sessionID))
  await tick()
}

const cleanups: Array<() => Promise<void> | void> = []
type Cleanup = () => Promise<void> | void

/** Narrow the plugin setup result to its cleanup function. */
async function setup(ctx: any): Promise<Cleanup> {
  const cleanup = await plugin.setup(ctx)
  if (typeof cleanup !== "function") throw new Error("expected plugin setup to return a cleanup function")
  return cleanup
}
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

describe("plugin inert when disabled", () => {
  test("disabled configuration registers no hooks, subscriptions or prompts", async () => {
    const fake = createFakeCtx({ pluginOptions: { globalEnable: false } })
    const fake2 = createFakeCtx({ pluginOptions: { globalEnable: false, projects: [], projectExclusions: ["demo"] } })
    const cleanup = await setup(fake.ctx)
    const cleanup2 = await setup(fake2.ctx)
    cleanups.push(cleanup, cleanup2)
    expect(typeof cleanup).toBe("function")
    expect(fake.stream).toBeUndefined()
    expect(fake.hooks.size).toBe(0)
    expect(fake.sessionPromptCalls).toHaveLength(0)
    expect(fake.sessionCompactCalls).toHaveLength(0)
    expect(fake2.stream).toBeUndefined()
    expect(fake2.hooks.size).toBe(0)
    // Stale global window is cleared so a later enable starts fresh.
    expect(fake.storageData.has(GLOBAL_ENABLE_STORAGE_KEY)).toBe(false)
    await cleanup()
    await cleanup2()
  })
})

describe("gating, lazy attach and creation windows", () => {
  test("projects mode enrolls new sessions at creation and lazily attaches existing ones", async () => {
    const fake = createFakeCtx({
      pluginOptions: { globalEnable: false, projects: ["demo"], incrementalHandoffs: true },
      sessions: { ses_other_proj: { projectID: "proj_other", location: { directory: "C:\\repo\\other" } } },
    })
    const cleanup = await setup(fake.ctx)
    cleanups.push(cleanup)
    expect(fake.hooks.size).toBeGreaterThan(0)
    expect(fake.stream?.types).toContain("session.created")
    expect(fake.storageData.has(GLOBAL_ENABLE_STORAGE_KEY)).toBe(false)

    // Old session creation event with a timestamp before activation: rejected.
    fake.stream!.push(createdEvent({ created: Date.now() - 10_000, data: { sessionID: "ses_existing" } }))
    // Non-matching project: rejected at creation.
    fake.stream!.push(createdEvent({ data: { sessionID: "ses_other_proj", projectID: "proj_other" }, created: Date.now() + 1000 }))
    await tick()
    expect(fake.sessionPromptCalls).toHaveLength(0)

    // The old session's first usage attaches it lazily at the context read from
    // the API, without acting on that update.
    await pushUsage(fake, 200_000, "ses_existing")
    expect(fake.sessionPromptCalls.filter((call) => call.sessionID === "ses_existing")).toHaveLength(0)
    // Duplicate updates at the same observed context are ignored as well.
    await pushUsage(fake, 200_000, "ses_existing")
    expect(fake.sessionPromptCalls.filter((call) => call.sessionID === "ses_existing")).toHaveLength(0)

    // A changed context over limit2 triggers the handoff with the normal limits.
    await pushUsage(fake, 200_001, "ses_existing")
    const existingCalls = fake.sessionPromptCalls.filter((call) => call.sessionID === "ses_existing")
    expect(existingCalls).toHaveLength(1)
    expect(existingCalls[0].text).toContain("handoff-demo-ses_existing.md")
    expect(existingCalls[0].metadata.economicHandoff).toMatchObject({ kind: "write", sessionID: "ses_existing", cycle: 1 })

    // Non-matching project usage is ignored even on the lazy path.
    await pushUsage(fake, 200_000, "ses_other_proj")
    expect(fake.sessionPromptCalls.filter((call) => call.sessionID === "ses_other_proj")).toHaveLength(0)

    // A genuinely new session is enrolled at creation; 150k arms, 200k fires.
    fake.stream!.push(createdEvent({ sessionID: "ses_new", created: Date.now() + 1000, data: { sessionID: "ses_new" } }))
    await tick()
    await pushUsage(fake, 150_000, "ses_new")
    expect(fake.sessionPromptCalls.filter((call) => call.sessionID === "ses_new")).toHaveLength(0)
    await pushUsage(fake, 200_000, "ses_new")
    const newCalls = fake.sessionPromptCalls.filter((call) => call.sessionID === "ses_new")
    expect(newCalls).toHaveLength(1)
    expect(newCalls[0].text).toContain("handoff-demo-ses_new.md")
    expect(newCalls[0].metadata.economicHandoff).toMatchObject({ kind: "write", sessionID: "ses_new", cycle: 1 })
  })

  test("globalEnable exclusions are honored for creation and lazy attach", async () => {
    const excluded = createFakeCtx({ pluginOptions: { globalEnable: true, projectExclusions: ["demo"], projects: [] } })
    const cleanup = await setup(excluded.ctx)
    cleanups.push(cleanup)
    excluded.stream!.push(createdEvent())
    await tick()
    await pushUsage(excluded, 200_000)
    expect(excluded.sessionPromptCalls).toHaveLength(0)

    const enabled = createFakeCtx({ pluginOptions: { globalEnable: true, projects: ["something-else"] } })
    const cleanup2 = await setup(enabled.ctx)
    cleanups.push(cleanup2)
    enabled.stream!.push(createdEvent())
    await tick()
    await pushUsage(enabled, 200_000)
    expect(enabled.sessionPromptCalls).toHaveLength(1)
  })

  test("persisted enabledSince gates creation events; older sessions attach lazily", async () => {
    const fake = createFakeCtx({
      pluginOptions: { globalEnable: true },
      storageSeed: { [GLOBAL_ENABLE_STORAGE_KEY]: { globalEnable: true, enabledSince: 5_000_000 } },
    })
    const cleanup = await setup(fake.ctx)
    cleanups.push(cleanup)
    // Stored window preserved (not reset to now).
    expect(fake.storageData.get(GLOBAL_ENABLE_STORAGE_KEY)).toEqual({ globalEnable: true, enabledSince: 5_000_000 })

    fake.stream!.push(createdEvent({ created: 4_000_000 }))
    await tick()
    // The old creation event is not enrolled, but its first usage attaches it
    // lazily and must not trigger a prompt on that update.
    await pushUsage(fake, 200_000)
    expect(fake.sessionPromptCalls).toHaveLength(0)

    fake.stream!.push(createdEvent({ sessionID: "ses_new_window", created: 6_000_000, data: { sessionID: "ses_new_window" } }))
    await tick()
    await pushUsage(fake, 200_000, "ses_new_window")
    expect(fake.sessionPromptCalls).toHaveLength(1)
    expect(fake.sessionPromptCalls[0].sessionID).toBe("ses_new_window")
  })

  test("fresh instance attaching an already-over-limit session fires only on changed growth", async () => {
    const fake = createFakeCtx({ pluginOptions: { globalEnable: false, projects: ["demo"] } })
    const cleanup = await setup(fake.ctx)
    cleanups.push(cleanup)

    // The session is already over limit2 during lazy attach (context 230k).
    await pushUsage(fake, 230_000, "ses_hot")
    expect(fake.sessionPromptCalls).toHaveLength(0)
    // Duplicate update at the same context never acts.
    await pushUsage(fake, 230_000, "ses_hot")
    expect(fake.sessionPromptCalls).toHaveLength(0)
    // The next changed growth over limit2 fires once.
    await pushUsage(fake, 230_001, "ses_hot")
    const calls = fake.sessionPromptCalls.filter((call) => call.sessionID === "ses_hot")
    expect(calls).toHaveLength(1)
    expect(calls[0].metadata.economicHandoff).toMatchObject({ kind: "write", sessionID: "ses_hot", cycle: 1 })
  })

  test("fresh instance reload after compaction with low context does not re-fire", async () => {
    const fake = createFakeCtx({ pluginOptions: { globalEnable: false, projects: ["demo"] } })
    const cleanup = await setup(fake.ctx)
    cleanups.push(cleanup)

    // A completed cycle left the session compacted at 35k; a reload attaches at
    // that baseline and even later low growth must not arm or fire anything.
    await pushUsage(fake, 35_000, "ses_done")
    await pushUsage(fake, 35_000, "ses_done")
    await pushUsage(fake, 120_000, "ses_done")
    expect(fake.sessionPromptCalls).toHaveLength(0)
  })

  test("usage.updated cumulative payload is ignored; context comes from session.context", async () => {
    const fake = createFakeCtx({ pluginOptions: { globalEnable: false, projects: ["demo"] } })
    const cleanup = await setup(fake.ctx)
    cleanups.push(cleanup)

    await pushUsage(fake, 40_000, "ses_payload", 9_999_999)
    await pushUsage(fake, 40_000, "ses_payload", 9_999_999)
    expect(fake.sessionPromptCalls).toHaveLength(0)
    // Real context over limit2 with a tiny cumulative payload still fires.
    await pushUsage(fake, 200_000, "ses_payload", 1)
    expect(fake.sessionPromptCalls).toHaveLength(1)
  })

  test("compaction message resets context until the next assistant reply", async () => {
    const fake = createFakeCtx({ pluginOptions: { globalEnable: false, projects: ["demo"] } })
    const cleanup = await setup(fake.ctx)
    cleanups.push(cleanup)
    fake.stream!.push(createdEvent())
    await tick()

    fake.contextMessages.set(SESSION, [
      { type: "assistant", tokens: { input: 200_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
      { type: "compaction", status: "completed", reason: "manual" },
      { type: "user" },
    ])
    fake.stream!.push(usageEvent(9_999_999))
    await tick()
    expect(fake.sessionPromptCalls).toHaveLength(0)

    // Next assistant reply after compaction: input+output+reasoning+cache = 200k.
    fake.contextMessages.set(SESSION, [
      { type: "assistant", tokens: { input: 200_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
      { type: "compaction", status: "completed", reason: "manual" },
      { type: "user" },
      {
        type: "assistant",
        tokens: { input: 100_000, output: 0, reasoning: 50_000, cache: { read: 40_000, write: 10_000 } },
      },
    ])
    fake.stream!.push(usageEvent(9_999_999))
    await tick()
    expect(fake.sessionPromptCalls).toHaveLength(1)
    expect(fake.sessionPromptCalls[0].metadata.economicHandoff).toMatchObject({ kind: "write", cycle: 1 })
  })

  test("enabling global mode for the first time records enabledSince in storage", async () => {
    const fake = createFakeCtx({ pluginOptions: { globalEnable: true } })
    const before = Date.now()
    const cleanup = await setup(fake.ctx)
    cleanups.push(cleanup)
    const stored = fake.storageData.get(GLOBAL_ENABLE_STORAGE_KEY) as { globalEnable: boolean; enabledSince: number }
    expect(stored.globalEnable).toBe(true)
    expect(stored.enabledSince).toBeGreaterThanOrEqual(before)
    expect(stored.enabledSince).toBeLessThanOrEqual(Date.now())
  })
})

describe("full pipeline with reasoning override hooks", () => {
  let handoffFile: string | undefined

  afterEach(() => {
    if (handoffFile && existsSync(handoffFile)) rmSync(handoffFile, { force: true })
    handoffFile = undefined
  })

  test("write -> compact -> read; lowest reasoning only on reading turn, restored afterwards", async () => {
    const models = {
      p: [{ id: "m", variants: [{ id: "high" }, { id: "none" }, { id: "low" }] }],
    }
    const fake = createFakeCtx({ pluginOptions: { globalEnable: true, noReasoningOnReading: true }, models })
    const cleanup = await setup(fake.ctx)
    cleanups.push(cleanup)
    expect([...fake.hooks.keys()].sort()).toEqual(["context", "experimental.idle", "experimental.model.resolve", "prompt"])

    fake.stream!.push(createdEvent())
    await tick()
    await pushUsage(fake, 200_000)
    expect(fake.sessionPromptCalls).toHaveLength(1)
    const writeCall = fake.sessionPromptCalls[0]!
    const handoffPath = resolveHandoffPath({
      projectNameOrPath: fake.location.project.canonical,
      sessionID: SESSION,
      cycle: 1,
      options: { incrementalHandoffs: true },
    })
    handoffFile = handoffPath
    expect(writeCall.text).toContain(handoffPath)
    expect(handoffPath.startsWith(handoffDirectory())).toBe(true)

    // Concurrent user prompt during pipeline is converted to queue; tagged prompt untouched.
    const userDraft = { sessionID: SESSION, delivery: "steer", metadata: undefined }
    fake.callHook("prompt", userDraft)
    expect(userDraft.delivery).toBe("queue")
    const taggedDraft = { sessionID: SESSION, delivery: "steer", metadata: writeCall.metadata }
    fake.callHook("prompt", taggedDraft)
    expect(taggedDraft.delivery).toBe("steer")

    // Model writes the handoff file; idle hook advances to compaction.
    mkdirSync(handoffDirectory(), { recursive: true })
    writeFileSync(handoffPath, `# Ownership\n- owner_session_id: ${SESSION}\n`, "utf8")
    fake.callHook("experimental.idle", { sessionID: SESSION, background: [] })
    expect(fake.sessionCompactCalls).toHaveLength(1)
    expect(fake.sessionCompactCalls[0]).toMatchObject({ sessionID: SESSION, delivery: "queue" })

    // Compaction ended event injects the read prompt and enters the reading turn.
    fake.stream!.push({ id: "evt_comp", created: Date.now(), type: "session.compaction.ended", data: { sessionID: SESSION, reason: "manual" } })
    await tick()
    expect(fake.sessionPromptCalls).toHaveLength(2)
    const readCall = fake.sessionPromptCalls[1]!
    expect(readCall.metadata.economicHandoff).toMatchObject({ kind: "read", handoffPath })
    expect(readCall.text).toContain("Read ONLY the handoff file at:")
    expect(readCall.text).toContain(handoffPath)

    // Primary reading request gets the lowest variant from the same provider/model.
    const readModel = { providerID: "p", id: "m", variant: "high" }
    fake.callHook("experimental.model.resolve", { sessionID: SESSION, agent: "build", kind: "primary", model: readModel })
    expect(readModel).toEqual({ providerID: "p", id: "m", variant: "none" })

    // Compaction/title/generate requests are never overridden.
    const compactionModel = { providerID: "p", id: "m", variant: "high" }
    fake.callHook("experimental.model.resolve", { sessionID: SESSION, agent: "build", kind: "compaction", model: compactionModel })
    expect(compactionModel.variant).toBe("high")
    const titleModel = { providerID: "p", id: "m", variant: "high" }
    fake.callHook("experimental.model.resolve", { sessionID: SESSION, agent: "build", kind: "title", model: titleModel })
    expect(titleModel.variant).toBe("high")

    // Context fallback must not touch a model that has recognized variants.
    const ctxEvent = { sessionID: SESSION, model: { providerID: "p", id: "m" }, options: {} as Record<string, unknown> }
    fake.callHook("context", ctxEvent)
    expect(ctxEvent.options).toEqual({})

    // Reading turn ends after compaction lowered the context: normal reasoning
    // is restored for subsequent turns and the cycle completes at the fresh 35k.
    fake.contexts.set(SESSION, 35_000)
    fake.callHook("experimental.idle", { sessionID: SESSION, background: [] })
    await tick()
    const normalModel = { providerID: "p", id: "m", variant: "high" }
    fake.callHook("experimental.model.resolve", { sessionID: SESSION, agent: "build", kind: "primary", model: normalModel })
    expect(normalModel).toEqual({ providerID: "p", id: "m", variant: "high" })

    // Next cycle uses the same fixed limits: 150k arms, 200k fires (149,999 is quiet).
    await pushUsage(fake, 149_999)
    expect(fake.sessionPromptCalls).toHaveLength(2)
    await pushUsage(fake, 150_000)
    expect(fake.sessionPromptCalls).toHaveLength(2)
    await pushUsage(fake, 199_999)
    expect(fake.sessionPromptCalls).toHaveLength(2)
    await pushUsage(fake, 200_000)
    expect(fake.sessionPromptCalls).toHaveLength(3)
    expect(fake.sessionPromptCalls[2].text).toContain("Update the existing handoff file IN PLACE")
  })

  test("provider-option fallback applies only when model declares effort support", async () => {
    const models = { p: [{ id: "m2", supportsEffortUpdates: true }] }
    const fake = createFakeCtx({ pluginOptions: { globalEnable: true, noReasoningOnReading: true }, models })
    const cleanup = await setup(fake.ctx)
    cleanups.push(cleanup)
    fake.stream!.push(createdEvent())
    await tick()
    await pushUsage(fake, 200_000)

    const handoffPath = resolveHandoffPath({
      projectNameOrPath: fake.location.project.canonical,
      sessionID: SESSION,
      cycle: 1,
      options: { incrementalHandoffs: true },
    })
    handoffFile = handoffPath
    mkdirSync(handoffDirectory(), { recursive: true })
    writeFileSync(handoffPath, "# Ownership\n", "utf8")
    fake.callHook("experimental.idle", { sessionID: SESSION, background: [] })
    fake.stream!.push({ id: "evt_comp", created: Date.now(), type: "session.compaction.ended", data: { sessionID: SESSION } })
    await tick()
    expect(fake.sessionPromptCalls).toHaveLength(2)

    const resolveModel = { providerID: "p", id: "m2", variant: "high" }
    fake.callHook("experimental.model.resolve", { sessionID: SESSION, agent: "build", kind: "primary", model: resolveModel })
    expect(resolveModel.variant).toBe("high") // no variant list: unchanged
    const request = { sessionID: SESSION, model: { providerID: "p", id: "m2" }, options: {} as Record<string, unknown> }
    fake.callHook("context", request)
    expect(request.options).toEqual({ reasoningEffort: "low" })
    // Second request in the same turn re-arms through model.resolve and gets low again.
    const nextRequest = { sessionID: SESSION, model: { providerID: "p", id: "m2" }, options: {} as Record<string, unknown> }
    fake.callHook("experimental.model.resolve", { sessionID: SESSION, agent: "build", kind: "primary", model: { providerID: "p", id: "m2" } })
    fake.callHook("context", nextRequest)
    expect(nextRequest.options).toEqual({ reasoningEffort: "low" })
    // Reading turn ends after compaction lowered the context: no fallback afterwards.
    fake.contexts.set(SESSION, 20_000)
    fake.callHook("experimental.idle", { sessionID: SESSION, background: [] })
    await tick()
    const afterRequest = { sessionID: SESSION, model: { providerID: "p", id: "m2" }, options: {} as Record<string, unknown> }
    fake.callHook("experimental.model.resolve", { sessionID: SESSION, agent: "build", kind: "primary", model: { providerID: "p", id: "m2" } })
    fake.callHook("context", afterRequest)
    expect(afterRequest.options).toEqual({})
  })

  test("noReasoningOnReading false leaves reading-turn model resolution untouched", async () => {
    const models = { p: [{ id: "m", variants: [{ id: "high" }, { id: "none" }] }] }
    const fake = createFakeCtx({ pluginOptions: { globalEnable: true, noReasoningOnReading: false }, models })
    const cleanup = await setup(fake.ctx)
    cleanups.push(cleanup)
    fake.stream!.push(createdEvent())
    await tick()
    await pushUsage(fake, 200_000)
    const handoffPath = resolveHandoffPath({
      projectNameOrPath: fake.location.project.canonical,
      sessionID: SESSION,
      cycle: 1,
      options: { incrementalHandoffs: true },
    })
    handoffFile = handoffPath
    mkdirSync(handoffDirectory(), { recursive: true })
    writeFileSync(handoffPath, "# Ownership\n", "utf8")
    fake.callHook("experimental.idle", { sessionID: SESSION, background: [] })
    fake.stream!.push({ id: "evt_comp", created: Date.now(), type: "session.compaction.ended", data: { sessionID: SESSION } })
    await tick()
    const model = { providerID: "p", id: "m", variant: "high" }
    fake.callHook("experimental.model.resolve", { sessionID: SESSION, agent: "build", kind: "primary", model })
    expect(model.variant).toBe("high")
  })

  test("cleanup aborts subscription, disposes hooks and cancels timers", async () => {
    const fake = createFakeCtx({ pluginOptions: { globalEnable: true } })
    const cleanup = await setup(fake.ctx)
    expect(fake.hooks.size).toBe(4)
    await cleanup()
    expect(fake.stream!.signal?.aborted).toBe(true)
    expect(fake.disposed.sort()).toEqual(["context", "experimental.idle", "experimental.model.resolve", "prompt"])
    expect(fake.hooks.size).toBe(0)
  })
})

/**
 * Economic Handoffer — OpenCode V2 server plugin entry point.
 *
 * Wires OpenCode events/hooks to the pure `SessionPipeline` state machine,
 * triggered by the session's current context-window usage (OpenChamber's
 * "Contexto": total tokens of the latest assistant response):
 *   context update -> limit1 watchdog / limit2 pipeline
 *   pipeline: tagged handoff write prompt -> compaction -> tagged read prompt
 *   reading turn (optional): lowest reasoning via per-request model resolve
 *
 * By default `globalEnable` is true, so every project is eligible. The plugin is
 * completely inert only when `globalEnable` is false and `projects` is empty.
 * New sessions are enrolled from their creation event;
 * sessions that already existed are attached lazily on their next usage update,
 * reading their current context without acting on the history that triggered
 * the attach.
 */
import { existsSync, statSync } from "node:fs"
import { Plugin } from "@opencode/plugin"
import {
  GLOBAL_ENABLE_STORAGE_KEY,
  normalizeLocationPath,
  ownsSession,
  projectNameFromLocation,
  SessionRegistry,
  resolveGlobalEnableState,
  shouldAttachExistingSession,
  shouldEnrollNewSession,
  type ProjectRef,
} from "./gating.ts"
import { buildPromptMetadata, readPromptMetadata, resolveHandoffPath } from "./handoff.ts"
import { isInertConfiguration, normalizeOptions, type EconomicHandoffOptions } from "./options.ts"
import {
  applyLowestVariantOverride,
  findModelInfo,
  reasoningEffortFallback,
  shouldOverrideReasoning,
  type ModelInfoLike,
} from "./reasoning.ts"
import { SessionPipeline, type HandoffFileState, type HandoffRuntimeAdapter } from "./state.ts"
import { contextUsage } from "./usage.ts"

export const PLUGIN_ID = "economic-handoffer"

const EVENT_TYPES = [
  "session.created",
  "session.deleted",
  "session.usage.updated",
  "session.idle",
  "session.inbox.cancelled",
  "session.compaction.ended",
  "session.compaction.failed",
  "session.execution.failed",
  "session.execution.interrupted",
] as const

interface RuntimeEntry {
  pipeline: SessionPipeline
  awaitingContextFallback: boolean
  /** Monotonic sequence for async context reads triggered by usage events. */
  contextSeq: number
}

interface SessionInfoLike {
  id?: string
  parentID?: string
  agent?: string
  projectID?: string
  title?: string
  location?: { directory?: string }
}

interface ContextMessageLike {
  type?: string
  tokens?: Parameters<typeof contextUsage>[0]
}

/**
 * Context-window tokens from `session.context`: the total tokens of the latest
 * assistant response, or zero when a compaction item follows the last assistant
 * (the context has been reset and OpenChamber shows no active context until the
 * next assistant reply).
 */
function contextFromMessages(messages: unknown): number | undefined {
  if (!Array.isArray(messages)) return undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as ContextMessageLike | null | undefined
    if (!message || typeof message !== "object") continue
    if (message.type === "compaction") return 0
    if (message.type === "assistant") return contextUsage(message.tokens)
  }
  return 0
}

function log(level: "info" | "warn" | "error", message: string): void {
  const line = `[${PLUGIN_ID}] ${message}`
  if (level === "error") console.error(line)
  else if (level === "warn") console.warn(line)
  else console.log(line)
}

function readHandoffFileState(path: string): HandoffFileState {
  try {
    if (!existsSync(path)) return { exists: false }
    const stat = statSync(path)
    return { exists: true, mtimeMs: stat.mtimeMs }
  } catch {
    return { exists: false }
  }
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const { options, warnings } = normalizeOptions(ctx.options as Record<string, unknown>)
    for (const warning of warnings) log("warn", `option warning: ${warning}`)

    const storage = ctx.storage
    const safeRemove = async (key: string): Promise<void> => {
      try {
        await storage.remove(key)
      } catch {
        // Storage may not exist on a fresh install; nothing to clear.
      }
    }
    const safeGet = async <T>(key: string): Promise<T | undefined> => {
      try {
        return (await storage.get(key)) as T | undefined
      } catch {
        return undefined
      }
    }
    const safeSet = async (key: string, value: unknown): Promise<void> => {
      try {
        await storage.set(key, value as never)
      } catch (error) {
        log("warn", `could not persist plugin state: ${String(error)}`)
      }
    }

    // Completely inert when disabled: no subscriptions, hooks, timers or prompts.
    // Still clear any stale globalEnable window so re-enabling starts fresh.
    if (isInertConfiguration(options)) {
      if ((ctx.options as Record<string, unknown>).globalEnable === true || !options.globalEnable) {
        await safeRemove(GLOBAL_ENABLE_STORAGE_KEY)
      }
      return () => undefined
    }

    const activatedAt = Date.now()
    let enabledSince: number | undefined
    if (options.globalEnable) {
      const stored = await safeGet<Record<string, unknown>>(GLOBAL_ENABLE_STORAGE_KEY)
      const state = resolveGlobalEnableState(stored, options, activatedAt)
      enabledSince = state.enabledSince
      const storedValid =
        stored &&
        typeof stored === "object" &&
        (stored as Record<string, unknown>).globalEnable === true &&
        (stored as Record<string, unknown>).enabledSince === enabledSince
      if (!storedValid) {
        await safeSet(GLOBAL_ENABLE_STORAGE_KEY, { globalEnable: true, enabledSince })
      }
    } else {
      await safeRemove(GLOBAL_ENABLE_STORAGE_KEY)
    }

    const registry = new SessionRegistry()
    const runtimes = new Map<string, RuntimeEntry>()
    const ignoredSessions = new Set<string>()
    const pendingAttach = new Set<string>()
    let disposed = false

    /**
     * Read the current context-window usage from the session message context.
     * Returns undefined on missing/failed reads so callers ignore the update.
     */
    const readContext = async (sessionID: string): Promise<number | undefined> => {
      try {
        const session = ctx.session as { context?: (input: { sessionID: string }) => Promise<unknown> }
        if (typeof session.context !== "function") return undefined
        return contextFromMessages(await session.context({ sessionID }))
      } catch (error) {
        log("warn", `[${sessionID}] could not read session context: ${String(error)}`)
        return undefined
      }
    }

    const instanceProject = (): ProjectRef => ({
      id: ctx.location?.project?.id,
      directory: ctx.location?.project?.directory ?? ctx.location?.directory,
      canonical: ctx.location?.project?.canonical,
    })

    const projectDisplayName = (): string => {
      const fromLocation = projectNameFromLocation(ctx.location?.project)
      if (fromLocation) return fromLocation
      const dir = ctx.location?.directory
      if (!dir) return "project"
      const parts = dir.replace(/[\\/]+$/u, "").split(/[\\/]/u)
      return parts[parts.length - 1] || "project"
    }

    const createRuntime = (sessionID: string, task: string | undefined): RuntimeEntry => {
      const adapter: HandoffRuntimeAdapter = {
        now: () => Date.now(),
        setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
        clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
        prompt: async (input) => {
          const item = (await ctx.session.prompt({
            sessionID: input.sessionID,
            text: input.text,
            delivery: input.delivery,
            metadata: input.metadata,
          } as never)) as { id?: string } | undefined
          return { id: typeof item?.id === "string" ? item.id : undefined }
        },
        compact: async (input) => {
          const item = (await ctx.session.compact({ sessionID: input.sessionID, delivery: input.delivery } as never)) as { id?: string } | undefined
          return { id: typeof item?.id === "string" ? item.id : undefined }
        },
        readContext: (id) => readContext(id),
        handoffState: readHandoffFileState,
        log: (level, message) => log(level, message),
      }
      const pipeline = new SessionPipeline(
        {
          sessionID,
          projectName: projectDisplayName(),
          options,
          task,
        },
        adapter,
      )
      return { pipeline, awaitingContextFallback: false, contextSeq: 0 }
    }

    /** Refresh context for a tracked session; stale async reads are discarded. */
    const refreshContext = async (sessionID: string, entry: RuntimeEntry, seq: number): Promise<void> => {
      const context = await readContext(sessionID)
      if (disposed || context === undefined) return
      if (runtimes.get(sessionID) !== entry || entry.contextSeq !== seq) return
      entry.pipeline.handleUsage(context)
    }

    /**
     * Attach a session that was not enrolled from a creation event. This is the
     * path for sessions that already existed when the plugin was enabled (or when
     * it restarted). It reads the current context from the API and never acts on
     * the update that triggered the attach: the pipeline records that context as
     * its baseline, and only a changed context can arm the watchdog or start a
     * handoff (a drop after attach does not fire).
     */
    const attachExistingSession = async (sessionID: string): Promise<void> => {
      if (disposed || runtimes.has(sessionID) || ignoredSessions.has(sessionID) || pendingAttach.has(sessionID)) return
      pendingAttach.add(sessionID)
      try {
        const info = (await ctx.session.get({ sessionID } as never)) as SessionInfoLike | undefined
        if (!info) return
        const project: ProjectRef = {
          id: info.projectID,
          directory: info.location?.directory,
          canonical: info.location?.directory,
        }
        const owned = ownsSession(ctx.location, {
          projectID: info.projectID,
          locationDirectory: info.location?.directory,
        })
        if (!owned || !shouldAttachExistingSession({ options, project, parentID: info.parentID, agent: info.agent })) {
          ignoredSessions.add(sessionID)
          return
        }
        if (disposed || ignoredSessions.has(sessionID) || runtimes.has(sessionID)) return
        const observed = await readContext(sessionID)
        if (observed === undefined) {
          log("warn", `[${sessionID}] could not read context while attaching; will retry on the next update`)
          return
        }
        if (disposed || ignoredSessions.has(sessionID) || runtimes.has(sessionID)) return
        const entry = createRuntime(sessionID, info.title)
        entry.pipeline.attachExistingSession(observed)
        runtimes.set(sessionID, entry)
        registry.observeCreated(sessionID, project)
        log("info", `[${sessionID}] attached existing session at context ${observed}`)
      } catch (error) {
        log("warn", `could not attach existing session ${sessionID}: ${String(error)}`)
      } finally {
        pendingAttach.delete(sessionID)
      }
    }

    // --- Event subscription -------------------------------------------------
    const abort = new AbortController()
    const handleEvent = (event: {
      type?: string
      created?: number
      data?: Record<string, any>
    }): void => {
      const type = event.type
      const data = event.data ?? {}
      if (type === "session.created") {
        const sessionID = String(data.sessionID ?? data.id ?? "")
        if (!sessionID) return
        if (runtimes.has(sessionID) || ignoredSessions.has(sessionID)) return
        const project = instanceProject()
        const sessionDirectory = data.location?.directory ?? ctx.location?.directory
        // Only the plugin instance loaded for this project acts on the session,
        // preventing duplicate pipelines when several instances subscribe.
        const ownProjectID = ctx.location?.project?.id
        if (typeof ownProjectID === "string" && ownProjectID && data.projectID && ownProjectID !== data.projectID) return
        if (!ownProjectID) {
          const ownDir = ctx.location?.directory
          if (ownDir && sessionDirectory && normalizeLocationPath(ownDir) !== normalizeLocationPath(sessionDirectory)) return
        }
        const createdAt = typeof event.created === "number" ? event.created : typeof data.time?.created === "number" ? data.time.created : undefined
        const enrolled = shouldEnrollNewSession({
          options,
          project,
          registry,
          sessionID,
          parentID: typeof data.parentID === "string" ? data.parentID : undefined,
          agent: typeof data.agent === "string" ? data.agent : undefined,
          createdAt,
          activatedAt,
          enabledSince,
        })
        if (!enrolled) return
        const entry = createRuntime(sessionID, typeof data.title === "string" ? data.title : undefined)
        runtimes.set(sessionID, entry)
        return
      }

      const sessionID = String(data.sessionID ?? data.item?.sessionID ?? "")
      if (!sessionID) return
      if (type === "session.deleted") {
        const removed = runtimes.get(sessionID)
        if (removed) removed.pipeline.handleDeleted()
        runtimes.delete(sessionID)
        registry.forget(sessionID)
        ignoredSessions.add(sessionID)
        pendingAttach.delete(sessionID)
        return
      }
      const entry = runtimes.get(sessionID)
      if (!entry) {
        // Sessions that existed before activation (or before a plugin restart)
        // are attached lazily on their next usage update, without acting on it.
        if (type === "session.usage.updated") void attachExistingSession(sessionID)
        return
      }

      switch (type) {
        case "session.usage.updated": {
          // The event payload carries cumulative session usage, not context-window
          // usage; read the latest assistant message tokens from the API instead.
          const seq = ++entry.contextSeq
          void refreshContext(sessionID, entry, seq)
          break
        }
        case "session.idle":
          entry.awaitingContextFallback = false
          entry.pipeline.handleIdle()
          break
        case "session.inbox.cancelled":
          entry.pipeline.handleInboxCancelled(typeof data.id === "string" ? data.id : typeof data.itemID === "string" ? data.itemID : undefined)
          break
        case "session.compaction.ended":
          entry.pipeline.handleCompactionEnded()
          break
        case "session.compaction.failed":
          entry.pipeline.handleCompactionFailed(data.error ?? data.reason)
          break
        case "session.execution.failed":
          entry.pipeline.handleExecutionFailed(data.error)
          break
        case "session.execution.interrupted":
          entry.pipeline.handleExecutionInterrupted()
          break
        default:
          break
      }
    }

    const pump = (async () => {
      try {
        const stream = ctx.event.subscribe({ signal: abort.signal, types: [...EVENT_TYPES] } as never)
        for await (const event of stream as AsyncIterable<{ type?: string; created?: number; data?: Record<string, any> }>) {
          if (abort.signal.aborted) break
          try {
            handleEvent(event)
          } catch (error) {
            log("warn", `event handler error (${String(event?.type)}): ${String(error)}`)
          }
        }
      } catch (error) {
        if (!abort.signal.aborted) log("warn", `event subscription ended: ${String(error)}`)
      }
    })()

    // --- Hooks --------------------------------------------------------------
    const registrations: Array<{ dispose: () => Promise<void> | void }> = []
    const registerHook = async <K extends string>(name: K, callback: (event: any) => void): Promise<void> => {
      try {
        const registration = await (ctx.session.hook as (...args: any[]) => Promise<{ dispose: () => Promise<void> | void }>)(name, callback)
        if (registration && typeof registration.dispose === "function") registrations.push(registration)
      } catch (error) {
        log("warn", `could not register hook ${name}: ${String(error)}`)
      }
    }

    // Temporary lowest reasoning for primary requests of the reading turn only.
    await registerHook("experimental.model.resolve", (event) => {
      const entry = runtimes.get(event?.sessionID)
      if (!entry || !shouldOverrideReasoning(options, entry.pipeline.isReadingTurn(), event.kind)) return
      let models: readonly ModelInfoLike[] = []
      try {
        models = ctx.model.list(event.model.providerID) as unknown as readonly ModelInfoLike[]
      } catch {
        models = []
      }
      const info = findModelInfo(models, event.model.id)
      const hasRecognizedVariants = (info?.variants?.length ?? 0) > 0
      applyLowestVariantOverride(event.model, info)
      // Provider-option fallback is considered only when the model exposes no
      // variant list at all (unknown/custom variant ids are left untouched).
      entry.awaitingContextFallback = !hasRecognizedVariants
    })

    await registerHook("context", (event) => {
      const entry = runtimes.get(event?.sessionID)
      if (!entry || !entry.awaitingContextFallback) return
      if (!shouldOverrideReasoning(options, entry.pipeline.isReadingTurn(), "primary")) return
      let models: readonly ModelInfoLike[] = []
      try {
        models = ctx.model.list(event.model.providerID) as unknown as readonly ModelInfoLike[]
      } catch {
        models = []
      }
      const info = findModelInfo(models, event.model.id)
      const effort = reasoningEffortFallback(info)
      if (!effort) {
        entry.awaitingContextFallback = false
        return
      }
      event.options.reasoningEffort = effort
      entry.awaitingContextFallback = false
    })

    await registerHook("experimental.idle", (event) => {
      const entry = runtimes.get(event?.sessionID)
      if (!entry) return
      entry.awaitingContextFallback = false
      entry.pipeline.handleIdle()
    })

    // While our pipeline owns the session, turn concurrent user prompts into
    // queued turns so they cannot be mistaken for the write/read turn or steer
    // the pipeline's tagged prompt.
    await registerHook("prompt", (draft) => {
      const entry = runtimes.get(draft?.sessionID)
      if (!entry) return
      const meta = readPromptMetadata(draft.metadata)
      if (meta) return
      if (entry.pipeline.isPipelineActive()) draft.delivery = "queue"
    })

    return async () => {
      disposed = true
      abort.abort()
      pendingAttach.clear()
      ignoredSessions.clear()
      for (const registration of registrations) {
        try {
          await registration.dispose()
        } catch {
          // Disposal is best-effort during unload.
        }
      }
      registrations.length = 0
      for (const entry of runtimes.values()) entry.pipeline.dispose()
      runtimes.clear()
      registry.clear()
      await pump.catch(() => undefined)
    }
  },
})

// Re-exported for tests and consumers that only need pure helpers.
export { resolveHandoffPath, buildPromptMetadata }
export type { EconomicHandoffOptions }

/**
 * Economic Handoffer — OpenCode V2 server plugin entry point.
 *
 * Wires OpenCode events/hooks to the pure `SessionPipeline` state machine:
 *   session usage update -> limit1 watchdog / limit2 pipeline
 *   pipeline: tagged handoff write prompt -> compaction -> tagged read prompt
 *   reading turn (optional): lowest reasoning via per-request model resolve
 *
 * The plugin is completely inert when `globalEnable` is false and `projects`
 * is empty (the defaults); when configured it only enrolls sessions created
 * after activation, so existing sessions are never retroactively touched.
 */
import { existsSync, statSync } from "node:fs"
import { Plugin } from "@opencode/plugin"
import {
  GLOBAL_ENABLE_STORAGE_KEY,
  normalizeLocationPath,
  projectNameFromLocation,
  SessionRegistry,
  resolveGlobalEnableState,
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
import { totalUsage } from "./usage.ts"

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
        readUsage: async (id) => {
          const info = (await ctx.session.get({ sessionID: id } as never)) as { tokens?: Parameters<typeof totalUsage>[0] } | undefined
          return totalUsage(info?.tokens)
        },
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
      return { pipeline, awaitingContextFallback: false }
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
      const entry = runtimes.get(sessionID)
      if (!entry) return

      switch (type) {
        case "session.deleted":
          entry.pipeline.handleDeleted()
          runtimes.delete(sessionID)
          registry.forget(sessionID)
          break
        case "session.usage.updated":
          entry.pipeline.handleUsage(totalUsage(data.tokens))
          break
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
      abort.abort()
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

/**
 * Plugin option schema, defaults and normalization.
 *
 * Options arrive untyped from the plugin host (`ctx.options`), so every value is
 * validated here. Invalid values fall back to the default and a warning is
 * recorded instead of crashing the host.
 */

export interface EconomicHandoffOptions {
  /** Use the lowest possible reasoning for the post-compaction reading turn. */
  noReasoningOnReading: boolean
  /** Soft context-window limit at which the watchdog is armed. */
  limit1: number
  /** Hard context-window limit at which the handoff pipeline runs. */
  limit2: number
  /** When true the plugin applies to every project except `projectExclusions`. */
  globalEnable: boolean
  /** Projects that are never processed (only effective when `globalEnable` is true). */
  projectExclusions: string[]
  /** Projects processed when `globalEnable` is false. */
  projects: string[]
  /** Update one handoff file per session in place instead of creating a new one per round. */
  incrementalHandoffs: boolean
  /** Allow pipelines in agent-created subagent sessions. */
  runOnSubagents: boolean
  /** Allow pipelines in child sessions using the built-in build/plan agents. */
  runOnChild: boolean
  /** Deliver pipeline prompts with steer priority instead of queueing them. */
  eagerMode: boolean
}

export const DEFAULT_OPTIONS: Readonly<EconomicHandoffOptions> = Object.freeze({
  noReasoningOnReading: false,
  limit1: 150_000,
  limit2: 200_000,
  globalEnable: true,
  projectExclusions: [],
  projects: [],
  incrementalHandoffs: true,
  runOnSubagents: false,
  runOnChild: true,
  eagerMode: false,
})

export interface NormalizedOptions {
  options: EconomicHandoffOptions
  warnings: string[]
}

function asBoolean(value: unknown, fallback: boolean, name: string, warnings: string[]): boolean {
  if (typeof value === "boolean") return value
  if (value !== undefined) warnings.push(`${name}: expected boolean, got ${typeof value}; using default ${fallback}`)
  return fallback
}

function asTokenLimit(value: unknown, fallback: number, name: string, warnings: string[]): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value)
  if (value !== undefined) warnings.push(`${name}: expected a positive number, got ${String(value)}; using default ${fallback}`)
  return fallback
}

function asStringList(value: unknown, name: string, warnings: string[]): string[] {
  if (value === undefined) return []
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return [...new Set((value as string[]).map((item) => item.trim()).filter(Boolean))]
  }
  warnings.push(`${name}: expected string[], got ${typeof value}; using []`)
  return []
}

/** Validate and normalize raw plugin options. Never throws. */
export function normalizeOptions(raw: Readonly<Record<string, unknown>> | undefined | null): NormalizedOptions {
  const input = raw ?? {}
  const warnings: string[] = []
  const limit2 = asTokenLimit(input.limit2, DEFAULT_OPTIONS.limit2, "limit2", warnings)
  let limit1 = asTokenLimit(input.limit1, DEFAULT_OPTIONS.limit1, "limit1", warnings)
  if (limit1 > limit2) {
    warnings.push(`limit1 (${limit1}) is greater than limit2 (${limit2}); clamping limit1 to limit2`)
    limit1 = limit2
  }
  const options: EconomicHandoffOptions = {
    noReasoningOnReading: asBoolean(input.noReasoningOnReading, DEFAULT_OPTIONS.noReasoningOnReading, "noReasoningOnReading", warnings),
    limit1,
    limit2,
    globalEnable: asBoolean(input.globalEnable, DEFAULT_OPTIONS.globalEnable, "globalEnable", warnings),
    projectExclusions: asStringList(input.projectExclusions, "projectExclusions", warnings),
    projects: asStringList(input.projects, "projects", warnings),
    incrementalHandoffs: asBoolean(input.incrementalHandoffs, DEFAULT_OPTIONS.incrementalHandoffs, "incrementalHandoffs", warnings),
    runOnSubagents: asBoolean(input.runOnSubagents, DEFAULT_OPTIONS.runOnSubagents, "runOnSubagents", warnings),
    runOnChild: asBoolean(input.runOnChild, DEFAULT_OPTIONS.runOnChild, "runOnChild", warnings),
    eagerMode: asBoolean(input.eagerMode, DEFAULT_OPTIONS.eagerMode, "eagerMode", warnings),
  }
  return { options, warnings }
}

/**
 * True when the effective configuration cannot activate for any session, so the
 * plugin can stay completely inert (no subscriptions, hooks or timers).
 */
export function isInertConfiguration(options: EconomicHandoffOptions): boolean {
  return !options.globalEnable && options.projects.length === 0
}

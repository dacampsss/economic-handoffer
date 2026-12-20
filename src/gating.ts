/**
 * Project gating and non-retroactive session eligibility.
 *
 * `globalEnable === false`: only projects listed in `projects` are enabled;
 * `projectExclusions` is ignored.
 * `globalEnable === true`: every project is enabled except those listed in
 * `projectExclusions`.
 */
import type { EconomicHandoffOptions } from "./options.ts"

export interface ProjectRef {
  /** Project id from OpenCode (`projectID`), when known. */
  id?: string
  /** Project root directory or canonical path, when known. */
  directory?: string
  /** Project canonical path, when known. */
  canonical?: string
}

function normalizePath(value: string): string {
  const slashed = value.trim().replace(/\\/g, "/").replace(/\/+$/, "")
  // Windows paths are case-insensitive; other platforms stay exact.
  return /^[a-zA-Z]:\//.test(slashed) || slashed.startsWith("//") ? slashed.toLowerCase() : slashed
}

function basename(value: string): string {
  const normalized = normalizePath(value)
  const index = normalized.lastIndexOf("/")
  return index >= 0 ? normalized.slice(index + 1) : normalized
}

function projectCandidates(project: ProjectRef): string[] {
  const result: string[] = []
  if (project.id) result.push(project.id.trim())
  for (const value of [project.directory, project.canonical]) {
    if (!value) continue
    result.push(normalizePath(value), basename(value))
  }
  return result.filter(Boolean)
}

/** Match a configured entry (project basename, full path or project id). */
export function matchesProjectEntry(entry: string, project: ProjectRef): boolean {
  const trimmed = entry.trim()
  if (!trimmed) return false
  const normalizedEntry = normalizePath(trimmed)
  const candidates = projectCandidates(project)
  return candidates.some((candidate) => candidate === normalizedEntry)
}

/** Whether the project is enabled by the gating options. */
export function isProjectEnabled(options: EconomicHandoffOptions, project: ProjectRef): boolean {
  if (options.globalEnable) {
    return !options.projectExclusions.some((entry) => matchesProjectEntry(entry, project))
  }
  return options.projects.some((entry) => matchesProjectEntry(entry, project))
}

export interface StoredGlobalEnableState {
  readonly globalEnable: boolean
  readonly enabledSince?: number
}

export const GLOBAL_ENABLE_STORAGE_KEY = "economic-handoff.global-enable-state"

/**
 * Decide the moment global enforcement started for this installation.
 *
 * Enabling `globalEnable` starts a fresh window: sessions created before
 * `enabledSince` are never retroactively processed. The window is persisted so
 * config/plugin reloads while global mode stays on do not move it forward.
 * Turning `globalEnable` off clears the window; re-enabling starts a new one.
 */
export function resolveGlobalEnableState(stored: unknown, options: EconomicHandoffOptions, now: number): StoredGlobalEnableState {
  if (!options.globalEnable) return { globalEnable: false }
  if (stored && typeof stored === "object") {
    const record = stored as Record<string, unknown>
    if (record.globalEnable === true && typeof record.enabledSince === "number" && Number.isFinite(record.enabledSince) && record.enabledSince >= 0) {
      return { globalEnable: true, enabledSince: record.enabledSince }
    }
  }
  return { globalEnable: true, enabledSince: now }
}

/**
 * Non-retroactive rule for globalEnable: only sessions created at or after the
 * moment global enforcement started are eligible. In explicit-project mode
 * (globalEnable false) only sessions created after this plugin instance was
 * activated are eligible (tracked by SessionRegistry + activatedAt).
 */
export function isSessionCreatedWithinWindow(
  options: EconomicHandoffOptions,
  enabledSince: number | undefined,
  createdAt: number | undefined,
): boolean {
  if (!options.globalEnable) return true
  if (enabledSince === undefined || createdAt === undefined) return false
  return createdAt >= enabledSince
}

export function normalizeLocationPath(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
}

/**
 * A plugin instance is loaded per location. Only the instance that owns the
 * session's project acts on it, which keeps multiple loaded instances (global
 * config merged into several projects) from running duplicate pipelines.
 */
export function ownsSession(
  location: { directory?: string; project?: { id?: string; directory?: string; canonical?: string } } | undefined,
  session: { projectID?: string; locationDirectory?: string },
): boolean {
  if (!location) return false
  const ownProjectID = location.project?.id
  if (typeof ownProjectID === "string" && ownProjectID && session.projectID) {
    return ownProjectID === session.projectID
  }
  const ownPaths = [location.directory, location.project?.directory, location.project?.canonical].filter((v): v is string => Boolean(v)).map(normalizeLocationPath)
  if (ownPaths.length > 0 && session.locationDirectory) {
    return ownPaths.includes(normalizeLocationPath(session.locationDirectory))
  }
  return false
}

function normalizeProjectName(value: string): string {
  return basename(value).trim().toLowerCase()
}

/** Derive the display name used in handoff filenames from a project location. */
export function projectNameFromLocation(project: { canonical?: string; directory?: string } | undefined): string {
  if (!project) return ""
  const source = project.canonical || project.directory || ""
  return normalizeProjectName(source)
}

/**
 * Tracks sessions created after the plugin was activated. Sessions that existed
 * before activation are never enrolled, which keeps the plugin non-retroactive.
 */
export class SessionRegistry {
  private readonly created = new Map<string, ProjectRef>()

  /** Record a session creation event. Returns true the first time the session is seen. */
  observeCreated(sessionID: string, project: ProjectRef): boolean {
    if (this.created.has(sessionID)) return false
    this.created.set(sessionID, project)
    return true
  }

  has(sessionID: string): boolean {
    return this.created.has(sessionID)
  }

  forget(sessionID: string): void {
    this.created.delete(sessionID)
  }

  clear(): void {
    this.created.clear()
  }
}

export interface EnrollInput {
  options: EconomicHandoffOptions
  project: ProjectRef
  registry: SessionRegistry
  sessionID: string
  parentID?: string
  /** Session creation time (ms). When provided with `activatedAt`, old sessions are rejected even if their created event is replayed. */
  createdAt?: number
  /** Plugin activation time (ms) in explicit-project mode, or `enabledSince` in global mode. */
  activatedAt?: number
  /** Persisted global-enable window start (ms) for globalEnable true. */
  enabledSince?: number
}

/** Whether a newly created session should be enrolled by this plugin. */
export function shouldEnrollNewSession(input: EnrollInput | EconomicHandoffOptions, project?: ProjectRef, registry?: SessionRegistry, sessionID?: string, parentID?: string): boolean {
  // Backwards-friendly positional form (options, project, registry, sessionID, parentID).
  const args: EnrollInput = registry && sessionID && project
    ? { options: input as EconomicHandoffOptions, project, registry, sessionID, parentID }
    : (input as EnrollInput)
  const { options } = args
  if (!isProjectEnabled(options, args.project)) return false
  // Child/subagent sessions are not enrolled: their parent owns the handoff
  // and running compaction on children would race with the parent pipeline.
  if (args.parentID) return false
  if (options.globalEnable) {
    if (args.enabledSince !== undefined || args.createdAt !== undefined) {
      if (!isSessionCreatedWithinWindow(options, args.enabledSince, args.createdAt)) return false
    }
  } else if (args.activatedAt !== undefined && args.createdAt !== undefined && args.createdAt < args.activatedAt) {
    return false
  }
  return args.registry.observeCreated(args.sessionID, args.project)
}

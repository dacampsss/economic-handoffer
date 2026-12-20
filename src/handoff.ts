/**
 * Handoff file naming and instruction text.
 *
 * Handoff files always live under `<home>/.opencode/handoff/`, outside every
 * repository, and always carry the OpenCode session id in their filename.
 */
import { homedir } from "node:os"
import { join, sep } from "node:path"
import type { EconomicHandoffOptions } from "./options.ts"

export const HANDOFF_DIR_PARTS = [".opencode", "handoff"] as const

/** Absolute handoff directory: `~/.opencode/handoff` (never inside a repo). */
export function handoffDirectory(home: string = homedir()): string {
  return join(home, ...HANDOFF_DIR_PARTS)
}

/** Sanitize a single path segment: letters, digits, dot, dash, underscore only. */
export function sanitizeSegment(value: string, fallback = "session"): string {
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
  return cleaned || fallback
}

export function projectSlug(projectNameOrPath: string | undefined): string {
  if (!projectNameOrPath) return "project"
  const trimmed = projectNameOrPath.trim().replace(/[\\/]+$/, "")
  const parts = trimmed.split(/[\\/]+/)
  const base = parts[parts.length - 1] || "project"
  return sanitizeSegment(base.toLowerCase(), "project")
}

export interface HandoffTargetInput {
  home?: string
  projectNameOrPath?: string
  sessionID: string
  /** Monotonic pipeline cycle number (1-based). */
  cycle: number
  /** Round number for non-incremental handoffs (1-based, defaults to cycle). */
  round?: number
  options: Pick<EconomicHandoffOptions, "incrementalHandoffs">
}

/** Path of the handoff file for a cycle. Incremental reuses one file per session. */
export function resolveHandoffPath(input: HandoffTargetInput): string {
  const dir = handoffDirectory(input.home)
  const slug = projectSlug(input.projectNameOrPath)
  const session = sanitizeSegment(input.sessionID)
  if (input.options.incrementalHandoffs) {
    return join(dir, `handoff-${slug}-${session}.md`)
  }
  const round = input.round ?? input.cycle
  return join(dir, `handoff-${slug}-${session}-r${round}.md`)
}

/**
 * Pick the first unused round number for a non-incremental handoff, so a
 * plugin reload cannot overwrite an earlier round's file.
 */
export function nextNewHandoffPath(
  input: Omit<HandoffTargetInput, "cycle" | "round">,
  exists: (path: string) => boolean,
  startRound = 1,
): { path: string; round: number } {
  const base: HandoffTargetInput = { ...input, options: { incrementalHandoffs: false }, cycle: startRound }
  for (let round = Math.max(1, Math.floor(startRound)); ; round++) {
    const candidate = resolveHandoffPath({ ...base, round })
    if (!exists(candidate)) return { path: candidate, round }
  }
}

export interface OwnershipHeader {
  owner_session_id: string
  task: string
  base_commit?: string
  last_commit?: string
  updated_at: string
  status: "in-progress" | "live-idle" | "done" | "abandoned"
}

function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim()
}

/** Render the required ownership header at the top of a handoff file. */
export function renderOwnershipHeader(header: OwnershipHeader): string {
  const lines = [
    "# Ownership",
    "",
    `- owner_session_id: ${oneLine(header.owner_session_id)}`,
    `- task/track: ${oneLine(header.task)}`,
  ]
  if (header.base_commit !== undefined) lines.push(`- base_commit: ${oneLine(header.base_commit)}`)
  if (header.last_commit !== undefined) lines.push(`- last_commit: ${oneLine(header.last_commit)}`)
  lines.push(`- updated_at: ${oneLine(header.updated_at)}`)
  lines.push(`- status: ${header.status}`)
  lines.push("")
  lines.push("Keep the newest state at the top. Be concise: objective, decisions, files touched, open steps, traps.")
  return lines.join("\n") + "\n"
}

export interface HandoffInstructionInput {
  handoffPath: string
  sessionID: string
  task?: string
  baseCommit?: string
  lastCommit?: string
  now?: Date
  /** Incremental mode: whether the file already exists (update in place) or is new. */
  incremental: boolean
  /** Whether the incremental handoff file already exists. Default true. */
  existing?: boolean
  /** Retry turn after the file was not found/updated. */
  retry?: boolean
}

/** Prompt text instructing the session to write/update its handoff file. */
export function buildHandoffWriteInstruction(input: HandoffInstructionInput): string {
  const now = (input.now ?? new Date()).toISOString()
  const header = renderOwnershipHeader({
    owner_session_id: input.sessionID,
    task: input.task ?? "what this session is doing",
    base_commit: input.baseCommit,
    last_commit: input.lastCommit,
    updated_at: now,
    status: "in-progress",
  })
  const action = input.incremental
    ? input.existing === false
      ? [
          "Create this session's handoff file IN PLACE at this exact absolute path (it does not exist yet):",
          input.handoffPath,
          "Only this session may write this file.",
        ]
      : [
          "Update the existing handoff file IN PLACE at this exact absolute path:",
          input.handoffPath,
          "Do not create a different handoff file. Merge with the existing content, replace stale state, and keep the newest state at the top.",
        ]
    : [
        "Create a NEW handoff file for this round at this exact absolute path:",
        input.handoffPath,
        "Do not overwrite or modify handoff files from earlier rounds.",
      ]
  const lines = [
    "[economic-handoff] Token checkpoint reached. Before anything else, write the handoff file, then end your turn.",
    ...action,
    "Use this ownership header at the top (keep the exact field names; update updated_at):",
    "```markdown",
    header.trimEnd(),
    "```",
    "Then summarize below it, newest state first: objective, decisions, completed work, active work, files touched with paths, commits/tests/logs, next exact steps, blockers/traps.",
    "Do not do any other work in this turn: only write the handoff file.",
    "After writing it, reply with a single short sentence confirming the file path; the plugin then compacts the session.",
  ]
  if (input.retry) {
    lines.push("IMPORTANT: the handoff file was not found or was not updated by your previous turn. Write it now, at the exact path above, before ending this turn.")
  }
  return lines.join("\n")
}

/** Prompt text for the post-compaction reading turn. */
export function buildHandoffReadInstruction(handoffPath: string): string {
  return [
    "[economic-handoff] The session was compacted. Read ONLY the handoff file at:",
    handoffPath,
    "Do not read any other files before it. Use it as the source of truth for state, decisions, open work and next steps, then continue the task from there.",
  ].join("\n")
}

/** Metadata tag placed on plugin-injected prompts so they can be recognized. */
export interface HandoffPromptMetadata {
  plugin: "economic-handoff"
  kind: "write" | "read"
  sessionID: string
  cycle: number
  handoffPath: string
}

export function buildPromptMetadata(input: {
  kind: "write" | "read"
  sessionID: string
  cycle: number
  handoffPath: string
}): { economicHandoff: HandoffPromptMetadata } {
  return {
    economicHandoff: {
      plugin: "economic-handoff",
      kind: input.kind,
      sessionID: input.sessionID,
      cycle: input.cycle,
      handoffPath: input.handoffPath,
    },
  }
}

/** Extract plugin prompt metadata from arbitrary message/metadata objects. */
export function readPromptMetadata(metadata: unknown): HandoffPromptMetadata | undefined {
  if (!metadata || typeof metadata !== "object") return undefined
  const candidate = (metadata as Record<string, unknown>).economicHandoff
  if (!candidate || typeof candidate !== "object") return undefined
  const value = candidate as Record<string, unknown>
  if (value.plugin !== "economic-handoff") return undefined
  if (value.kind !== "write" && value.kind !== "read") return undefined
  if (typeof value.sessionID !== "string" || typeof value.cycle !== "number" || typeof value.handoffPath !== "string") return undefined
  return candidate as HandoffPromptMetadata
}

/** True when a path points inside the handoff directory (outside repos). */
export function isHandoffPath(path: string, home: string = homedir()): boolean {
  const dir = handoffDirectory(home)
  return path.startsWith(dir.endsWith(sep) ? dir : dir + sep)
}

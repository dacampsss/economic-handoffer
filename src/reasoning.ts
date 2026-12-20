/**
 * Temporary reasoning override for the post-compaction reading turn only.
 *
 * Primary mechanism: `experimental.model.resolve` selects the lowest reasoning
 * variant offered by the active model for primary requests of the reading turn.
 * The session's persistent model selection is never changed; the override is
 * scoped to the request/turn, so later turns resolve their normal reasoning.
 *
 * Fallback: when the model exposes no recognizable lower variant but its model
 * metadata declares a supported reasoning-effort option, the `context` hook
 * sets that provider option to the lowest value for the reading turn's
 * requests. When nothing is known, reasoning is left unchanged (never send an
 * invalid provider field).
 */
import type { EconomicHandoffOptions } from "./options.ts"

/** Known variant ids ordered from least to most reasoning. */
const VARIANT_RANKS: Record<string, number> = {
  none: 0,
  off: 0,
  disabled: 0,
  minimal: 1,
  min: 1,
  low: 2,
  medium: 3,
  med: 3,
  high: 4,
  xhigh: 5,
  "extra-high": 5,
  "very-high": 5,
  max: 6,
  highest: 6,
}

export function variantRank(id: string | undefined): number | undefined {
  if (!id) return undefined
  const normalized = id.trim().toLowerCase().replace(/[\s_]+/g, "-")
  return VARIANT_RANKS[normalized]
}

/**
 * Choose the lowest recognizable reasoning variant offered by the model.
 * Returns undefined when the current variant is already at least as low as
 * every recognized offering, or when no recognized variant is available.
 */
export function pickLowestVariant(available: readonly string[] | undefined, current?: string): string | undefined {
  const candidates = (available ?? [])
    .map((id) => ({ id, rank: variantRank(id) }))
    .filter((entry): entry is { id: string; rank: number } => entry.rank !== undefined)
  if (candidates.length === 0) return undefined
  candidates.sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id))
  const lowest = candidates[0]!
  const currentRank = variantRank(current)
  if (current !== undefined && currentRank !== undefined && currentRank <= lowest.rank) return undefined
  if (current === lowest.id) return undefined
  return lowest.id
}

/** Whether the reading turn should override reasoning for this request. */
export function shouldOverrideReasoning(
  options: Pick<EconomicHandoffOptions, "noReasoningOnReading">,
  readingTurn: boolean,
  kind: string,
): boolean {
  return options.noReasoningOnReading && readingTurn && kind === "primary"
}

export interface ModelInfoLike {
  id?: string
  modelID?: string
  variants?: readonly { id: string }[]
  supportsEffortUpdates?: boolean
  reasoningField?: string
  settings?: unknown
}

/** Find the model metadata entry for a provider/model ref. */
export function findModelInfo(models: readonly ModelInfoLike[] | undefined, modelID: string): ModelInfoLike | undefined {
  return (models ?? []).find((model) => model.id === modelID || model.modelID === modelID)
}

/**
 * Lowest reasoning-effort value for a provider option fallback. Prefers the
 * least effort allowed by the model's schema; falls back to `"low"` only when
 * the model is known to accept effort updates.
 */
export function lowestEffortValue(allowed?: readonly string[]): string | undefined {
  const normalized = (allowed ?? []).map((value) => value.trim().toLowerCase())
  for (const candidate of ["none", "minimal", "low"]) {
    if (normalized.includes(candidate)) return candidate
  }
  return normalized.length === 0 ? undefined : undefined
}

function allowedEffortValues(settings: unknown): string[] | undefined {
  if (!settings || typeof settings !== "object") return undefined
  const record = settings as Record<string, unknown>
  const properties = (record.properties ?? (record as { jsonSchema?: { properties?: unknown } }).jsonSchema?.properties) as Record<string, unknown> | undefined
  if (!properties || typeof properties !== "object") return undefined
  const effort = properties.reasoningEffort as Record<string, unknown> | undefined
  if (!effort || typeof effort !== "object") return undefined
  const values = effort.enum ?? effort.anyOf ?? effort.oneOf
  if (!Array.isArray(values)) return undefined
  const result: string[] = []
  for (const entry of values) {
    if (typeof entry === "string") result.push(entry)
    else if (entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).const === "string") {
      result.push((entry as Record<string, unknown>).const as string)
    }
  }
  return result
}

/**
 * Provider-option fallback decision. Returns the `reasoningEffort` value to set
 * on the reading request, or undefined when the model metadata does not
 * document support for it.
 */
export function reasoningEffortFallback(info: ModelInfoLike | undefined): string | undefined {
  if (!info) return undefined
  const allowed = allowedEffortValues(info.settings)
  if (allowed) return lowestEffortValue(allowed) ?? (info.supportsEffortUpdates || info.reasoningField === "reasoningEffort" ? "low" : undefined)
  if (info.supportsEffortUpdates === true || info.reasoningField === "reasoningEffort") return "low"
  return undefined
}

export interface ModelRefLike {
  providerID: string
  id: string
  variant?: string
}

/**
 * Apply the variant override to a mutable model ref (model.resolve event).
 * Returns true when the variant was changed for this request only.
 */
export function applyLowestVariantOverride(model: ModelRefLike, info: ModelInfoLike | undefined): boolean {
  const lowest = pickLowestVariant(info?.variants?.map((variant) => variant.id), model.variant)
  if (!lowest) return false
  model.variant = lowest
  return true
}

import { describe, expect, test } from "bun:test"
import { DEFAULT_OPTIONS } from "../src/options.ts"
import {
  applyLowestVariantOverride,
  findModelInfo,
  lowestEffortValue,
  pickLowestVariant,
  reasoningEffortFallback,
  shouldOverrideReasoning,
  variantRank,
} from "../src/reasoning.ts"

describe("lowest reasoning variant selection", () => {
  test("recognized variants are ranked from none to max", () => {
    expect(variantRank("none")).toBe(0)
    expect(variantRank("minimal")).toBe(1)
    expect(variantRank("Low")).toBe(2)
    expect(variantRank("medium")).toBe(3)
    expect(variantRank("high")).toBe(4)
    expect(variantRank("xhigh")).toBe(5)
    expect(variantRank("max")).toBe(6)
    expect(variantRank("custom")).toBeUndefined()
    expect(variantRank(undefined)).toBeUndefined()
  })

  test("picks none over minimal over low, ignoring unknown variants", () => {
    expect(pickLowestVariant(["high", "low", "medium"], "high")).toBe("low")
    expect(pickLowestVariant(["high", "low", "medium"], "low")).toBeUndefined()
    expect(pickLowestVariant(["high", "none", "minimal", "low"], "high")).toBe("none")
    expect(pickLowestVariant(["high", "minimal", "low"], undefined)).toBe("minimal")
    expect(pickLowestVariant(["custom-a", "custom-b"], "custom-a")).toBeUndefined()
    expect(pickLowestVariant([], "high")).toBeUndefined()
    expect(pickLowestVariant(undefined, undefined)).toBeUndefined()
  })

  test("unknown current variant can be lowered to a recognized variant", () => {
    expect(pickLowestVariant(["low", "high"], "weird")).toBe("low")
  })

  test("applyLowestVariantOverride mutates only the per-request model ref", () => {
    const model = { providerID: "p", id: "m", variant: "high" }
    const info = { id: "m", variants: [{ id: "low" }, { id: "high" }] }
    expect(applyLowestVariantOverride(model, info)).toBe(true)
    expect(model).toEqual({ providerID: "p", id: "m", variant: "low" })
    // Already lowest: requesting again is a no-op.
    expect(applyLowestVariantOverride(model, info)).toBe(false)
    expect(findModelInfo([{ id: "other" }, info], "m")).toBe(info)
  })
})

describe("override scope: reading turn primary requests only", () => {
  const enabled = { ...DEFAULT_OPTIONS, noReasoningOnReading: true }
  const disabled = { ...DEFAULT_OPTIONS, noReasoningOnReading: false }

  test("only when option is true, reading turn is active and request kind is primary", () => {
    expect(shouldOverrideReasoning(enabled, true, "primary")).toBe(true)
    expect(shouldOverrideReasoning(enabled, true, "compaction")).toBe(false)
    expect(shouldOverrideReasoning(enabled, true, "title")).toBe(false)
    expect(shouldOverrideReasoning(enabled, true, "generate")).toBe(false)
    expect(shouldOverrideReasoning(enabled, false, "primary")).toBe(false)
    expect(shouldOverrideReasoning(disabled, true, "primary")).toBe(false)
  })

  test("simulated turn sequence: override applies during reading turn and is restored afterwards", () => {
    const info = { id: "m", variants: [{ id: "none" }, { id: "low" }, { id: "high" }] }
    let readingTurn = false
    const resolve = (kind: string, selectedVariant: string) => {
      const event = { providerID: "p", id: "m", variant: selectedVariant }
      if (shouldOverrideReasoning(enabled, readingTurn, kind)) applyLowestVariantOverride(event, info)
      return event
    }
    // Normal turn before compaction: unchanged.
    expect(resolve("primary", "high").variant).toBe("high")
    // Compaction request during pipeline: unchanged.
    expect(resolve("compaction", "high").variant).toBe("high")
    // Reading turn: lowered, same provider/model, persistent selection untouched.
    readingTurn = true
    const read = resolve("primary", "high")
    expect(read).toEqual({ providerID: "p", id: "m", variant: "none" })
    // Reading turn ends; next user turn resolves normally again.
    readingTurn = false
    expect(resolve("primary", "high").variant).toBe("high")
  })
})

describe("provider-option fallback", () => {
  test("lowest effort allowed by schema prefers none, minimal, low", () => {
    expect(lowestEffortValue(["low", "minimal", "none"])).toBe("none")
    expect(lowestEffortValue(["low", "minimal"])).toBe("minimal")
    expect(lowestEffortValue(["low", "medium"])).toBe("low")
    expect(lowestEffortValue(["medium", "high"])).toBeUndefined()
    expect(lowestEffortValue(undefined)).toBeUndefined()
  })

  test("fallback only when model metadata documents effort support", () => {
    expect(reasoningEffortFallback(undefined)).toBeUndefined()
    expect(reasoningEffortFallback({ id: "m" })).toBeUndefined()
    expect(reasoningEffortFallback({ id: "m", supportsEffortUpdates: true })).toBe("low")
    expect(reasoningEffortFallback({ id: "m", reasoningField: "reasoningEffort" })).toBe("low")
    expect(
      reasoningEffortFallback({
        id: "m",
        settings: { jsonSchema: { properties: { reasoningEffort: { enum: ["none", "low", "high"] } } } },
      }),
    ).toBe("none")
    expect(
      reasoningEffortFallback({
        id: "m",
        settings: { properties: { reasoningEffort: { enum: ["medium", "high"] } } },
      }),
    ).toBeUndefined()
  })
})

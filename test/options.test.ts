import { describe, expect, test } from "bun:test"
import { DEFAULT_OPTIONS, isInertConfiguration, normalizeOptions } from "../src/options.ts"

describe("options defaults", () => {
  test("exact default values when no options are passed", () => {
    const { options, warnings } = normalizeOptions(undefined)
    expect(warnings).toEqual([])
    expect(options).toEqual({
      noReasoningOnReading: false,
      limit1: 150000,
      limit2: 200000,
      globalEnable: true,
      projectExclusions: [],
      projects: [],
      incrementalHandoffs: true,
      runOnSubagents: false,
      runOnChild: true,
      eagerMode: false,
    })
    expect(options).toEqual(DEFAULT_OPTIONS)
  })

  test("defaults are active (globalEnable true, empty projects)", () => {
    const { options } = normalizeOptions({})
    expect(options.globalEnable).toBe(true)
    expect(isInertConfiguration(options)).toBe(false)
  })

  test("invalid option values fall back to defaults with warnings", () => {
    const { options, warnings } = normalizeOptions({
      noReasoningOnReading: "yes",
      limit1: -5,
      limit2: "lots",
      globalEnable: 1,
      projects: "repo",
      projectExclusions: [1, 2],
      incrementalHandoffs: null,
      runOnSubagents: "yes",
      runOnChild: null,
      eagerMode: 1,
    })
    expect(options).toEqual(DEFAULT_OPTIONS)
    expect(warnings.length).toBe(10)
  })

  test("limit1 above limit2 is clamped to limit2", () => {
    const { options, warnings } = normalizeOptions({ limit1: 250000, limit2: 200000 })
    expect(options.limit1).toBe(200000)
    expect(options.limit2).toBe(200000)
    expect(warnings.some((w) => w.includes("clamping limit1"))).toBe(true)
  })

  test("valid custom values are kept and string lists trimmed/deduplicated", () => {
    const { options, warnings } = normalizeOptions({
      noReasoningOnReading: true,
      limit1: 1000.9,
      limit2: 1200.5,
      globalEnable: true,
      projects: [" app ", "app", "other"],
      projectExclusions: ["secret"],
      incrementalHandoffs: false,
      runOnSubagents: true,
      runOnChild: false,
      eagerMode: true,
    })
    expect(warnings).toEqual([])
    expect(options).toEqual({
      noReasoningOnReading: true,
      limit1: 1000,
      limit2: 1200,
      globalEnable: true,
      projects: ["app", "other"],
      projectExclusions: ["secret"],
      incrementalHandoffs: false,
      runOnSubagents: true,
      runOnChild: false,
      eagerMode: true,
    })
  })

  test("isInertConfiguration only true when global is false and projects is empty", () => {
    expect(isInertConfiguration({ ...DEFAULT_OPTIONS })).toBe(false)
    expect(isInertConfiguration({ ...DEFAULT_OPTIONS, globalEnable: false })).toBe(true)
    expect(isInertConfiguration({ ...DEFAULT_OPTIONS, globalEnable: false, projects: ["a"] })).toBe(false)
  })
})

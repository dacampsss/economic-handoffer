import { describe, expect, test } from "bun:test"
import { homedir } from "node:os"
import { isAbsolute } from "node:path"
import {
  buildHandoffReadInstruction,
  buildHandoffWriteInstruction,
  buildPromptMetadata,
  handoffDirectory,
  isHandoffPath,
  nextNewHandoffPath,
  projectSlug,
  readPromptMetadata,
  renderOwnershipHeader,
  resolveHandoffPath,
  sanitizeSegment,
} from "../src/handoff.ts"

const HOME = "C:\\Users\\example"
const SESSION = "ses_d6e61bf96ffeary28fipWM4Y41"

describe("handoff location and naming", () => {
  test("handoff directory is under home/.opencode/handoff, outside any repo", () => {
    const dir = handoffDirectory(HOME)
    expect(dir).toBe("C:\\Users\\example\\.opencode\\handoff")
    expect(isHandoffPath(resolveHandoffPath({ home: HOME, projectNameOrPath: "C:\\Users\\example\\git\\economic-handoffer", sessionID: SESSION, cycle: 1, options: { incrementalHandoffs: true } }), HOME)).toBe(true)
    expect(isHandoffPath("C:\\Users\\example\\git\\economic-handoffer\\handoff.md", HOME)).toBe(false)
  })

  test("default home resolves to the real user home, never the repo", () => {
    expect(handoffDirectory()).toBe(handoffDirectory(homedir()))
    expect(isAbsolute(handoffDirectory(HOME))).toBe(true)
  })

  test("filename includes the session id and project slug", () => {
    const path = resolveHandoffPath({
      home: HOME,
      projectNameOrPath: "C:\\Users\\example\\git\\economic-handoffer",
      sessionID: SESSION,
      cycle: 1,
      options: { incrementalHandoffs: true },
    })
    expect(path).toBe(`C:\\Users\\example\\.opencode\\handoff\\handoff-economic-handoffer-${SESSION}.md`)
    expect(path).toContain(SESSION)
  })

  test("incremental mode reuses the exact same path across rounds", () => {
    const base = { home: HOME, projectNameOrPath: "/repo/my project", sessionID: SESSION, options: { incrementalHandoffs: true } }
    expect(resolveHandoffPath({ ...base, cycle: 1 })).toBe(resolveHandoffPath({ ...base, cycle: 7 }))
  })

  test("non-incremental mode creates a distinct per-round path with the session id", () => {
    const base = { home: HOME, projectNameOrPath: "/repo/my project", sessionID: SESSION, options: { incrementalHandoffs: false } }
    const r1 = resolveHandoffPath({ ...base, cycle: 1 })
    const r2 = resolveHandoffPath({ ...base, cycle: 2 })
    expect(r1).not.toBe(r2)
    expect(r1).toContain(SESSION)
    expect(r2).toContain(SESSION)
    expect(r1.endsWith("-r1.md")).toBe(true)
    expect(r2.endsWith("-r2.md")).toBe(true)
  })

  test("nextNewHandoffPath skips rounds whose file already exists", () => {
    const base = { home: HOME, projectNameOrPath: "/repo/app", sessionID: SESSION, options: { incrementalHandoffs: false as const } }
    const taken = new Set([resolveHandoffPath({ ...base, cycle: 1 }), resolveHandoffPath({ ...base, cycle: 2 })])
    const next = nextNewHandoffPath(base, (path) => taken.has(path))
    expect(next.round).toBe(3)
    expect(next.path).toContain(SESSION)
    expect(next.path.endsWith("-r3.md")).toBe(true)
  })

  test("path segments are sanitized", () => {
    expect(sanitizeSegment("a b/c:d*?")).toBe("a-b-c-d")
    expect(sanitizeSegment("...")).toBe("...")
    expect(sanitizeSegment("///")).toBe("session")
    expect(projectSlug("C:\\repo\\My Project")).toBe("my-project")
    expect(projectSlug(undefined)).toBe("project")
  })
})

describe("ownership header and instructions", () => {
  test("header has all ownership fields", () => {
    const header = renderOwnershipHeader({
      owner_session_id: SESSION,
      task: "line1\nline2",
      base_commit: "abc123",
      last_commit: "def456",
      updated_at: "2026-12-20T00:00:00.000Z",
      status: "in-progress",
    })
    expect(header).toContain(`- owner_session_id: ${SESSION}`)
    expect(header).toContain("- task/track: line1 line2")
    expect(header).toContain("- base_commit: abc123")
    expect(header).toContain("- last_commit: def456")
    expect(header).toContain("- updated_at: 2026-12-20T00:00:00.000Z")
    expect(header).toContain("- status: in-progress")
  })

  test("incremental write instruction says update in place at the same path", () => {
    const path = "C:\\Users\\example\\.opencode\\handoff\\handoff-app-ses_1.md"
    const text = buildHandoffWriteInstruction({
      handoffPath: path,
      sessionID: "ses_1",
      task: "demo",
      baseCommit: "base1",
      lastCommit: "last1",
      now: new Date("2026-12-20T01:02:03.000Z"),
      incremental: true,
    })
    expect(text).toContain(path)
    expect(text).toContain("IN PLACE")
    expect(text).toContain("Do not create a different handoff file")
    expect(text).toContain("owner_session_id: ses_1")
    expect(text).toContain("base_commit: base1")
    expect(text).toContain("last_commit: last1")
    expect(text).toContain("updated_at: 2026-12-20T01:02:03.000Z")
    expect(text).not.toContain("Create a NEW handoff file")
  })

  test("incremental write instruction for a missing file says create, not update", () => {
    const path = "C:\\h\\handoff-app-ses_1.md"
    const text = buildHandoffWriteInstruction({
      handoffPath: path,
      sessionID: "ses_1",
      incremental: true,
      existing: false,
      retry: true,
      now: new Date("2026-12-20T00:00:00.000Z"),
    })
    expect(text).toContain("Create this session's handoff file IN PLACE")
    expect(text).toContain("was not found or was not updated")
  })

  test("non-incremental write instruction asks for a new per-round file", () => {
    const path = "C:\\Users\\example\\.opencode\\handoff\\handoff-app-ses_1-r2.md"
    const text = buildHandoffWriteInstruction({
      handoffPath: path,
      sessionID: "ses_1",
      now: new Date("2026-12-20T00:00:00.000Z"),
      incremental: false,
    })
    expect(text).toContain(path)
    expect(text).toContain("NEW handoff file")
    expect(text).toContain("Do not overwrite")
    expect(text).not.toContain("IN PLACE")
  })

  test("read instruction tells the session to read only the handoff path", () => {
    const path = "C:\\Users\\example\\.opencode\\handoff\\handoff-app-ses_1.md"
    const text = buildHandoffReadInstruction(path)
    expect(text).toContain("Read ONLY the handoff file at:")
    expect(text).toContain(path)
    expect(text).toContain("Do not read any other files before it")
  })

  test("prompt metadata round-trips and rejects foreign metadata", () => {
    const meta = buildPromptMetadata({ kind: "read", sessionID: "ses_1", cycle: 2, handoffPath: "C:\\h\\a.md" })
    expect(readPromptMetadata(meta)).toEqual({
      plugin: "economic-handoff",
      kind: "read",
      sessionID: "ses_1",
      cycle: 2,
      handoffPath: "C:\\h\\a.md",
    })
    expect(readPromptMetadata(undefined)).toBeUndefined()
    expect(readPromptMetadata({ other: true })).toBeUndefined()
    expect(readPromptMetadata({ economicHandoff: { plugin: "x", kind: "read", sessionID: "s", cycle: 1, handoffPath: "p" } })).toBeUndefined()
  })
})

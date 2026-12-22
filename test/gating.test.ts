import { describe, expect, test } from "bun:test"
import { DEFAULT_OPTIONS, type EconomicHandoffOptions } from "../src/options.ts"
import {
  isProjectEnabled,
  isSessionCreatedWithinWindow,
  matchesProjectEntry,
  ownsSession,
  projectNameFromLocation,
  resolveGlobalEnableState,
  SessionRegistry,
  shouldAttachExistingSession,
  shouldEnrollNewSession,
} from "../src/gating.ts"

const winProject = { id: "proj_abc", directory: "C:\\Users\\example\\git\\economic-handoffer", canonical: "C:/Users/example/git/economic-handoffer" }

/**
 * Gating matrix baseline: tests start from projects mode (`globalEnable: false`)
 * and pass `globalEnable: true` explicitly where global mode is under test.
 */
function opts(overrides: Partial<EconomicHandoffOptions>): EconomicHandoffOptions {
  return { ...DEFAULT_OPTIONS, globalEnable: false, ...overrides }
}

describe("gating matrix", () => {
  test("globalEnable false + empty projects -> disabled", () => {
    expect(isProjectEnabled(opts({}), winProject)).toBe(false)
    expect(isProjectEnabled(opts({ projectExclusions: ["economic-handoffer"] }), winProject)).toBe(false)
  })

  test("globalEnable false + matching projects -> enabled", () => {
    expect(isProjectEnabled(opts({ projects: ["economic-handoffer"] }), winProject)).toBe(true)
    expect(isProjectEnabled(opts({ projects: ["C:\\Users\\example\\git\\economic-handoffer"] }), winProject)).toBe(true)
    expect(isProjectEnabled(opts({ projects: ["C:/Users/EXAMPLE/git/economic-handoffer"] }), winProject)).toBe(true)
    expect(isProjectEnabled(opts({ projects: ["proj_abc"] }), winProject)).toBe(true)
  })

  test("globalEnable false + non-matching projects -> disabled", () => {
    expect(isProjectEnabled(opts({ projects: ["Optiscaler-EasyInstall"] }), winProject)).toBe(false)
  })

  test("globalEnable false ignores projectExclusions", () => {
    const options = opts({ projects: ["economic-handoffer"], projectExclusions: ["economic-handoffer", "C:\\Users\\example\\git\\economic-handoffer"] })
    expect(isProjectEnabled(options, winProject)).toBe(true)
  })

  test("globalEnable true enables any project without exclusions", () => {
    expect(isProjectEnabled(opts({ globalEnable: true }), winProject)).toBe(true)
  })

  test("globalEnable true disables excluded projects by name, path or id", () => {
    for (const entry of ["economic-handoffer", "C:\\Users\\example\\git\\economic-handoffer", "C:/Users/example/git/economic-handoffer/", "proj_abc"]) {
      expect(isProjectEnabled(opts({ globalEnable: true, projectExclusions: [entry] }), winProject)).toBe(false)
    }
  })

  test("globalEnable true ignores projects list", () => {
    const options = opts({ globalEnable: true, projects: ["something-else"] })
    expect(isProjectEnabled(options, winProject)).toBe(true)
  })

  test("empty project entries never match", () => {
    expect(matchesProjectEntry("  ", winProject)).toBe(false)
    expect(matchesProjectEntry("economic-handoffer", {})).toBe(false)
  })

  test("non-Windows paths are compared exactly", () => {
    const project = { directory: "/home/dev/app" }
    expect(isProjectEnabled(opts({ projects: ["app"] }), project)).toBe(true)
    expect(isProjectEnabled(opts({ projects: ["/home/dev/APP"] }), project)).toBe(false)
  })
})

describe("creation enrollment and lazy attach", () => {
  test("sessions existing before activation are attached lazily; new sessions enroll at creation", () => {
    const options = opts({ projects: ["economic-handoffer"] })
    const registry = new SessionRegistry()
    // Existing session ids were never observed through session.created.
    expect(registry.has("ses_old")).toBe(false)
    expect(shouldAttachExistingSession({ options, project: winProject })).toBe(true)
    expect(shouldEnrollNewSession(options, winProject, registry, "ses_new")).toBe(true)
    expect(registry.has("ses_new")).toBe(true)
    expect(registry.has("ses_old")).toBe(false)
  })

  test("lazy attach follows project and child-session gating", () => {
    expect(shouldAttachExistingSession({ options: opts({ projects: ["economic-handoffer"] }), project: winProject })).toBe(true)
    expect(shouldAttachExistingSession({ options: opts({ projects: ["other"] }), project: winProject })).toBe(false)
    expect(
      shouldAttachExistingSession({
        options: opts({ globalEnable: true, projectExclusions: ["economic-handoffer"] }),
        project: winProject,
      }),
    ).toBe(false)
    expect(shouldAttachExistingSession({ options: opts({ globalEnable: true }), project: winProject })).toBe(true)
    expect(shouldAttachExistingSession({
      options: opts({ projects: ["economic-handoffer"] }), project: winProject,
      parentID: "ses_parent", agent: "build",
    })).toBe(true)
    expect(shouldAttachExistingSession({
      options: opts({ projects: ["economic-handoffer"] }), project: winProject,
      parentID: "ses_parent", agent: "researcher",
    })).toBe(false)
    expect(shouldAttachExistingSession({
      options: opts({ projects: ["economic-handoffer"], runOnSubagents: true }), project: winProject,
      parentID: "ses_parent", agent: "researcher",
    })).toBe(true)
  })

  test("duplicate created events do not enroll twice", () => {
    const options = opts({ globalEnable: true })
    const registry = new SessionRegistry()
    expect(shouldEnrollNewSession(options, winProject, registry, "ses_1")).toBe(true)
    expect(shouldEnrollNewSession(options, winProject, registry, "ses_1")).toBe(false)
  })

  test("disabled projects and disallowed child sessions are not enrolled", () => {
    const registry = new SessionRegistry()
    const disabled = opts({ projects: ["other"] })
    expect(shouldEnrollNewSession(disabled, winProject, registry, "ses_2")).toBe(false)
    expect(registry.has("ses_2")).toBe(false)

    const enabled = opts({ globalEnable: true })
    expect(shouldEnrollNewSession({ options: enabled, project: winProject, registry, sessionID: "ses_3", parentID: "ses_parent", agent: "researcher" })).toBe(false)
    expect(registry.has("ses_3")).toBe(false)
    expect(shouldEnrollNewSession({ options: enabled, project: winProject, registry, sessionID: "ses_child", parentID: "ses_parent", agent: "build" })).toBe(true)
    expect(shouldEnrollNewSession(enabled, winProject, registry, "ses_parent")).toBe(true)
  })

  test("replayed creation events for sessions created before activation are rejected", () => {
    const registry = new SessionRegistry()
    const options = opts({ globalEnable: true })
    expect(
      shouldEnrollNewSession({
        options,
        project: winProject,
        registry,
        sessionID: "ses_old",
        createdAt: 1000,
        enabledSince: 5000,
      }),
    ).toBe(false)
    expect(registry.has("ses_old")).toBe(false)
    expect(
      shouldEnrollNewSession({
        options,
        project: winProject,
        registry,
        sessionID: "ses_new",
        createdAt: 5000,
        enabledSince: 5000,
      }),
    ).toBe(true)
  })

  test("project mode rejects sessions created before plugin activation", () => {
    const registry = new SessionRegistry()
    const options = opts({ projects: ["economic-handoffer"] })
    expect(shouldEnrollNewSession({ options, project: winProject, registry, sessionID: "ses_a", createdAt: 100, activatedAt: 500 })).toBe(false)
    expect(shouldEnrollNewSession({ options, project: winProject, registry, sessionID: "ses_b", createdAt: 600, activatedAt: 500 })).toBe(true)
    expect(registry.has("ses_a")).toBe(false)
    expect(registry.has("ses_b")).toBe(true)
  })

  test("forget removes a session so a later creation is enrolled again", () => {
    const registry = new SessionRegistry()
    const options = opts({ globalEnable: true })
    expect(shouldEnrollNewSession(options, winProject, registry, "ses_4")).toBe(true)
    registry.forget("ses_4")
    expect(shouldEnrollNewSession(options, winProject, registry, "ses_4")).toBe(true)
  })
})

describe("global enable window", () => {
  test("persists enabledSince while global mode stays on and resets when re-enabled", () => {
    const on = opts({ globalEnable: true })
    const first = resolveGlobalEnableState(undefined, on, 1000)
    expect(first).toEqual({ globalEnable: true, enabledSince: 1000 })
    expect(resolveGlobalEnableState(first, on, 9000)).toEqual({ globalEnable: true, enabledSince: 1000 })
    expect(resolveGlobalEnableState(first, opts({ globalEnable: false }), 9000)).toEqual({ globalEnable: false })
    expect(resolveGlobalEnableState(undefined, on, 12000)).toEqual({ globalEnable: true, enabledSince: 12000 })
  })

  test("window check only applies when globalEnable is true", () => {
    expect(isSessionCreatedWithinWindow(opts({}), undefined, undefined)).toBe(true)
    expect(isSessionCreatedWithinWindow(opts({ globalEnable: true }), undefined, 100)).toBe(false)
    expect(isSessionCreatedWithinWindow(opts({ globalEnable: true }), 500, undefined)).toBe(false)
    expect(isSessionCreatedWithinWindow(opts({ globalEnable: true }), 500, 499)).toBe(false)
    expect(isSessionCreatedWithinWindow(opts({ globalEnable: true }), 500, 500)).toBe(true)
  })
})

describe("session ownership across plugin instances", () => {
  const location = { directory: "C:\\Users\\example\\git\\economic-handoffer", project: { id: "proj_abc", directory: "C:\\Users\\example\\git\\economic-handoffer" } }

  test("instance owns sessions with the same project id", () => {
    expect(ownsSession(location, { projectID: "proj_abc", locationDirectory: "C:\\anywhere" })).toBe(true)
    expect(ownsSession(location, { projectID: "proj_other", locationDirectory: "C:\\Users\\example\\git\\economic-handoffer" })).toBe(false)
  })

  test("falls back to normalized directory when no project ids", () => {
    const loc = { directory: "C:\\Users\\example\\git\\economic-handoffer" }
    expect(ownsSession(loc, { locationDirectory: "C:/Users/example/git/economic-handoffer/" })).toBe(true)
    expect(ownsSession(loc, { locationDirectory: "C:\\Users\\example\\git\\other" })).toBe(false)
    expect(ownsSession(undefined, { locationDirectory: "C:\\x" })).toBe(false)
  })

  test("derives project display name from location", () => {
    expect(projectNameFromLocation(winProject)).toBe("economic-handoffer")
    expect(projectNameFromLocation({ directory: "C:\\repo\\My-App\\" })).toBe("my-app")
    expect(projectNameFromLocation(undefined)).toBe("")
  })
})

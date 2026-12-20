import { describe, expect, test } from "bun:test"
import { DEFAULT_OPTIONS } from "../src/options.ts"
import {
  classifyUsage,
  cycleThresholds,
  LimitWatchdog,
  reduceWatchdog,
  totalUsage,
  type WatchdogState,
  type WatchdogTimerApi,
} from "../src/usage.ts"

describe("token usage", () => {
  test("total is input + output, ignoring reasoning and cache", () => {
    expect(totalUsage({ input: 100, output: 50, reasoning: 999, cache: { read: 5000, write: 7000 } })).toBe(150)
  })

  test("missing or invalid values count as zero", () => {
    expect(totalUsage(undefined)).toBe(0)
    expect(totalUsage({ input: -3, output: Number.NaN })).toBe(0)
  })

  test("cycle thresholds are relative to cycle floor", () => {
    expect(cycleThresholds(DEFAULT_OPTIONS, 0)).toEqual({ warnAt: 150000, compactAt: 200000 })
    expect(cycleThresholds(DEFAULT_OPTIONS, 200000)).toEqual({ warnAt: 350000, compactAt: 400000 })
  })

  test("classifyUsage boundaries", () => {
    const t = { warnAt: 150, compactAt: 200 }
    expect(classifyUsage(149, t)).toBe("below")
    expect(classifyUsage(150, t)).toBe("watchdog")
    expect(classifyUsage(199, t)).toBe("watchdog")
    expect(classifyUsage(200, t)).toBe("pipeline")
  })
})

describe("watchdog reducer", () => {
  const t = { warnAt: 150, compactAt: 200 }

  test("arms at limit1, does not re-emit while armed, fires at limit2", () => {
    let state: WatchdogState = { zone: "below", armed: false }
    let r = reduceWatchdog(state, 150, t)
    expect(r.event).toEqual({ type: "arm", usage: 150, warnAt: 150, compactAt: 200 })
    state = r.state
    expect(state.armed).toBe(true)

    r = reduceWatchdog(state, 180, t)
    expect(r.event.type).toBe("noop")
    state = r.state
    expect(state.armed).toBe(true)

    r = reduceWatchdog(state, 200, t)
    expect(r.event).toEqual({ type: "fire", usage: 200 })
    expect(r.state.armed).toBe(false)
  })

  test("fires directly when usage jumps straight to limit2", () => {
    const r = reduceWatchdog({ zone: "below", armed: false }, 250, t)
    expect(r.event).toEqual({ type: "fire", usage: 250 })
  })

  test("cancels when usage drops below limit1 while armed", () => {
    const r = reduceWatchdog({ zone: "watchdog", armed: true }, 120, t)
    expect(r.event).toEqual({ type: "cancel", usage: 120, reason: "below-limit1" })
    expect(r.state).toEqual({ zone: "below", armed: false })
  })

  test("stays quiet below limit1 when not armed", () => {
    expect(reduceWatchdog({ zone: "below", armed: false }, 10, t).event.type).toBe("noop")
  })
})

function fakeTimers() {
  let id = 0
  const pending = new Map<number, () => void>()
  const api: WatchdogTimerApi = {
    setTimeout(fn) {
      const handle = ++id
      pending.set(handle, fn)
      return handle
    },
    clearTimeout(handle) {
      pending.delete(handle as number)
    },
  }
  return {
    api,
    pending,
    tick() {
      const due = [...pending.values()]
      pending.clear()
      for (const fn of due) fn()
    },
  }
}

describe("LimitWatchdog side effects", () => {
  const thresholds = () => ({ warnAt: 150, compactAt: 200 })

  test("arms a bounded timer, fires once at limit2 and cancels timer", () => {
    const timers = fakeTimers()
    const events: string[] = []
    const fired: number[] = []
    const wd = new LimitWatchdog(
      thresholds,
      {
        onArm: () => events.push("arm"),
        onTick: () => events.push("tick"),
        onFire: (i) => fired.push(i.usage),
        onCancel: (i) => events.push("cancel:" + i.reason),
      },
      timers.api,
      1000,
    )
    wd.update(150)
    expect(events).toEqual(["arm"])
    expect(wd.isArmed).toBe(true)
    expect(timers.pending.size).toBe(1)

    timers.tick()
    expect(events).toEqual(["arm", "tick"])
    expect(timers.pending.size).toBe(1)

    wd.update(199)
    expect(events).toEqual(["arm", "tick"])
    expect(fired).toEqual([])

    wd.update(200)
    expect(fired).toEqual([200])
    expect(wd.isArmed).toBe(false)
    expect(timers.pending.size).toBe(0)

    wd.update(900)
    // No duplicate fire while usage remains in the pipeline zone.
    expect(fired).toEqual([200])
  })

  test("cancels watchdog when usage drops below limit1", () => {
    const timers = fakeTimers()
    const events: string[] = []
    const wd = new LimitWatchdog(
      thresholds,
      {
        onTick: () => events.push("tick"),
        onFire: () => events.push("fire"),
        onCancel: (i) => events.push("cancel:" + i.reason),
      },
      timers.api,
      1000,
    )
    wd.update(160)
    expect(timers.pending.size).toBe(1)
    wd.update(100)
    expect(events).toEqual(["cancel:below-limit1"])
    expect(wd.isArmed).toBe(false)
    expect(timers.pending.size).toBe(0)
  })

  test("cancel(session-removed) clears timer; disposed ignores later updates", () => {
    const timers = fakeTimers()
    const events: string[] = []
    const wd = new LimitWatchdog(
      thresholds,
      {
        onTick: () => events.push("tick"),
        onFire: () => events.push("fire"),
        onCancel: (i) => events.push("cancel:" + i.reason),
      },
      timers.api,
      1000,
    )
    wd.update(160)
    wd.cancel("session-removed")
    expect(events).toEqual(["cancel:session-removed"])
    expect(timers.pending.size).toBe(0)

    wd.update(160)
    wd.cancel("disposed")
    wd.update(250)
    expect(events).toEqual(["cancel:session-removed", "cancel:disposed"])
  })

  test("re-arms for next cycle with raised thresholds", () => {
    const timers = fakeTimers()
    let floor = 0
    const fired: number[] = []
    const wd = new LimitWatchdog(
      () => cycleThresholds(DEFAULT_OPTIONS, floor),
      {
        onFire: (i) => {
          fired.push(i.usage)
          floor = i.usage
        },
      },
      timers.api,
      1000,
    )
    wd.update(200000)
    expect(fired).toEqual([200000])
    wd.update(349999)
    expect(wd.isArmed).toBe(false)
    wd.update(350000)
    expect(wd.isArmed).toBe(true)
    wd.update(399999)
    expect(fired).toEqual([200000])
    wd.update(400000)
    expect(fired).toEqual([200000, 400000])
  })
})

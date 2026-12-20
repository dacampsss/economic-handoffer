# Economic Handoffer

OpenCode V2 server plugin that automates the token-economy handoff pipeline:

1. watch cumulative token usage of a session;
2. at the soft limit, arm a bounded watchdog; at the hard limit, inject a prompt
   that asks the session to write or update its handoff file;
3. compact the session;
4. inject a short "read only the handoff file and continue" turn, optionally with
   the lowest reasoning level available for the model.

The handoff file lives outside every repository, under
`<home>/.opencode/handoff/`, and carries the OpenCode session id in its name plus an
ownership header, so a compacted session (or a different process) can resume from it
without rereading the repository.

**Status:** `0.1.0-alpha2` (early alpha). Unit and integration tests are deterministic and
run without OpenCode; live end-to-end behavior in a real OpenCode service is documented
as unverified where noted below.

- Package: `opencode-economic-handoffer`
- Plugin id: `economic-handoff`
- Entry point: `src/index.ts`

## Requirements

- OpenCode V2 with `@opencode/plugin` `2.5.1`.
- Bun (tests use `bun test`).

## Install and configure

The plugin is a local package. Register it in the global OpenCode config
(`~/.config/opencode/opencode.json` on Windows:
`C:\Users\example\.config\opencode\opencode.json`) using the object plugin form:

```json
{
  "plugins": [
    "C:\\Users\\example\\.config\\openchamber\\plugins\\openchamber",
    {
      "package": "C:\\Users\\example\\git\\economic-handoffer",
      "options": {
        "noReasoningOnReading": false,
        "limit1": 150000,
        "limit2": 200000,
        "globalEnable": false,
        "projectExclusions": [],
        "projects": [],
        "incrementalHandoffs": true
      }
    }
  ]
}
```

Keep every other top-level field (for example `compaction` and `websearch`) and the
existing `openchamber` plugin string. OpenCode reloads configuration live; no service
restart is required and the plugin never restarts or kills OpenCode/OpenChamber.

With the defaults above the plugin is **completely inert**: `globalEnable` is false and
`projects` is empty, so it registers no event subscription, no hook and no timer, and it
clears any stale global-enable marker.

## Options

All options are optional; invalid values fall back to the default and produce a warning
instead of failing the host.

| Option | Type | Default | Effect |
| --- | --- | --- | --- |
| `noReasoningOnReading` | `boolean` | `false` | When true, the post-compaction reading turn runs with the lowest reasoning level the model exposes (see below). Restored automatically afterwards. Default is off because rereading a handoff is a correctness-sensitive step and not every provider accepts a per-request reasoning override. |
| `limit1` | `number` | `150000` | Soft limit in cumulative `tokens.input + tokens.output` (cache reads/writes and reasoning tokens are reported separately and excluded). Arming the watchdog starts periodic rechecks. |
| `limit2` | `number` | `200000` | Hard limit in the same cumulative metric. Crossing it starts the handoff pipeline. Must be `>= limit1` (otherwise `limit1` is clamped). |
| `globalEnable` | `boolean` | `false` | When true, every project is eligible except `projectExclusions`. New sessions are enrolled from their creation event after the plugin starts with this value; sessions that already existed are attached lazily on their next usage update, without acting on the usage that triggered the attach. |
| `projectExclusions` | `string[]` | `[]` | Projects never processed. Only effective when `globalEnable` is true. Entries may be a project id, a full directory path or a directory basename; matching is case-insensitive on Windows. |
| `projects` | `string[]` | `[]` | Projects processed when `globalEnable` is false. Same matching rules as `projectExclusions`. Ignored when `globalEnable` is true. |
| `incrementalHandoffs` | `boolean` | `true` | `true`: one handoff file per session, updated in place (newest state first). `false`: a new file per cycle (`...-r1.md`, `...-r2.md`, ...), never overwriting an existing round. |

Gating is evaluated when a session is first seen: at creation for new sessions, and on the
first usage update for sessions that already existed. Changing options later does not
replay actions for sessions already enrolled or ignored; a plugin reload re-evaluates
sessions that have not been attached yet.

## How it works

### State machine

```text
idle
  | usage >= limit1            (limit1 watchdog armed, periodic recheck)
  v
armed -- usage < limit1 --> cancelled
  |
  | usage >= limit2
  v
writing  -- prompt failed/retried --> backoff --> writing
  | handoff file verified fresh (or write retries exhausted)
  v
compacting -- compact failed --> backoff --> compacting
  | session.compaction.ended
  v
reading  (lowest reasoning if noReasoningOnReading)
  | idle hook
  v
idle  (next thresholds = usage at completion + limit1 / + limit2)
```

A session that already existed when the plugin was enabled (or restarted) enters through the
`session.usage.updated` path instead: the first observed update only sets the baseline
(`floor = max(0, usage - limit2 + 1)`), so the attach itself never prompts; the next growth
is classified normally.

- **Writing:** a queued prompt tagged with metadata
  `{ economicHandoff: { plugin: "economic-handoff", kind: "write", sessionID, cycle, handoffPath } }`
  asks the model to create or update the handoff file at the exact path. The plugin then
  checks that the file exists and that its mtime is fresh (`>= injectedAt - 2000 ms`).
  A stale or missing file causes the write prompt to be retried (default 3 attempts,
  exponential backoff from 1000 ms) before proceeding.
- **Compacting:** `session.compact` is queued. The pipeline advances only on
  `session.compaction.ended` for the same session.
- **Reading:** a queued prompt tagged `kind: "read"` tells the model to read only the
  handoff path and continue. While this reading turn is active,
  `experimental.model.resolve` may lower the reasoning variant.
- **Completion:** the idle hook ends the reading turn, restores normal reasoning
  immediately (the override is per request), and raises the next cycle thresholds by the
  usage measured at completion. This prevents an immediate retrigger while usage stays
  above the previous limit.

### Usage and thresholds

Usage is `tokens.input + tokens.output` from `session.usage.updated` /
`session.get`, clamped to non-negative finite numbers. The cycle floor is the usage at
the completion of the previous cycle (or at an aborted cycle). Thresholds are
`floor + limit1` and `floor + limit2`. For a lazily attached session the floor is placed
just above the usage observed at attach, so the attach event itself is never acted on.
Within a cycle, duplicate usage events and concurrent prompts cannot start a second
pipeline.

### Gating and lazy attach

- `globalEnable: false` -> only sessions whose project matches `projects` are eligible;
  `projectExclusions` is ignored.
- `globalEnable: true` -> all projects except `projectExclusions`.
- **New sessions** created after activation are enrolled immediately from their
  `session.created` event. In global mode the enabling timestamp is persisted in plugin
  storage under `economic-handoff.global-enable-state` and reused across restarts; the
  timestamp gates creation events (a replayed creation event for an older session is not
  enrolled). In projects mode the activation time is the plugin start.
- **Existing sessions** (created before activation, or before a plugin restart) are
  attached lazily on their next `session.usage.updated`. The plugin reads the session,
  checks ownership/project gating and skips child/subagent sessions. Attaching records the
  observed usage as the cycle baseline and **never acts on the event that triggered the
  attach**: the cycle floor is placed just above the observed usage, so only later growth
  can arm the watchdog or start a handoff. This avoids a prompt storm when enabling the
  plugin, and it still preserves the cumulative ceiling: a session already above the hard
  limit is handed off as soon as it grows after the attach, instead of waiting for another
  full budget.
- A session that is never used again is never attached and never prompted.
- Child/subagent sessions (any session with a `parentID`) are skipped, as are sessions
  owned by another project directory.
- Only the plugin instance that owns the session's project acts on it.

### Handoff file

- Directory: `<home>/.opencode/handoff/` (outside any repository).
- Incremental name: `handoff-<project-slug>-<sessionID>.md`.
- Non-incremental names: `handoff-<project-slug>-<sessionID>-r<N>.md`, skipping existing
  rounds.
- Ownership header: `owner_session_id`, task/track, base and last commit when available,
  `updated_at`, and `status` (`in-progress`, `live-idle`, `done`, `abandoned`).
- The write prompt asks for a concise handoff with the newest state at the top and an
  instruction to update the existing file in place (incremental mode) or create a new
  round file without overwriting (non-incremental mode).

### Reasoning override (`noReasoningOnReading`)

The override is scoped to the post-compaction reading turn only:

- It applies only to `experimental.model.resolve` events with `kind === "primary"`,
  i.e. the reading turn's main request. Compaction, title and generate requests are
  never changed.
- The model's available variants are ranked
  `none/off/disabled` < `minimal/min` < `low` < `medium` < `high` < `xhigh` < `max`.
  The plugin picks the lowest recognized variant and mutates only that request's
  `model.variant`. If the model exposes no recognized variant, nothing is changed.
- Fallback: if the model declares support for effort updates (`supportsEffortUpdates`,
  `reasoningField === "reasoningEffort"`, or a settings schema enum for
  `reasoningEffort`) and exposes no variants, the `context` hook sets
  `options.reasoningEffort` to the lowest value for that model. The flag is cleared
  after the reading turn's first context event.
- The next turn resolves normally; no global model configuration is modified.
- Unverified: exact variant ids and effort acceptance differ per provider; the fallback
  is intentionally conservative and does nothing when the model metadata does not
  declare support.

### Races, failures and idempotency

- While a pipeline is active, untagged user prompts for that session are forced to
  `delivery: "queue"` so they cannot steer the plugin's write/read turn or be mistaken
  for it. Tagged plugin prompts are left untouched.
- A cancelled injected inbox item causes the current step to be retried.
- `session.execution.failed` retries the current step; `session.execution.interrupted`
  (user stop) aborts the cycle immediately and re-arms from current usage.
- Session deletion or plugin disposal cancels timers and watchdog.
- Each cycle uses one handoff path and one write prompt; duplicate triggers are ignored.
- In-flight per-session pipeline state is not persisted across a plugin restart; only
  the global-enable timestamp is persisted. A restart therefore does not resume a
  half-finished cycle, but sessions that existed before the restart are re-attached lazily
  on their next usage update with the observed usage as baseline.
- A lazily attached session is evaluated from the first usage update after the attach.
  The attach event only establishes the baseline; if the session is already over the hard
  limit, the next growth triggers the handoff. This one-update grace is intentional to
  avoid prompting every older session at once when the plugin is enabled.
- A session that is already ignored (excluded project, child session or deleted) is not
  reconsidered until the plugin reloads with new options.

## Testing

```powershell
# From the repository root
& 'F:\Apps\bun\bun.exe' test
& 'F:\Apps\bun\bun.exe' x tsc --noEmit
```

The suite covers:

- option defaults, normalization and inert configuration;
- the project gating matrix, creation windows, lazy attach of existing sessions,
  exclusions and the persisted global enable window;
- usage totals, watchdog arming/firing/cancelling and cycle-relative thresholds;
- pipeline order, idempotency, retries, failure/interruption handling and incremental vs
  non-incremental paths;
- handoff filename outside the repo, ownership header and read/write instructions;
- reasoning variant selection, per-request scope, restoration and the provider-effort
  fallback;
- plugin integration with a fake event stream and fake session APIs (inert mode,
  gating, full write -> compact -> read, prompt queueing, cleanup).

The integration test creates and removes a real handoff file under
`~/.opencode/handoff/`; it does not contact a live OpenCode service.

## Limitations and unverified behavior

- Live end-to-end execution against a running OpenCode service was not performed to
  avoid disrupting the user's sessions. Event ordering assumptions
  (`session.compaction.ended` after compaction, idle hook firing after the reading turn)
  are based on the `@opencode/plugin` 2.5.1 schema and fakes.
- Reasoning variant ids and provider effort support are model-specific; the lowest
  recognized variant may not be accepted by every provider. The fallback only acts when
  metadata explicitly declares support.
- Handoff quality depends on the model following the write instruction; the plugin
  verifies file existence and freshness, not content completeness.
- There is no manual command to start a handoff; the pipeline is automatic. If the
  plugin restarts mid-cycle, the cycle is not resumed; the session is re-attached lazily
  on its next usage update.
- A session that never emits another usage update after activation is never attached and
  is not handed off.
- Child/subagent sessions are intentionally skipped.
- Only one handoff file is writable per session (incremental mode); concurrent external
  writers are not coordinated.

## Project layout

| Path | Purpose |
| --- | --- |
| `src/index.ts` | Plugin definition, event subscription, hooks and runtime adapter. |
| `src/state.ts` | Pure per-session pipeline state machine and adapter interface. |
| `src/usage.ts` | Usage accounting, thresholds and limit watchdog. |
| `src/gating.ts` | Project matching, enrollment registry, ownership and global-enable window. |
| `src/handoff.ts` | Handoff paths, ownership header, write/read instructions and prompt tags. |
| `src/reasoning.ts` | Lowest-variant selection and provider effort fallback. |
| `src/options.ts` | Option schema, defaults, normalization and inert detection. |
| `test/*.test.ts` | Deterministic unit and integration tests. |
| `LICENSE` | GNU Lesser General Public License v3.0 only (LGPL-3.0-only). |

## License

This project is licensed under the GNU Lesser General Public License v3.0 only
(`LGPL-3.0-only`). See [LICENSE](LICENSE) for the full license text.

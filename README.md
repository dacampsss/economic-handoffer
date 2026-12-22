# Economic Handoffer

[![npm](https://img.shields.io/npm/v/opencode-economic-handoffer?style=for-the-badge&logo=npm&logoColor=white&color=CB3837)](https://www.npmjs.com/package/opencode-economic-handoffer) · ![opencode](https://img.shields.io/badge/opencode-000000?style=for-the-badge) · [![LGPLv3](https://img.shields.io/badge/LGPL--3.0-red?style=for-the-badge)](https://github.com/dacampsss/economic-handoffer/blob/main/LICENSE)

[![sponsor](https://img.shields.io/badge/sponsor-30363D?style=for-the-badge&logo=GitHub-Sponsors&logoColor=white)](https://github.com/sponsors/dacampsss) · [![Ko-fi](https://img.shields.io/badge/Ko--fi-F16061?style=for-the-badge&logo=ko-fi&logoColor=white)](https://ko-fi.com/dacamps) · [![Pix](https://img.shields.io/badge/Pix-32BCAD?style=for-the-badge&logo=pix&logoColor=white)](https://www.linkslist.app/mZfBQOG)

Economic Handoffer is a simple plugin that, using OpenCode events, automates a typical workflow pipeline with AI agents: session pause -> handoff -> compression -> re-reading the handoff -> (repeat). By default (configurable), handoffs are generated using the same model as the session and with the same level of reasoning. Each session has a specific handoff file linked to its ID—which prevents any “race conditions” between workflows—stored in `<home>/.opencode/handoff/`. The default configuration values have been tested and are considered by the creator to be reasonable standards, given the common performance degradation in LLM models as context size increases.

## Requirements

- OpenCode V2 with `@opencode/plugin` `2.5.1`.
- Bun (tests use `bun test`).

## Install and configure

The plugin is published on npm as `opencode-economic-handoffer` (current
release candidate: `0.2.0-alpha1`, available under the `alpha`
dist-tag). Register it in the global OpenCode config
(`~/.config/opencode/opencode.json` on Windows:
`%USERPROFILE%\.config\opencode\opencode.json`) using the object plugin form
with the npm package name:

```json
{
  "plugins": [
    {
      "package": "opencode-economic-handoffer",
      "options": {
        "noReasoningOnReading": false,
        "limit1": 150000,
        "limit2": 200000,
        "globalEnable": true,
        "projectExclusions": [],
        "projects": [],
        "incrementalHandoffs": true,
        "runOnSubagents": false,
        "runOnChild": true,
        "eagerMode": false
      }
    }
  ]
}
```

For local development, replace `"package"` with the repository path
(`C:\\path\\to\\economic-handoffer`).

Keep every other top-level field (for example `compaction` and `websearch`) and the
existing `openchamber` plugin string. OpenCode reloads configuration live; no service
restart is required and the plugin never restarts or kills OpenCode/OpenChamber.

With the defaults above the plugin is **active for every project**: `globalEnable` is
true and `projectExclusions` is empty. To keep it **completely inert**, set
`globalEnable` to `false` and leave `projects` empty: it then registers no event
subscription, no hook and no timer, and it clears any stale global-enable marker.

## Options

All options are optional; invalid values fall back to the default and produce a warning
instead of failing the host.

| Option | Type | Default | Effect |
| --- | --- | --- | --- |
| `noReasoningOnReading` | `boolean` | `false` | When true, the post-compaction reading turn runs with the lowest reasoning level the model exposes (see below). Restored automatically afterwards. Default is off because rereading a handoff is a correctness-sensitive step and not every provider accepts a per-request reasoning override. |
| `limit1` | `number` | `150000` | Soft limit in context-window tokens (see "Context usage and thresholds" below). Reaching it arms the watchdog and starts periodic rechecks. |
| `limit2` | `number` | `200000` | Hard limit in the same context metric. Reaching it starts the handoff pipeline. Must be `>= limit1` (otherwise `limit1` is clamped). |
| `globalEnable` | `boolean` | `true` | When true (default), every project is eligible except `projectExclusions`. Set it to `false` to process only the projects listed in `projects`. New sessions are enrolled from their creation event after the plugin starts with this value; sessions that already existed are attached lazily on their next usage update, reading their current context without acting on the update that triggered the attach. |
| `projectExclusions` | `string[]` | `[]` | Projects never processed. Only effective when `globalEnable` is true. Entries may be a project id, a full directory path or a directory basename; matching is case-insensitive on Windows. |
| `projects` | `string[]` | `[]` | Projects processed when `globalEnable` is false. Same matching rules as `projectExclusions`. Ignored when `globalEnable` is true. |
| `incrementalHandoffs` | `boolean` | `true` | `true`: one handoff file per session, updated in place (newest state first). `false`: a new file per cycle (`...-r1.md`, `...-r2.md`, ...), never overwriting an existing round. |
| `runOnSubagents` | `boolean` | `false` | Allow pipelines in subagent sessions. Disabled by default to avoid concurrent compaction and context loss. |
| `runOnChild` | `boolean` | `true` | Allow pipelines in child sessions using the built-in `build` or `plan` agent. |
| `eagerMode` | `boolean` | `false` | Use `delivery: "steer"` for pipeline prompts and compaction instead of `"queue"`. This strict mode can interrupt the normal workflow and compact earlier. |

Gating is evaluated when a session is first seen: at creation for new sessions, and on the
first usage update for sessions that already existed (which attaches them lazily at their
current context). Changing options later does not replay actions for sessions already
enrolled or ignored; a plugin reload re-evaluates sessions that have not been attached yet.

## How it works

### State machine

```text
idle
  | context >= limit1         (limit1 watchdog armed, periodic recheck)
  v
armed -- context < limit1 --> cancelled
  |
  | context >= limit2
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
idle  (fresh context read after compaction; same fixed limit1/limit2)
```

Compaction lowers the context naturally, so the same `limit1`/`limit2` apply to every
cycle. While the context remains in the pipeline zone (`>= limit2`) the watchdog never
fires twice; it can only arm again after the context has dropped below `limit2` and
rises to `limit1` again. A manual `/compact` lowers the context the same way and cancels
an armed watchdog when it drops below `limit1`.

A session that already existed when the plugin was enabled (or restarted) enters through
the `session.usage.updated` path instead: the plugin reads its current context from the
API and records it as the attach baseline. The attach itself never prompts, and duplicate
updates with the same context value are ignored; any changed context is classified
normally (already over `limit2` fires on the next changed growth; a compacted drop does
not fire).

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
  immediately (the override is per request), reads the fresh post-compaction context
  from the session and re-evaluates the fixed thresholds. Usage updates that arrive
  while that measurement is pending are recorded but not evaluated, so a stale
  pre-compaction value cannot arm or fire the watchdog.

### Context usage and thresholds

The metric is the current context-window usage that OpenChamber displays as
**"Contexto"**: the total tokens of the last completed assistant response,
`input + output + reasoning + cache.read + cache.write` (the same as
`TokenUsage.total`), clamped to non-negative finite numbers. It grows as the
conversation fills and drops when the session is compacted, by this pipeline or by
a manual `/compact`.

- The plugin reads it from `session.context({ sessionID })`, scanning the session
  messages from the end: the first assistant message's token total is the context;
  a `compaction` message with no later assistant message resets the context to `0`
  until the next assistant reply (matching OpenChamber's "compacted" display).
  Missing/failed reads return `undefined` and are ignored.
- `session.usage.updated` is only the refresh trigger. Its `tokens` payload is
  cumulative session usage, not context-window usage, so it is never fed directly
  into the watchdog; each event triggers an async context read, and stale reads
  from an older event are discarded by a per-session sequence guard.
- On reload/restart, already-existing sessions are re-attached from their next usage
  update at their currently read context, so a session that just completed a cycle
  and was compacted no longer re-fires early.
- Thresholds are absolute: `warnAt = limit1`, `compactAt = limit2`, with no
  cumulative cycle floor. Within a cycle, duplicate usage events and concurrent
  prompts cannot start a second pipeline.

### Gating and lazy attach

- `globalEnable: false` -> only sessions whose project matches `projects` are eligible;
  `projectExclusions` is ignored.
- `globalEnable: true` (default) -> all projects except `projectExclusions`.
- **New sessions** created after activation are enrolled immediately from their
  `session.created` event. In global mode the enabling timestamp is persisted in plugin
  storage under `economic-handoff.global-enable-state` and reused across restarts; the
  timestamp gates creation events (a replayed creation event for an older session is not
  enrolled). In projects mode the activation time is the plugin start.
- **Existing sessions** (created before activation, or before a plugin restart) are
  attached lazily on their next `session.usage.updated`. The plugin reads the session,
  checks ownership/project gating and skips child/subagent sessions, then reads the
  current context from `session.context`. Attaching records that context as the
  baseline and **never acts on the update that triggered the attach**: duplicate updates
  with the same value are ignored, and any changed context is classified normally. This
  avoids a prompt storm when enabling or reloading the plugin while still handing off a
  session that is already over the hard limit as soon as its context changes (a drop
  from manual compaction does not fire).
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
  (user stop) aborts the cycle immediately; the watchdog stays quiet while the context
  remains in the pipeline zone, so the same context does not re-trigger it.
- Session deletion or plugin disposal cancels timers and watchdog.
- Each cycle uses one handoff path and one write prompt; duplicate triggers are ignored.
- In-flight per-session pipeline state is not persisted across a plugin restart; only
  the global-enable timestamp is persisted. A restart therefore does not resume a
  half-finished cycle, but sessions that existed before the restart are re-attached lazily
  on their next usage update with the currently read context as baseline.
- A lazily attached session ignores duplicate updates at its attached baseline and is
  evaluated from the first update that changes the context. If the session is already over
  the hard limit, the next changed growth triggers the handoff; a drop (for example from a
  manual `/compact`) does not fire. This grace is intentional to avoid prompting older
  sessions at once when the plugin is enabled or reloaded.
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
- context totals (`input + output + reasoning + cache.read + cache.write`), compaction
  reset, watchdog arming/firing/cancelling/re-arming and fixed absolute thresholds;
- pipeline order, idempotency, retries, failure/interruption handling and incremental vs
  non-incremental paths;
- handoff filename outside the repo, ownership header and read/write instructions;
- reasoning variant selection, per-request scope, restoration and the provider-effort
  fallback;
- plugin integration with a fake event stream and fake `session.context` API (inert mode,
  gating, lazy attach/reload regressions, compaction reset, cumulative payload ignored,
  full write -> compact -> read, prompt queueing, cleanup).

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
  on its next usage update at its current context.
- A session that never emits another usage update after activation is never attached and
  is not handed off.
- The trigger depends on `session.context` returning the session's flat message list with
  assistant token counts; if the host API is unavailable or a read fails, the signal is
  ignored until a later update succeeds.
- Child/subagent sessions are intentionally skipped.
- Only one handoff file is writable per session (incremental mode); concurrent external
  writers are not coordinated.

## Project layout

| Path | Purpose |
| --- | --- |
| `src/index.ts` | Plugin definition, event subscription, context read, hooks and runtime adapter. |
| `src/state.ts` | Pure per-session pipeline state machine and adapter interface. |
| `src/usage.ts` | Context-window usage accounting, thresholds and limit watchdog. |
| `src/gating.ts` | Project matching, enrollment registry, ownership and global-enable window. |
| `src/handoff.ts` | Handoff paths, ownership header, write/read instructions and prompt tags. |
| `src/reasoning.ts` | Lowest-variant selection and provider effort fallback. |
| `src/options.ts` | Option schema, defaults, normalization and inert detection. |
| `test/*.test.ts` | Deterministic unit and integration tests. |
| `LICENSE` | GNU Lesser General Public License v3.0 only (LGPL-3.0-only). |

## AI disclosure

This project is tested by, and its development is guided by, a human. The
coding and documentation process, however, is extensively carried out with
agentic AI, primarily models such as DeepSeek V4.1 Flash, GPT 6.1 Terra and
GPT 6 Luna.

## License

This project is licensed under the GNU Lesser General Public License v3.0 only
(`LGPL-3.0-only`). See [LICENSE](LICENSE) for the full license text.

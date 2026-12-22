# Changelog

All notable changes to Economic Handoffer (`opencode-economic-handoffer`) are
documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/) with pre-release identifiers until
`1.0.0`.

## Version naming

- Git tags `v0.1.0-alpha1`, `v0.1.0-alpha2` and `v0.1.0-alpha3` keep their
  names (not published to npm).
- Git tags `v0.1.0-beta1` through `v0.1.0-beta4` correspond to the npm versions
  `0.1.0-rc1` through `0.1.0-rc4` (npm versions are immutable and keep their
  original names).
- Git tag `v0.1.0-rc6` corresponds to the npm version `0.1.0-rc6`; `0.1.0-rc5`
  was not used.

## [0.1.0] - 2026-12-21

### Added

- npm package metadata linking the package to its GitHub repository, README and
  issue tracker.

### Changed

- Promoted the package from release candidate `0.1.0-rc6` to stable `0.1.0`.

## [Unreleased]

## [0.2.0-alpha1] - 2026-12-21

### Added

- `runOnSubagents` and `runOnChild` options for controlling pipelines in child
  sessions. Built-in `build`/`plan` child sessions follow `runOnChild`;
  other parented sessions follow `runOnSubagents`.
- `eagerMode` option to deliver pipeline prompts and compaction with
  `delivery: "steer"` instead of `"queue"`.

### Changed

- Published as the `0.2.0-alpha1` prerelease on the npm `alpha` dist-tag.

### Added

- Funding configuration (`.github/FUNDING.yml`): GitHub Sponsors (`dacampsss`),
  Ko-fi (`dacamps`) and Pix via Pepper (`https://www.linkslist.app/mZfBQOG`).
- README badges below the title: npm (links to the npm package), opencode,
  LGPLv3 (links to the full license text), sponsor (GitHub Sponsors), Ko-fi and
  Pix.

## [0.1.0-rc6] - 2026-12-20

### Changed

- `globalEnable` now defaults to `true`: global mode is active out of the box
  and every project except those in `projectExclusions` is eligible. Set
  `globalEnable: false` to process only the projects listed in `projects`; the
  plugin stays completely inert only when `globalEnable` is `false` and
  `projects` is empty.
- README defaults, configuration example, options table and gating notes
  updated for the new default, with matching test updates.

## [0.1.0-beta4] - 2026-12-20 (npm: 0.1.0-rc4)

### Changed

- Version bump to `0.1.0-rc4`; no functional changes since `0.1.0-beta3`.

## [0.1.0-beta3] - 2026-12-20 (npm: 0.1.0-rc3)

### Changed

- Version bump to `0.1.0-rc3`; no functional changes since `0.1.0-beta2`.

## [0.1.0-beta2] - 2026-12-20 (npm: 0.1.0-rc2)

### Added

- npm installation instructions: register the plugin by package name
  (`opencode-economic-handoffer`) and use the repository path only for local
  development.

### Changed

- README: new introduction and streamlined overview.
- Version bump to `0.1.0-rc2`.

## [0.1.0-beta1] - 2026-12-20 (npm: 0.1.0-rc1)

### Changed

- Version bump to `0.1.0-rc1`; no functional changes since `0.1.0-alpha3`.

## [0.1.0-alpha3] - 2026-12-20

### Added

- Handoff trigger based on current context-window usage (the OpenChamber
  "Contexto" value: total tokens of the latest assistant response,
  `input + output + reasoning + cache.read + cache.write`) instead of
  cumulative session usage.
- Fixed `limit1`/`limit2` thresholds applied on every cycle; compaction lowers
  the context naturally, and an armed watchdog is cancelled when the context
  drops below `limit1`.
- Stale usage reads from older events are discarded through a per-session
  sequence guard.

## [0.1.0-alpha2] - 2026-12-20

### Added

- GNU Lesser General Public License v3.0 only (`LGPL-3.0-only`): full `LICENSE`
  text and a License section in the README.

### Changed

- Version bump to `0.1.0-alpha2`.

## [0.1.0-alpha1] - 2026-12-20

### Added

- Initial OpenCode V2 server plugin implementing the token-economy handoff
  pipeline: tagged handoff write/update prompt, session compaction, and tagged
  reread prompt with the handoff file as the source of truth.
- Handoff files under `<home>/.opencode/handoff/` with an ownership header and
  one writable file per session; incremental updates in place (default) or a
  new file per cycle (`incrementalHandoffs: false`).
- Options: `noReasoningOnReading`, `limit1`, `limit2`, `globalEnable`,
  `projectExclusions`, `projects`, `incrementalHandoffs`.
- Optional lowest-reasoning level for the post-compaction reading turn, with
  provider fallback and restoration of the original setting.
- Project gating, global-enable window persisted in plugin storage, and
  ownership checks between plugin instances; child/subagent sessions are
  skipped.
- Lazy attach for sessions that existed before activation or restart: the first
  usage update records the current context as the baseline and never acts
  retroactively; later changed context is classified normally.
- Deterministic unit and integration tests covering state machine, usage,
  gating, handoff, options, reasoning and plugin wiring.

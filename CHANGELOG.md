# Changelog

All notable changes to this action are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[semantic versioning](https://semver.org/). The major version tag (`v1`) tracks
the latest release in its line.

## [Unreleased]

## [1.13.0] - 2027-01-01

**Check before you upgrade**, because `@v1` picks this version up by itself. To
stay on the previous behaviour, pin `bochmann-software/codecharter@v1.12.1`.

- A coverage run without a verdict (exit code 2 or 3, or a `noDataReason` from
  CLI 1.9.0+) sets `coverage-met`, `coverage-percent`, `diff-coverage-met` and
  `diff-coverage-percent` to empty instead of a number, `"true"` or `"false"`.
  This applies to CLI 1.8.x as well. Test for `coverage-met != 'true'` rather
  than `coverage-met == 'false'`.
- Coverage mode: `affected-by` and `fail-on-unmeasured-projects` accept only
  `true`, `false` or empty. Any other value, such as `yes`, fails the step.
- Coverage mode: an `affected-by` run no longer updates the coverage badge; only
  unfiltered runs do.
- With `diff: true` on a pull request, the changed lines now follow the
  checked-out commit, so results can differ. The step fails when that commit is
  neither the pull request head nor its merge commit, for example under
  `pull_request_target` with the default checkout or after an earlier step
  committed.
- Analyze mode with `diff`: changed C# and Razor files that git shows as binary
  are now checked, so new findings can fail the run.

Entries marked CLI 1.9.0+ take effect once that CLI is released. The action
works with CLI 1.8.x, which writes neither `gates`, `coverageScope` nor
`noDataReason` to its report.

### Added

- Coverage mode: the `test-timeout` input sets how long one test project may
  run, in whole seconds from 1 to 86400, and is passed to the CLI as
  `--test-timeout`. Left empty, the CLI's default of 1800 applies. Any other
  value fails the step before the CLI download. Needs CLI 1.4.5 or newer.
- Coverage mode with `affected-by: true` (CLI 1.9.0+ and the `coverageScope`
  and `gates` sections of its report): the Test selection block says when the
  selection escalated to every test project, with the CLI's reasons, and warns
  about affected projects that no test project measured
  (`gates.selection.unmeasuredProjects`).
- Coverage mode (CLI 1.9.0+): a run without data (exit code 3) names the CLI's
  `summary.noDataReason` in the summary, the check title and the failure
  message: no coverage files, a failed test project, a failed completeness
  check, or no measurable lines.
- Coverage mode with `affected-by: true`: the summary and the pull request
  comment gain a **Test selection** block naming how many test projects ran
  and, when the CLI's JSON report carries `coverageScope`, which ones were
  skipped and the changed file a failed completeness check found without
  coverage data (also named in the failure message). The overall percent is
  labelled as coverage of the affected selection instead of the whole solution.
- Coverage mode (CLI 1.9.0+): when the CLI fails the run on the overall coverage
  of the selection although the changed lines met their minimum, the check
  title, footer and failure message name that gate instead of the changed-lines
  one.
- README: a pull request and push workflow that narrows pull requests with
  `affected-by` and keeps full runs on pushes.
- Coverage mode with `affected-by: true` (CLI 1.9.0+): both gates of the run,
  the changed lines and the overall coverage of the affected selection, are read
  from the report's `gates` section. The summary gains a **Gates** table with
  each gate's measured lines, covered lines, percent, required minimum and
  verdict. When both gates fail, the title, footer and failure message name both.

### Changed

- Coverage mode: a run without a verdict (the CLI wrote a `noDataReason`, or
  exited with code 2 or 3) now sets `coverage-percent`, `coverage-met`,
  `diff-coverage-percent` and `diff-coverage-met` to empty, instead of a number,
  `"true"` or `"false"`. Empty means no verdict and is distinct from `"false"`.
  This also applies to reports of CLI 1.8.x. A workflow that checks
  `coverage-met == 'false'` (for example after `continue-on-error`) should also
  handle `coverage-met == ''`. Such a run sends no coverage badge. A run with a
  `noDataReason`, a null percent or exit code 3 also shows the no-data card in
  its summary and pull request comment.
- Coverage mode (CLI 1.9.0+): an incomplete run (exit code 2) with a
  `noDataReason` names the reason in the check title and the failure message;
  escalation reasons are capped like the other lists.
- Coverage mode: a plain `diff` run without a `gates` section reads exit code 1
  as the changed-lines gate.
- Both modes: a path outside the workspace is shown as the CLI wrote it, and the
  workspace root as `.`.
- Coverage mode (CLI 1.9.0+): the verdicts come from the report's `gates`
  section and `summary.hasMetTotalThreshold`, never from the summary percent.
  With CLI 1.8.x they are worked out as before. A percent the report carries as
  null, such as a changed-lines gate over zero measured lines, renders as `–`
  instead of `unknown`, 0 % or 100 %. Only exit code 1 fails a gate; exit codes
  2 and 3 are reported as before, whatever the gates section says.
- Coverage mode: a run narrowed by `affected-by` no longer sends or updates the
  coverage badge; the badge comes only from unfiltered runs. The job summary and
  the pull request comment say so in one line when `badge: true` is set.
- Coverage mode: which gate failed is read from the report's `gates` section
  when the CLI writes it, instead of inferring it from the exit code. The exit
  code heuristic remains only for CLIs without that section.
- Coverage mode: `affected-by` and `fail-on-unmeasured-projects` accept only
  `true` or `false` (any case, or empty). Any other value, such as `yes`, now
  fails the step before the CLI download instead of silently counting as
  `false`.

### Fixed

- Analyze mode with `diff`: changed C# and Razor files that git shows as binary,
  for example through `*.Designer.cs -diff` in `.gitattributes`, are now checked
  line by line. **Behaviour change:** with CLI 1.8.x their changed lines were
  silently not checked, so a run that passed before can now report findings on
  them and fail; CLI 1.9.0 would have ended such a run as inconclusive. UTF-16
  files stay unreadable for git: CLI 1.9.0 reports them, CLI 1.8.x still skips
  them.
- `diff: true` on a pull request, both modes: with the default checkout of
  `actions/checkout` (the merge commit) the range was `merge-base..head`, so the
  line numbers came from the pull request head while the analysed and tested
  files also held what the base branch had changed since. Changed lines below
  such a change were judged at the wrong place. The range now follows the
  checked-out commit: `HEAD^1..HEAD` on a merge commit whose second parent is
  the head, `merge-base..head` on the head itself. CLI 1.9.0 refuses the old
  range for coverage only when both sides changed the same file.
- The file links of the comment, the job summary and the check run text point
  at the checked-out commit, which the line numbers belong to, instead of the
  pull request head. On the default checkout a link missed its line when the
  base branch had moved it. The check run stays on the pull request head. A
  commit that only exists on the runner gives a link GitHub cannot resolve.
- **Behaviour change:** with `diff: true` on a pull request, the step now fails
  when the checked-out commit is neither of those, or cannot be read. This
  includes `pull_request_target` with its default checkout (the default branch), a
  checkout of a newer head than the run was started for, a commit made on top of
  the checkout by an earlier step, and a `closed` run after a squash or rebase
  merge. These runs compared line numbers with files they did not belong to.
- Coverage mode with `diff: true` on a merge commit needs `fetch-depth: 2` (or
  `0`) and fails before any test runs without it. Analyze mode works at the
  default `fetch-depth: 1`: it fetches the first parent and diffs it against
  `HEAD`. In a private repository that needs the credentials `actions/checkout`
  keeps by default; with `persist-credentials: false` use `fetch-depth: 2` or
  `0`.

## [1.12.1] - 2026-12-30

### Changed

- Dependency maintenance only; no change to inputs, outputs or behavior.
  The bundled `undici` (6.26.0 → 6.29.2), `fast-xml-parser` (5.8.0 → 5.12.2),
  `semver` (7.8.4 → 7.8.6), `minimatch` (3.1.5 → 6.2.3) and `brace-expansion`
  (1.1.15 → 2.1.8) carry the fixes of their published security advisories, and
  `@actions/cache` moves from 6.2.0 to 6.3.0, so the shipped `dist/` bundle was
  rebuilt. Dev dependencies `eslint` 10.17.0, `eslint-config-prettier` 10.2.0,
  `globals` 17.15.1 and `prettier` 3.10.3.

## [1.12.0] - 2026-11-19

### Added

- Coverage mode: new `affected-by` input (default `false`). When `true`, the
  action also passes `--affected-by <range>` to `codecharter coverage`, with
  exactly the range it passes as `--git-ref`, so only the test projects reachable
  from the changed files run. It needs `diff` and `actions/checkout` with
  `fetch-depth: 0`; with `diff` off or no resolvable range the step fails with a
  clear message.
- Coverage mode: new `fail-on-unmeasured-projects` input (default `false`). When
  `true`, the action passes `--fail-on-unmeasured-projects`, with the same `diff`
  requirement and validation as `affected-by`.

### Fixed

- Several self-hosted runners sharing one tool cache no longer break each
  other's CLI install. The action used to delete and re-extract the cached
  version folder on every run, so a job could hit `EPERM ... unlink
  codecharter.dll` while another job's CLI was running from it, and leave the
  folder half-extracted for the next job ("The coverage run could not start").
  A complete cached version (marked by a `.codecharter-complete` file written
  last) is now reused as-is and never rewritten; a new copy is extracted into
  a per-run staging folder next to it and moved into place with one atomic
  rename. A job that loses that race uses the copy the other job published.
  A folder without the marker (half-extracted, or installed in place by an
  older action version) is never run. It is moved aside and replaced, and the
  moved-aside copy is kept for a day before it is removed, because Linux and
  macOS allow the move while a job still runs from it. On Windows, where the
  move fails while the copy is in use, this run uses its own staging copy and
  warns. The Actions
  cache entry is now restored into a runner-local folder under `RUNNER_TEMP`,
  so the first run after upgrading downloads the CLI once more. With
  `cache: false` the CLI is downloaded into the run's temp folder and the tool
  cache is not touched.
- Staging and moved-aside CLI copies left in the tool cache are removed by a
  later run of the same version, whether it installs or reuses that version,
  but only once they are older than 24 hours and the process that created
  them no longer runs; a copy that is still in use is left alone. A failed
  install (rejected API key, network error, SHA mismatch, full disk) removes
  its staging folder and leaves nothing in the tool cache. A publish that hits
  a short lock (`EPERM`, `EBUSY`, `EACCES`, e.g. a virus scanner opening the
  fresh DLLs) waits 250 ms, 1 s and 2 s between attempts. When a copy still
  cannot be published, the warning names the real cause and the error code (a
  marker-less copy that is in use, or a rename that keeps failing).
- Text taken from the CLI's report or log is now escaped in the PR comment and
  the check summary: inconclusive-run detail, unresolved sources and reasons,
  rule-source names, file names in links, method and project names in tables.
  Backticks, `<T>`-style generics and underscores render literally instead of
  as code spans, swallowed HTML tags or italics, and an `@name` in that text
  can no longer mention anyone. The reason codes of a run without a report
  are read only from indented lines, so a CRLF log with an unindented
  `[word]` line no longer adds a bogus code.
- A run with no rule source at all no longer fails as "CodeCharter failed
  (exit code 2) without producing results", with hints about a missing .NET
  SDK or a bad `solution` path. The CLI writes no JSON report for that run, so
  the action now reads the `Inconclusive run` lines the CLI prints and fails
  with the `no-rule-source` reason and how to declare a rule source; the
  `inconclusive` output is `true`.
- Coverage mode explains a gate that failed closed because coverlet did not
  instrument a module (CLI 1.7.0's `uninstrumentedModules`). It used to say
  "fix the failing tests" while every test passed and the comment advised
  covering regions; the step, the check title (`Coverage incomplete: <n>
  module(s) not instrumented`) and a "Modules not measured" table in the
  comment now name each module and coverlet's reason, and the footer says
  `fail-on-threshold` does not soften it.
- A rule source that did not resolve now says why (CLI 1.7.0's
  `unresolvedReason`, e.g. the declared directory does not exist) in the PR
  comment, the step's inconclusive message and the reach line.
- An inconclusive run now says which rule, project or workspace part made it
  so, and why, in the PR comment and the step message: the projects that did
  not load and their cause, workspace load failures, rules the engine could not
  evaluate, and rules that threw (what threw, at which rule line, on which
  elements). A detail array a later CLI adds is listed generically by its key
  and fields, so nothing is dropped; long lists are capped and counted.
- A rejected configuration (CLI exit code 10, no report) gets its own message
  naming each `Config error in <file>: <error>` the CLI printed and the file to
  fix, instead of the generic "failed without producing results".

## [1.11.0] - 2026-10-05

### Added

- New `rules-only` input, passed to the CLI as `--rules-only`. It restricts
  the run to the `rules` input's directories only, ignoring `profiles:` and
  `rules:` from `.codecharter/config.yml` — the exclusive behavior `rules` had
  before CLI 1.6.4. Requires `rules` to be set; the action fails fast with an
  actionable message otherwise, before spending the CLI download on a run that
  would itself exit 2 for the same reason.
- An inconclusive run (CLI >= 1.6.4, exit code 2 with `run.reach.isInconclusive`
  in the JSON report) now fails with its own distinct message — the
  `inconclusiveReasons` codes (e.g. `config-lock-drift`) plus any
  `run.reach.drift` detail (which profile, the version config.yml requests
  vs. what the lock has) — instead of being read as the `fail-on` gate
  tripping on zero findings. The comment/summary surface the same detail, and
  a conclusive run's comment lists each `run.ruleSources` entry with its
  resolved count (e.g. "247 from codeguard/csharp-all@1.2.0, 7 from
  .codecharter/rules") alongside the configured/resolved/evaluated totals from
  `run.reach`.

### Fixed

- An inconclusive run (`run.reach.isInconclusive`) no longer publishes a green
  App check. The `CodeCharter / <solution>` check run now concludes `failure`
  with the title `Inconclusive: <first reason>` regardless of `fail-on` (it
  used to read `success` / `No findings`, or `neutral` under `fail-on: never`),
  so branch protection requiring the App's check cannot merge on an untrusted
  result. The `badge` payload is skipped for such a run, and its SARIF file is
  removed and `sarif-path` left unset so it cannot close open Code Scanning
  alerts; the job summary says so. An inconclusive report also fails the step
  when the CLI exited 0.

### Changed

- An inconclusive run now deliberately overrides `fail-on: never`: the App
  check concludes `failure` and the step fails, even when the CLI exits 0. The
  PR comment and step summary say the check fails regardless of `fail-on` and
  no longer show a green `issues: 0` badge. A report carrying
  `inconclusiveReasons` counts as inconclusive even without the
  `isInconclusive` flag, and a report without a `violations` array is treated
  like a missing report (no check is posted, the step fails). The SARIF file
  at `sarif-output` is deleted before the CLI runs so a stale one can never be
  uploaded. New `inconclusive` output (`true`/`false`).

- The `rules` input is now additive rather than exclusive when the CLI is
  >= 1.6.4: it runs alongside whatever `.codecharter/config.yml` already
  resolves (`profiles:` and `rules:`) instead of replacing it. See the README,
  section "Rules resolution", including the migration note for a two-pass
  workflow that pinned rules and a profile as two separate steps.
- `require-rules`'s pre-flight "no rule source at all" check now also
  recognizes a `rules:` list in `.codecharter/config.yml` (CLI >= 1.6.4) as a
  configured rule source, alongside `profiles:` and a local `rules/` directory.

## [1.10.0] - 2026-09-25

### Added

- Coverage mode gates changed lines. It now honours the `diff` input: `true`
  gates the lines changed by the pull request or push, and a git ref range
  (e.g. `origin/main..HEAD`) gates that range. The new `min-diff-coverage`
  input sets the minimum for those lines (without it the effective
  `min-coverage` applies). The changed-lines gate alone decides the step, the
  check conclusion and its title; whole-solution coverage is still shown but
  only reported, and `fail-on-threshold: false` softens the changed-lines gate
  the same way it softens the whole-solution one. The summary and comment gain
  a "Changed lines" block with the percent, the minimum, the verdict, how many
  changed measurable lines were checked and covered (a range without any says
  so explicitly), and the uncovered changed regions. New outputs
  `diff-coverage-percent`, `diff-coverage-met`, `diff-coverage-changed-lines`,
  `diff-coverage-covered-lines` and `diff-coverage-uncovered-regions`, empty
  when no changed-lines gate ran. A diff file in coverage mode, an invalid
  `min-diff-coverage`, and `min-diff-coverage` with `diff` off fail the step
  with a message saying what to change, before the CLI is downloaded. A pull
  request whose merge-base is not in the checkout fails the step before any
  test runs, asking for `fetch-depth: 0`. Needs a CLI with changed-line
  coverage (`version: latest` satisfies it). The `badge` payload keeps
  reporting whole-solution coverage.

### Changed

- `diff: true` now also scopes runs triggered by a push, in both modes, instead
  of falling back to the whole solution. A push is compared from the
  merge-base of `before` and the pushed commit: on a fast-forward push that is
  `before` itself, and after a force push it is the common ancestor, so the
  dropped commits do not count as changes. This needs the history that
  connects the two, so check out with `fetch-depth: 0`. Where no such range
  exists the pushed commit is compared with its parent: silently for a push
  that creates a branch (`before` empty or all zeros), and with a warning when
  `before` is not a commit in the checkout or has no merge-base with the
  pushed commit (rewritten history the checkout cannot connect, or a shallow
  checkout; with `fetch-depth: 2` or more a multi-commit push is thus
  gated on its last commit only). Tips are never compared directly. If the
  parent is not in the checkout either (a root commit, or a depth-1 checkout),
  the run falls back to the whole solution with a warning recommending
  `fetch-depth: 0`, as does every other event type, with the event named.
  Workflows that set `diff: true` and also run on `push` therefore now
  analyze (or gate) only the pushed changes; set `diff` from an expression
  such as `${{ github.event_name == 'pull_request' }}` to keep whole-solution
  runs on push.
- `coverage-met` reports the whole-solution verdict. Under a changed-lines gate
  the CLI's own report flag carries the changed-lines verdict, so the action
  derives the whole-solution one from the covered and measurable line counts
  with the CLI's exact comparison (`covered × 100 ≥ required × total`, no
  measurable line counting as met), not from the floored display percent.

### Fixed

- The best-effort fetch of the compared base commit (`diff: true`) used
  `--depth=1` even in a full clone, which made the repository shallow, cut the
  fetched commit off from its history and broke the merge-base. It now fetches
  with `--depth=1` only when the checkout is already shallow.

## [1.9.2] - 2026-08-04

### Changed

- Dependency maintenance only; no change to inputs, outputs or behavior.
  Bundled runtime dependency `@actions/cache` 6.1.0 → 6.2.0, so the shipped
  `dist/` bundle was rebuilt. Workflow actions `actions/checkout` 6 → 7 and
  `actions/setup-node` 6 → 7 in CI and release. Dev dependencies `eslint`
  10.7.0 → 10.8.0, `globals` 17.7.0 → 17.8.0 and `prettier` 3.9.5 → 3.9.6.

## [1.9.1] - 2026-07-30

### Added

- The coverage summary now carries a test table with one row per test project:
  its name, whether it passed, and its `Tests | Passed | Failed | Skipped`
  counts (CLI v1.4.5 and newer; older CLIs report no counts, so those rows show
  em-dashes). Failing projects are listed first with the reason the CLI gave,
  for example `timed out after 1800s`, and a totals row summing the projects
  that report counts always closes the table. On a repository with very many
  test projects the table degrades to stay within GitHub's comment and
  check-summary size limits: first the passing rows are dropped (stating how
  many), then, if needed, only the totals row is kept.

## [1.9.0] - 2026-07-30

### Added

- New opt-in `badge` input. With `badge: true` the run attaches its aggregate
  numbers — coverage percent and line totals, finding counts by severity, test
  counts, and the branch they were measured on — to the check report the action
  already posts to the portal, so the portal can serve repository badges.
  Nothing is attached without it. Valid in both `analyze` and `coverage` mode.

## [1.8.0] - 2026-07-28

### Added

- New `mode` input with a `coverage` value that runs the CLI's test-coverage
  gate: it discovers the test projects under `coverage-root`, runs them with
  coverage collection, posts the uncovered regions as a sticky summary and check
  run, and fails the step when line coverage is below the required minimum.
  The threshold comes from `coverage.minimum-percent` in
  `.codecharter/config.yml` unless the new `min-coverage` input overrides it.
  Companion inputs: `coverage-root`, `skip-tests`, `results-root`,
  `fail-on-threshold` and `coverage-report`; new outputs `coverage-percent`,
  `coverage-met`, `coverage-uncovered-regions` and `coverage-report-path`.
  This replaces the separate coverage action: one action now covers both halves
  of the quality gate.
## [1.7.3] - 2026-07-03

### Fixed

- The "no rules configured" warning (and the `require-rules: true` failure) no
  longer fires when the repository pins a platform profile in
  `.codeguard/config.yml`. The rule-source probe now recognises a non-empty
  `profiles:` list — block- or flow-style — as a valid rule source, matching what
  the CLI actually runs. Previously the action checked only the `rules` input and
  a `rules/` directory, so a profile-only setup was wrongly warned about as
  falling back to the CLI's bundled sample rules.

## [1.7.2] - 2026-07-03

### Fixed

- Detect the action's entry point through junctions/symlinks and drive-letter
  case differences. On self-hosted Windows runners that expose the work tree
  through a junction (e.g. both `C:\runner-cache\...` and `C:\github-runner\...`),
  Node resolved `import.meta.url` to the realpath while `process.argv[1]` kept
  the unresolved path, so the entry-point check failed and the action silently
  did nothing while still passing the check. The check now compares canonical
  realpaths (case-insensitively on Windows), so the action runs reliably on
  Windows, macOS and Linux.

## [1.7.1] - 2026-06-13

### Changed

- CLI caching now keys the Actions cache by the concrete resolved version. For a
  moving selector (`latest`, `v1`, `v1.4`) the action resolves it via the
  portal's manifest endpoint and caches under the actual version, so a new
  release is picked up immediately instead of after a day, and an unchanged
  version is never re-downloaded. Falls back to the previous per-day key when the
  endpoint is unavailable.

## [1.7.0] - 2026-06-13

### Added

- Unit and integration test suite (`node:test`) covering the action's helpers
  and the built bundle.
- CI workflow: lint, formatting check, tests with coverage thresholds, and a
  cross-platform matrix (Ubuntu, Windows, macOS).
- ESLint, Prettier and `.editorconfig`; `engines.node >= 24`.
- Dependabot for npm and `github-actions` dependencies.
- Marketplace branding, `CONTRIBUTING.md`, a pull-request template and this
  changelog.
- `LICENSE` file with the proprietary terms.

### Changed

- The action now runs on the Node.js 24 runtime (was Node.js 20).
- Migrated the codebase to ES modules and upgraded the `@actions/*` toolkit to
  its latest (ESM-only) majors. The bundle is now built with esbuild instead of
  ncc. No change to inputs, outputs or behavior.

### Fixed

- Escape backslashes before pipes when rendering rule names in the PR comment,
  so a backslash cannot break the Markdown table (CodeQL `js/incomplete-sanitization`).

## [1.6.7] and earlier

See the [GitHub Releases](https://github.com/bochmann-software/codeguard/releases)
page for the history of the `1.6.x` and earlier lines.

[Unreleased]: https://github.com/bochmann-software/codecharter/compare/v1.13.0...HEAD
[1.13.0]: https://github.com/bochmann-software/codecharter/compare/v1.12.1...v1.13.0
[1.12.1]: https://github.com/bochmann-software/codecharter/compare/v1.12.0...v1.12.1
[1.12.0]: https://github.com/bochmann-software/codeguard/compare/v1.11.0...v1.12.0
[1.11.0]: https://github.com/bochmann-software/codeguard/compare/v1.10.0...v1.11.0
[1.10.0]: https://github.com/bochmann-software/codeguard/compare/v1.9.2...v1.10.0
[1.9.2]: https://github.com/bochmann-software/codeguard/compare/v1.9.1...v1.9.2
[1.9.1]: https://github.com/bochmann-software/codeguard/compare/v1.9.0...v1.9.1
[1.9.0]: https://github.com/bochmann-software/codeguard/compare/v1.8.0...v1.9.0
[1.8.0]: https://github.com/bochmann-software/codeguard/compare/v1.7.3...v1.8.0
[1.7.3]: https://github.com/bochmann-software/codeguard/compare/v1.7.2...v1.7.3
[1.7.2]: https://github.com/bochmann-software/codeguard/compare/v1.7.1...v1.7.2
[1.7.1]: https://github.com/bochmann-software/codeguard/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/bochmann-software/codeguard/compare/v1.6.7...v1.7.0
[1.6.7]: https://github.com/bochmann-software/codeguard/releases/tag/v1.6.7

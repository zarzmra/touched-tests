# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Fixed (second review)

- A failing `git diff` or `git ls-files` (for example, a damaged index) was
  read as "no changed files" and exited 0. It is now a git error (exit 3).
- Changes to `package.json`, lockfiles, `tsconfig*.json` and Vitest, Vite, Jest
  or Babel configuration run the full suite. Jest reported "no related tests"
  (exit 0) for a configuration change that broke every test.
- A moved submodule or an untracked nested repository runs the full suite.
- Vitest exiting non-zero without a test summary (coverage threshold not met)
  is a failure, not "no related tests".
- Vitest 3's "No test files found, exiting with code 0" is recognized as "no
  related tests", so `--fail-if-none` works with it.
- After a timeout or a signal, children of the runner that ignore the signal
  are killed too; SIGHUP is forwarded (exit 129). On Windows the whole process
  tree is ended with `taskkill`.
- More than 1 MiB of changed file names no longer fails with a git error.
- `.cjs`, `.cts` and `.mts` configuration files are detected, so a second
  runner configured that way is reported as ambiguous.

- Changes inside a submodule are seen even when `diff.ignoreSubmodules` or
  `submodule.<name>.ignore` hides them.
- An empty suite with `passWithNoTests` exits 4 instead of 0, and
  `--fail-if-none` works with it. A project without tests whose
  `package.json` changes therefore exits 4.
- An empty `--base` or `--runner` (an unset CI variable) is a usage error. It
  silently compared against `HEAD`.
- A second Ctrl-C while the remaining processes are being ended kills them.
  SIGQUIT is forwarded (exit 131), and closing the output (`| head`) ends the
  runner (exit 141).
- The run no longer hangs, with or without a timeout, when a detached process
  keeps the output open.
- A run that exits 0 without a readable summary of passed tests is reported as
  not confirmed (`testsConfirmed`), and `--fail-if-none` fails it.
- Vitest projects with a custom `root` select their tests: changed files are
  passed as absolute paths.
- Running under `node --test` (`NODE_TEST_CONTEXT`) no longer skips every test.
- Submodules are inspected from the inside, so nested ones, untracked files and
  damaged ones count as changes. A damaged repository inside another one is an
  error instead of answering for the outer one.
- The runner's exit code must agree with its "no tests" message, and the
  runner gets no input, so one that reads it does not wait for the timeout.
- Changes in `__mocks__` and in conventionally named setup files run the full
  suite.
- A report that cannot be written (full disk) exits 5.

### Security

- Printed commands quote file names that a shell would execute, and control
  characters in file and branch names are replaced with U+FFFD.

### CI

- Each job now packs the package, installs the tarball into a clean project
  outside the repository and runs the installed CLI (`--version`, `--help`,
  invalid command/option exit codes, bin shim, ESM import) on Ubuntu, macOS
  and Windows.
- Actions pinned to full commit SHAs (`actions/checkout` v7.0.1,
  `pnpm/action-setup` v6.1.1, `actions/setup-node` v7.2.0), all on the
  Node.js 24 runtime; `persist-credentials: false`.
- Dependabot (npm and GitHub Actions, weekly, grouped minor/patch) and issue
  and pull request templates.

### Added

- `run --fail-if-none`: exit `6` when no test ran (no changed files or no
  related tests). Without it the behavior is unchanged (exit `0` + warning).

### Fixed

- Related-test selection falls back to the full suite when the changed files
  would exceed a 24,000-character command line (Windows caps a command line
  at 32,767 characters); `MAX_COMMAND_CHARS` and `commandLength()` exported.
- The test suite no longer produces `::error` annotations in GitHub Actions
  from fixture runs that fail on purpose (`GITHUB_ACTIONS=false` for test
  workers); real failures of this suite are still annotated.

### Fixed

- Windows CI: runner resolution no longer spawns `.bin` shell/`.cmd` shims
  (JS entry point via Node, no shell); `displayCommand` no longer
  relativizes bare arguments such as `related`/`--run` against the cwd.

### Added

- Independent audit close-out: `cli.ts` is now included in coverage with
  enforced thresholds (branches ≥ 80%); CI matrix covers
  Linux/macOS/Windows with least-privilege permissions.
- Initial MVP implementation.

### Changed

- Adopted the approved product name `touched-tests` (package `@zarzmra/touched-tests`)
  before first publication; diagnostic/rule codes and behavior are unchanged.

### Fixed

- Adversarial-audit fixes before first publication: installed bin invoked
  through its symlink now runs (was a silent no-op exiting 0); Commander
  usage errors exit 2, not 1; `prepack` build and public publish access;
  dash-leading filenames (`--version`, `--passWithNoTests`) are passed with
  a `./` prefix and can no longer inject runner flags; git filenames are
  read with `-z` so non-ASCII/space paths survive; `--base` compares from
  the merge base (PR semantics); deletions/renames run the full suite
  instead of "nothing to run"; changes with no related tests exit 0 with an
  explicit warning and `noTestsFound` in JSON, distinct from test failures,
  and an empty full suite exits 4; SIGINT/SIGTERM are forwarded to the
  runner's process group (exit 130/143, no orphans); the runner binary is
  resolved only from `node_modules/.bin`, never PATH; `--timeout` is
  validated to 1–86,400,000 ms.

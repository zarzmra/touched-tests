# touched-tests

Run the tests affected by your code changes.

## Problem

Running the whole suite for every change is slow; picking tests by hand misses
failures. Vitest and Jest already know which tests relate to a file — but each
has its own flags, and neither gives you one plan, one JSON contract, and one
exit-code scheme across runners.

## Solution

Detect changed files from Git (working tree or an explicit `--base`), detect
the project's runner, show the exact native selection command, then execute it:
`vitest related --run <files>`, `jest --findRelatedTests <files>`, or an honest
full-suite fallback for `node --test`, which has no related-test selection.

## Features

- `status`, `plan` (no execution), and `run` commands.
- Changed files: modified, added, deleted, renamed, staged, unstaged, untracked.
- `--base <ref>` for branch/PR comparisons from the merge base
  (`git merge-base <ref> HEAD`), so an advanced base branch does not select
  files your branch never touched; missing refs fail clearly (never fetches).
- Deleted or renamed files run the full suite (related selection cannot see
  tests importing a file that no longer exists) instead of "nothing to run".
- Project-wide files (`package.json`, lockfiles, `tsconfig*.json`, runner
  configuration, `__mocks__`) and changed submodules also run the full suite.
- Changes with no related tests (e.g. README only) exit 0 with an explicit
  warning and `noTestsFound: true` in JSON — distinct from tests failing.
- A run that exits 0 without a readable count of passed tests (only skipped
  tests, or a `json`/`junit`/`dot` reporter) gets a warning and
  `testsConfirmed: false`; `--fail-if-none` turns it into exit 6.
- Runner detection from dependencies, config files, and the test script;
  ambiguity is an error with `--runner` to choose, never a guess.
- `--dry-run`, `--all`, `--timeout`, `--fail-if-none`, terminal and JSON output.
- Very large diffs fall back to the full suite instead of exceeding the
  Windows command-line limit (32,767 characters); file names are always
  separate argv entries, never joined through a shell.
- Documented exit codes, runner exit code preserved in JSON.
- No shell execution, no telemetry, and no change to commits, branches or files
  (Git may refresh the file timestamps cached in `.git/index`).

## Installation

Requires Node.js 24+ and git.

The npm package is not published yet. After its first public release, install the CLI globally:

```sh
npm install --global @zarzmra/touched-tests
touched-tests --help
```

Or run it once without installing (inside a git repository whose test
runner is installed in `node_modules`):

```sh
npx @zarzmra/touched-tests plan
```

## Quick start

```sh
touched-tests status
touched-tests plan
touched-tests plan --base origin/main
touched-tests run
touched-tests run --base origin/main --format json
touched-tests run --base origin/main --fail-if-none   # CI: "nothing ran" fails with exit 6
touched-tests run --all
touched-tests run --dry-run
```

## Usage

Exit codes: `0` success, nothing to run, or no related tests (with warning;
`6` instead with `--fail-if-none`),
`1` tests failed, `2` invalid CLI usage/configuration, `3` git error (not a
repo, missing reference, no merge base), `4` runner not detected/ambiguous,
missing from `node_modules`, or empty full suite, `5` execution error
or timeout, `130`/`143`/`129`/`131` interrupted by SIGINT/SIGTERM/SIGHUP/SIGQUIT (forwarded to the
runner's process group), `141` output closed by its reader. `--timeout <ms>` accepts an integer from 1 to
86,400,000. See `docs/EXIT-CODES.md`.

## Examples

`examples/sample-project/` is a minimal Vitest project.

## Output

```text
touched-tests
Repository
  Branch: feature/example
  Base: origin/main
  Merge base: <commit>
Changes
  Modified: 1
  Added: 0
  Deleted: 0
  Renamed: 0
Detected runner
  vitest
Test selection
  Strategy: native related tests (vitest related)
  Changed files: 1
  Full suite required: no
Execution
  Command:
  node_modules/.bin/vitest related --run src/math.js
```

## Configuration

None of its own. It reads `package.json` and runner config files to detect the
runner, and executes only the runner installed in the project's
`node_modules` (its JavaScript entry point, or the `node_modules/.bin` shim on
Linux and macOS when that cannot be resolved) — never a `vitest`/`jest` found on PATH. If the local
binary is missing it fails with exit 4; install dependencies first.

## Security

Only the runner installed in the project's own `node_modules` is spawned, with an
argument array and no shell; dash-leading filenames are passed with a `./`
prefix so they cannot inject runner flags. Git is read-only here: no fetch,
commit, checkout, reset, or stash. SIGINT/SIGTERM are forwarded to the
runner's process group so nothing is orphaned. See `docs/SECURITY.md`.

## Supported environments

Node.js 24+ and git. The release CI gate verifies Ubuntu and Windows. Each job
runs the frozen-lockfile install, full check, and coverage suite, then packs
the package with `npm pack`, installs the tarball into a clean project outside
the repository (with the repository's `dist/` moved away), and runs the
installed CLI through `npx` and its bin shim (`--version`, `--help`, invalid
command and option exit codes). macOS is not included in the current release
gate and has not been validated for this release; compatibility should not be
inferred. On Windows there are no POSIX signals or process groups, so
SIGINT/SIGTERM handling ends the runner's process tree with `taskkill`. The
runner is not started through a shell or a `.cmd` shim: its JavaScript entry
point is resolved from `node_modules/<runner>/package.json` (`bin`) and
executed with the current Node binary, keeping changed filenames as separate
argv entries on every platform.
## Limitations

- Selection accuracy is the runner's module graph; dynamic dependencies can be
  missed. A selected run does not prove the full suite passes.
- `node --test` projects always run the full suite (documented fallback) with
  Node's default file discovery: flags and patterns in the test script are not applied.
- Files that Git was told not to check (`git update-index --assume-unchanged` or
  `--skip-worktree`, sparse checkout, `core.ignoreStat`) are not seen as changed.
- Files that tests read without importing them (fixtures, `.env`) do not select
  those tests; use `--all`.
- One runner per run; monorepo package filtering is Turborepo's job.
- Jest does not index extensionless files, so a changed extensionless file
  selects no related tests there (reported explicitly, never a silent pass);
  Vitest does select it.

## Development

To run from a source checkout:

```sh
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js --help
```

Checks:

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm coverage
```

## Testing

Vitest suite creating real temporary git repositories and running real Vitest,
Jest, and node:test fixtures.

## Contributing

See `CONTRIBUTING.md`.

## License

MIT, Copyright (c) 2026 zarzmra.

## Other zarzmra developer tools

- [mcp-wiring](https://github.com/zarzmra/mcp-wiring) — diagnose, validate and troubleshoot Model Context Protocol server configurations.
- [permission-surface](https://github.com/zarzmra/permission-surface) — audit local AI-agent permissions, configuration risks and exposed secrets.

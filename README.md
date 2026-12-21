# TestMap (provisional name)

Run the tests affected by your code changes.

> Provisional internal name: the final product name is pending an owner decision
> because the original working title is already a commercial product.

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
- `--base <ref>` for branch/PR comparisons; missing refs fail clearly (never fetches).
- Runner detection from dependencies, config files, and the test script;
  ambiguity is an error with `--runner` to choose, never a guess.
- `--dry-run`, `--all`, `--timeout`, terminal and JSON output.
- Documented exit codes, runner exit code preserved in JSON.
- No shell execution, no repository mutation, no telemetry.

## Installation

Requires Node.js 24+, pnpm, and git.

```sh
pnpm install
pnpm build
node dist/cli.js --help
```

Not yet published to npm.

## Quick start

```sh
node dist/cli.js status
node dist/cli.js plan
node dist/cli.js plan --base origin/main
node dist/cli.js run
node dist/cli.js run --base origin/main --format json
node dist/cli.js run --all
node dist/cli.js run --dry-run
```

## Usage

Exit codes: `0` success or nothing to run, `1` tests failed, `2` invalid CLI
usage/configuration, `3` git error (not a repo, missing reference), `4` runner
not detected or ambiguous, `5` execution error or timeout.

## Examples

`examples/sample-project/` is a minimal Vitest project.

## Output

```text
TestMap (provisional name)
Repository
  Branch: feature/example
  Base: origin/main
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
runner, and uses the runner binary from `node_modules/.bin` when present.

## Security

Only the detected runner binary is spawned, with an argument array and no
shell. Git is read-only here: no fetch, commit, checkout, reset, or stash.
See `docs/SECURITY.md`.

## Supported environments

Node.js 24+ and git on Linux (verified). macOS/Windows not yet verified.

## Limitations

- Selection accuracy is the runner's module graph; dynamic dependencies can be
  missed. A selected run does not prove the full suite passes.
- `node --test` projects always run the full suite (documented fallback).
- One runner per run; monorepo package filtering is Turborepo's job.

## Development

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

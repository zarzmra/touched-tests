# Research — touched-tests

Verified 2026-12-21. The product name `touched-tests` was approved by
the owner on 2026-12-21 after checking GitHub, npm, and general search; the
original working title is a commercial product name and an occupied npm name.

## Existing tools and native capabilities (the key finding)

| Tool                | Official URL                     | Native affected-test capability                                                                                                                                                                                | Gap we address                                                                                                                                |
| ------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Vitest              | https://vitest.dev/              | `vitest related <files>` and `vitest run --changed[=<since>]` select tests through its module graph. Verified in the installed vitest@5.1.2 CLI help (`related` command, `--changed`, `--run` disables watch). | Vitest-only. No unified plan across runners, no cross-runner JSON/exit-code contract, changed-file set is whatever its git integration picks. |
| Jest                | https://jestjs.io/               | `jest --findRelatedTests <files>` selects tests related to given source files. Verified by running jest@30.5.2 in this repo's test fixtures.                                                                   | Jest-only; you must supply the file list yourself.                                                                                            |
| Node.js test runner | https://nodejs.org/api/test.html | `node --test` runs test files; it has no affected/related selection.                                                                                                                                           | Honest full-suite fallback instead of pretending to select.                                                                                   |
| Turborepo           | https://turbo.build/repo/docs    | Task graph caching/filtering for monorepos (`--filter` by package changes).                                                                                                                                    | Package-level, monorepo-oriented; not per-file test selection inside one package. We do not compete there.                                    |
| Knip                | https://knip.dev/                | Finds unused files/exports/dependencies.                                                                                                                                                                       | Static analysis, not test execution. Complementary, not a substitute.                                                                         |

## What we reuse

- The runners' own selection engines: `vitest related --run <files>`,
  `jest --findRelatedTests <files>`, `node --test` (full suite).
- `git` CLI for change detection (`diff --name-status -M`, `ls-files`).
- `commander` 15.1.0 (MIT).

## What we implement ourselves (the added value — not a wrapper)

1. **Unified cross-runner plan**: one `plan`/`run` interface detects the
   runner (dependencies, config files, test script), refuses to guess when
   several are present (`--runner` to choose), and shows the exact command
   that will execute before running it.
2. **Explicit Git base**: changed files come from a named `--base` reference
   (or working tree vs HEAD, including staged/unstaged/untracked/renames),
   validated up front; missing references fail with a clear error and this
   tool never fetches, commits, stashes, or otherwise mutates the repo.
3. **Stable machine contract**: JSON plan/result (strategy, full-suite flag,
   changed files, runner exit code preserved) and documented exit codes
   0/1/2/3/4/5, identical across runners — suitable for CI gating.
4. **Honest fallback**: node:test has no selection, so the plan says
   "full suite fallback" instead of claiming a selection happened; a
   selected run never claims the full suite passed.
5. **Safe execution**: argument-array spawn (no shell), only the detected
   runner binary, timeout with SIGTERM→SIGKILL, dry-run.

## Where this product must NOT compete

- Not a test runner and not an import-graph engine: Vitest/Jest own selection
  accuracy, including dynamic-import limitations.
- Not a monorepo task orchestrator (Turborepo) and not dead-code analysis (Knip).
- It cannot promise every affected test is found; the runners' graphs decide.

## Dependencies selected / discarded

Selected (npm-verified 2026-12-21): `commander@15.1.0`; dev:
`typescript@6.0.3` (7.1.2 rejected: typescript-eslint peer range <6.1.0),
`vitest@5.1.2`, `@vitest/coverage-v8@5.1.2`, `jest@30.5.2` (test fixtures
only, to verify `--findRelatedTests` for real), `eslint@10.17.0`,
`@eslint/js@10.0.1`, `typescript-eslint@8.76.0`, `prettier@3.10.3`,
`@types/node@26.6.12`.
Discarded: building our own import graph (duplicates Vitest/Jest and would be
less accurate), `simple-git` (spawned git CLI is sufficient and transparent),
chalk (NO_COLOR/TTY handling is a few lines).

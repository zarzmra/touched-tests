# Supported runners

| Runner              | Detection                                              | Selection command                                  | Full suite    |
| ------------------- | ------------------------------------------------------ | -------------------------------------------------- | ------------- |
| Vitest              | `vitest` dependency, `vitest.config.*`, or test script | `vitest related --run <changed files>`             | `vitest run`  |
| Jest                | `jest` dependency/config/`jest` key, or test script    | `jest --findRelatedTests <changed files>`          | `jest`        |
| Node.js test runner | `node --test` test script                              | none exists — full-suite fallback, labeled as such | `node --test` |

For `node --test`, the full suite is `node --test` with Node's default file
discovery. Flags and file patterns in the project's test script (`--import`,
`--require`, explicit globs) are **not** applied: if the script needs them, run
the script itself, because this fallback could run fewer tests.

Multiple detected runners is an error (exit 4) unless `--runner` chooses one.
The Vitest/Jest binary must exist in the project's `node_modules/.bin`; a
runner found only on PATH is refused (exit 4).

Changed files whose name starts with `-` are passed with a `./` prefix
(verified against real Jest 30 and Vitest 5: `./--version.cjs` /
`./--version` select the importing test and are never parsed as flags).
Known runner limitation: Jest does not index extensionless files, so a
changed extensionless file such as `--version` selects no related tests in
Jest even if a test imports it; the run then reports "no related tests"
explicitly instead of silently passing. Vitest does select it.

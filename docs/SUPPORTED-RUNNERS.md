# Supported runners

| Runner              | Detection                                              | Selection command                                  | Full suite    |
| ------------------- | ------------------------------------------------------ | -------------------------------------------------- | ------------- |
| Vitest              | `vitest` dependency, `vitest.config.*`, or test script | `vitest related --run <changed files>`             | `vitest run`  |
| Jest                | `jest` dependency/config/`jest` key, or test script    | `jest --findRelatedTests <changed files>`          | `jest`        |
| Node.js test runner | `node --test` test script                              | none exists — full-suite fallback, labeled as such | `node --test` |

Multiple detected runners is an error (exit 4) unless `--runner` chooses one.

# Exit codes

| Code | Meaning                                                                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0    | Tests passed, dry run, no changed files, or changed files with no related tests (warning printed, `noTestsFound: true` in JSON — nothing was verified) |
| 1    | Tests failed (runner exit code preserved in JSON)                                                                                                      |
| 2    | Invalid CLI usage or configuration (unknown command/option, missing argument, invalid `--timeout`/`--format`/`--runner`)                               |
| 3    | Git error: not a repository, missing `--base` reference, no merge base, or a git command that failed                                                   |
| 4    | Runner not detected or ambiguous, runner binary missing from `node_modules/.bin`, or full suite contains no tests                                      |
| 5    | Execution error: runner could not start, died by a signal, or timeout                                                                                  |
| 130  | Interrupted by SIGINT (forwarded to the runner's process group)                                                                                        |
| 129  | Interrupted by SIGHUP, for example a closed terminal (forwarded to the runner's process group)                                                         |
| 143  | Interrupted by SIGTERM (forwarded to the runner's process group)                                                                                       |
| 6    | Only with `run --fail-if-none`: no test ran (no changed files, or no related tests); nothing was verified                                              |

`--fail-if-none` is opt-in: without it, "nothing ran" keeps exiting `0` with
a warning, as before. Use it in CI where an empty selection must not look like
a pass.

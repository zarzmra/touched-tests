# Exit codes

| Code | Meaning                                                   |
| ---- | --------------------------------------------------------- |
| 0    | Success, dry run, or no changed files                     |
| 1    | Tests failed (runner exit code preserved in JSON)         |
| 2    | Invalid CLI usage or configuration                        |
| 3    | Git error: not a repository or missing `--base` reference |
| 4    | Runner not detected or ambiguous                          |
| 5    | Execution error: runner could not start, or timeout       |

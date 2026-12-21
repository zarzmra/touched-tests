# Architecture

`src/index.ts`: git status/change parsing, runner detection, plan building
(native command per runner, honest node fallback), plan formatting, and
bounded execution with exit-code normalization. `src/cli.ts`: thin Commander
wrapper (`status`/`plan`/`run`). Renaming only touches `TOOL_NAME`,
`package.json`, and doc titles.

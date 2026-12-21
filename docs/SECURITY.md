# Security model

No `shell: true`; only the detected runner binary is spawned with an argument
array. For Vitest and Jest that binary must be the project's own
`node_modules/.bin/<runner>`: a `vitest`/`jest` found on an arbitrary PATH is
never executed, and if the local binary is missing the tool fails with exit 4
telling you to install dependencies. Changed-file arguments starting with
`-` are prefixed with `./` so a filename cannot inject runner flags.

Git commands are read-only (`rev-parse`, `branch`, `diff`, `ls-files`,
`merge-base`); the tool never fetches, commits, checks out, resets, or
stashes. No dependencies are installed automatically.

The runner runs in its own process group. Timeout kills the group with
SIGTERM, then SIGKILL after 2s. SIGINT/SIGTERM received by this tool (Ctrl-C,
CI cancellation) are forwarded to the runner's process group so no runner or
grandchild is left orphaned; a second signal escalates to SIGKILL. The tool
then exits 130 (SIGINT) or 143 (SIGTERM). `--timeout` is validated to an
integer between 1 and 86,400,000 ms so it can never overflow `setTimeout`.
No telemetry.

# Security model

No `shell: true`; only the detected runner binary is spawned with an argument
array. For Vitest and Jest that is the JavaScript entry point named in the
project's own `node_modules/<runner>/package.json`, run with the current Node
binary, or on Linux and macOS the `node_modules/.bin/<runner>` shim when the
entry point cannot be resolved: a `vitest`/`jest` found on an arbitrary PATH is
never executed, and if the local binary is missing the tool fails with exit 4
telling you to install dependencies. Changed-file arguments starting with
`-` are prefixed with `./` so a filename cannot inject runner flags.

Git commands are read-only (`rev-parse`, `branch`, `diff`, `ls-files`,
`merge-base`); the tool never fetches, commits, checks out, resets, or
stashes. `git diff` may refresh the file timestamps cached in `.git/index`, as
it does when you run it. No dependencies are installed automatically.

The runner runs in its own process group. Timeout kills the group with
SIGTERM, then SIGKILL after 2s; if the runner exits first, any process of the
group still alive after 1s is killed too. After a run that ends by itself,
processes that tests left behind are not touched. On Windows, which has no process
groups, `%SystemRoot%\System32\taskkill.exe /T /F` ends the process tree.
SIGINT/SIGTERM/SIGHUP/SIGQUIT received by this tool (Ctrl-C, CI cancellation)
are forwarded to the runner's process group; a second signal, also while the
remaining processes are being ended, escalates to SIGKILL. The tool then exits
130 (SIGINT), 143 (SIGTERM), 129 (SIGHUP) or 131 (SIGQUIT). If the reader of its
output goes away, the runner is ended too (exit 141). A process that a test
detaches into its own group is out of reach on Linux and macOS: it is not
ended, but the tool stops waiting for it 2 s after the runner exits. `--timeout` is validated to an
integer between 1 and 86,400,000 ms so it can never overflow `setTimeout`.
Printed commands quote file names with shell
metacharacters and replace control characters, so a hostile file name cannot
run anything when the command is copied or alter the terminal. No telemetry.

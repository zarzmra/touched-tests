# Security model

No `shell: true`; only the detected runner binary (preferring
`node_modules/.bin`) is spawned with validated arguments. Git commands are
read-only (`rev-parse`, `branch`, `diff`, `ls-files`); the tool never fetches,
commits, checks out, resets, or stashes. No dependencies are installed
automatically. Timeout kills with SIGTERM, then SIGKILL after 5s. No telemetry.

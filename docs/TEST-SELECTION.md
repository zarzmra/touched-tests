# Test selection

Changed files come from git: working tree vs `HEAD` by default (staged,
unstaged, untracked, renames), or vs `--base <ref>` when given. Deleted files
are reported but not passed to the runner. Selection itself is delegated to
the runner's native module graph — this tool does not build its own graph and
cannot guarantee dynamic dependencies are found.

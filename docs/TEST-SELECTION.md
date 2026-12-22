# Test selection

Changed files come from git: working tree vs `HEAD` by default (staged,
unstaged, untracked, renames), or vs the merge base with `--base <ref>` when
given. `--base` has PR semantics: it compares from `git merge-base <ref>
HEAD`, so if the base branch advanced after your branch forked, files only
the base touched are not selected. Git name output is read with `-z`
(NUL-separated, verbatim), so paths with spaces or non-ASCII characters such
as `src/café.cjs` reach the runner intact.

Selection itself is delegated to the runner's native module graph — this
tool does not build its own graph and cannot guarantee dynamic dependencies
are found. Changed-file arguments that start with `-` (a root file literally
named `--version` or `--passWithNoTests`) are passed with a `./` prefix, the
form Jest accepts as a file rather than a flag; Vitest gets absolute paths,
because it resolves relative ones against its own `root`. So a filename
can never inject runner options. The plan prints the exact command.

## Deletions and renames run the full suite

Related-test selection works from files that exist. A deleted or
renamed-away file can break tests that import it, and those tests are
unchanged, so selection from the remaining files would never pick them.
Reporting "nothing to run" would hide a broken suite, so any deletion or
rename makes the plan a full-suite run, labeled as such in the plan output.

## Project-wide files run the full suite

A change to `package.json`, a lockfile, `tsconfig*.json`/`jsconfig*.json`, or a
Vitest, Vite, Jest, Babel or SWC configuration file, a `__mocks__` directory,
or a setup file named `jest.setup.*`, `vitest.setup.*` or `setupTests.*` can
change every test without being imported by any. The same goes for a changed
submodule or a nested repository, which git reports as a single path; changes
inside submodules are seen even if your Git configuration ignores them. These changes run the full
suite. Other files that tests depend on without importing them (data read with
`fs`, `.env` files, setup files with custom names) are not recognized: use
`--all` when you change one.

## No related tests is not a failure — and not a pass either

If changed files have no related tests (for example a README-only change),
the run exits 0 with an explicit warning that no tests ran and nothing was
verified; JSON output carries `noTestsFound: true` and the runner's own exit
code (Jest exits 1 in this case, Vitest 0). This is deliberately distinct
from tests failing (exit 1). If instead the full suite itself contains no
tests at all, that is a runner/configuration problem and exits 4, also when the
runner is configured with `passWithNoTests`.

## Files that Git does not check

`git update-index --assume-unchanged` or `--skip-worktree`, sparse checkout and
`core.ignoreStat` tell Git not to look at files. Their changes are not seen
here either: use `--all`.

`--timeout <ms>` accepts an integer from 1 to 86,400,000 (24 hours);
anything else is a usage error (exit 2), never an overflowing timer.

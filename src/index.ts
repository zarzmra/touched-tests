import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";

/** Product name approved by the owner on 2026-12-21. */
export const TOOL_NAME = "touched-tests";
export const VERSION = "0.1.0";

/** Smallest accepted runner timeout, in milliseconds. */
export const MIN_TIMEOUT_MS = 1;
/**
 * Largest accepted runner timeout, in milliseconds (24 hours). The cap keeps
 * the value far below the `setTimeout` overflow limit (2^31 - 1 ms), above
 * which Node fires the timer almost immediately instead of waiting.
 */
export const MAX_TIMEOUT_MS = 86_400_000;
export const DEFAULT_TIMEOUT_MS = 600_000;

export type RunnerId = "vitest" | "jest" | "node";
export class TouchedTestsError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode: number) {
    super(message);
    this.exitCode = exitCode;
  }
}

/**
 * Validate a timeout coming from the library API. Anything that is not an
 * integer within [MIN_TIMEOUT_MS, MAX_TIMEOUT_MS] is a usage error (exit 2),
 * never a silently overflowing or instantly firing timer.
 */
export function validateTimeoutMs(timeoutMs: number): number {
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new TouchedTestsError(
      `Invalid timeout ${String(timeoutMs)}. Use an integer number of milliseconds between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS} (24 hours).`,
      2,
    );
  }
  return timeoutMs;
}

/** Parse and validate a `--timeout` CLI value (decimal integer milliseconds). */
export function parseTimeoutMs(value: string): number {
  if (!/^[0-9]+$/.test(value)) {
    throw new TouchedTestsError(
      `Invalid --timeout "${value}". Use an integer number of milliseconds between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS} (24 hours).`,
      2,
    );
  }
  const parsed = Number(value);
  if (parsed < MIN_TIMEOUT_MS || parsed > MAX_TIMEOUT_MS) {
    throw new TouchedTestsError(
      `Invalid --timeout "${value}". Use an integer number of milliseconds between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS} (24 hours).`,
      2,
    );
  }
  return parsed;
}

export interface Change {
  status: "added" | "modified" | "deleted" | "renamed";
  path: string;
  from?: string;
}
export interface RepoStatus {
  root: string;
  branch: string;
  base?: string;
  /** Commit `base` was compared from: `git merge-base <base> HEAD`. */
  mergeBase?: string;
  changes: Change[];
}
export interface Plan {
  tool: string;
  version: string;
  repository: string;
  branch: string;
  base?: string;
  mergeBase?: string;
  changes: { added: number; modified: number; deleted: number; renamed: number; files: string[] };
  runner: RunnerId;
  strategy: string;
  fullSuite: boolean;
  command: string[] | null;
  note?: string;
}
export interface RunResult {
  plan: Plan;
  executed: boolean;
  runnerExitCode: number | null;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  /**
   * True when the runner ran but no test was selected (related selection) or
   * the full suite contains no tests at all. Distinguishes "nothing was
   * verified" from both "tests passed" and "tests failed".
   */
  noTestsFound: boolean;
  /**
   * True when the runner's own summary says that at least one test passed. A
   * reporter without a readable summary (json, junit, dot) leaves it false:
   * the exit code is then the only evidence that anything ran.
   */
  testsConfirmed: boolean;
  /**
   * Signal received by this process and forwarded to the runner, if any.
   * SIGPIPE means that whoever read this process's output closed it.
   */
  signal: string | null;
}

function git(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    shell: false,
    // The 1 MiB default would make a very large change set fail here, before
    // the full-suite fallback can handle it.
    maxBuffer: 512 * 1024 * 1024,
  });
  if (r.error) throw new TouchedTestsError(`Could not run git: ${r.error.message}`, 3);
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/**
 * Output of a git command that must succeed. An ignored failure (a damaged
 * index, for example) would look like "no changed files" and exit 0.
 */
function gitOutput(cwd: string, args: string[]): string {
  const r = git(cwd, args);
  if (r.status !== 0) {
    throw new TouchedTestsError(
      `git ${args[0]} failed, so the changed files are unknown: ${r.stderr.trim().split("\n")[0] || `exit ${r.status}`}`,
      3,
    );
  }
  return r.stdout;
}

export function parseNameStatus(text: string): Change[] {
  const changes: Change[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const code = parts[0] as string;
    if (code.startsWith("R") && parts[1] && parts[2])
      changes.push({ status: "renamed", from: parts[1], path: parts[2] });
    else if (code === "A" && parts[1]) changes.push({ status: "added", path: parts[1] });
    else if (code === "D" && parts[1]) changes.push({ status: "deleted", path: parts[1] });
    else if (parts[1]) changes.push({ status: "modified", path: parts[1] });
  }
  return changes;
}

/**
 * Parse `git diff --name-status -z` output. With `-z` every field is
 * NUL-terminated and filenames are verbatim (no C-style quoting), so paths
 * with spaces or non-ASCII characters (e.g. `src/café.cjs`) survive intact.
 * Format: `STATUS\0path\0`, renames/copies: `R100\0from\0to\0`.
 */
export function parseNameStatusZ(text: string): Change[] {
  const fields = text.split("\0");
  const changes: Change[] = [];
  let i = 0;
  while (i < fields.length) {
    const code = fields[i] as string;
    i++;
    if (!code) continue;
    if (code.startsWith("R") || code.startsWith("C")) {
      const from = fields[i];
      const to = fields[i + 1];
      i += 2;
      if (from && to) changes.push({ status: "renamed", from, path: to });
    } else {
      const filePath = fields[i];
      i++;
      if (!filePath) continue;
      if (code === "A") changes.push({ status: "added", path: filePath });
      else if (code === "D") changes.push({ status: "deleted", path: filePath });
      else changes.push({ status: "modified", path: filePath });
    }
  }
  return changes;
}

/**
 * Changed files, verbatim (-z). Submodules are always compared: the user's
 * "ignore" settings for them would hide changes that can break tests.
 */
function changedFiles(root: string, ...args: string[]): Change[] {
  const options = ["--name-status", "-M", "-z", "--ignore-submodules=none"];
  return parseNameStatusZ(gitOutput(root, ["diff", ...options, ...args]));
}

/**
 * Submodules that differ from what is checked out here, looked at from the
 * inside: `git diff` in the outer repository honors settings of the inner ones
 * (and of the user) that hide untracked files and nested submodules.
 */
function changedSubmodules(root: string): string[] {
  return gitOutput(root, ["ls-files", "--stage", "-z"])
    .split("\0")
    .filter((entry) => entry.startsWith("160000 "))
    .map((entry) => entry.slice(entry.indexOf("\t") + 1))
    .filter((name) => hasLocalChanges(path.join(root, name)));
}
function hasLocalChanges(submodule: string): boolean {
  let entries: string[];
  try {
    entries = readdirSync(submodule);
  } catch {
    return false; // not on disk: git diff reports a deletion
  }
  if (entries.length === 0) return false; // not initialized
  if (!entries.includes(".git")) return true; // files that no repository tracks
  const status = git(submodule, [
    "status",
    "--porcelain",
    "-z",
    "--untracked-files=normal",
    "--ignore-submodules=none",
  ]);
  if (status.status !== 0 || status.stdout !== "") return true;
  const top = git(submodule, ["rev-parse", "--show-prefix"]);
  // A prefix means that git took the outer repository: this one is damaged.
  if (top.status !== 0 || top.stdout.trim() !== "") return true;
  return changedSubmodules(submodule).length > 0;
}

/** Git skips a damaged repository and answers for the one around it. */
function assertNoRepositoryBetween(cwd: string, root: string): void {
  const top = realpathSync.native(root);
  let dir = realpathSync.native(cwd);
  while (dir !== top && path.dirname(dir) !== dir) {
    if (existsSync(path.join(dir, ".git")))
      throw new TouchedTestsError(
        `The Git repository at ${printable(dir)} is damaged, so the changed files are unknown.`,
        3,
      );
    dir = path.dirname(dir);
  }
}

export function getStatus(cwd: string, base?: string): RepoStatus {
  // An unset CI variable must not silently compare against HEAD.
  if (base !== undefined && !base.trim())
    throw new TouchedTestsError("--base is empty. Pass a git reference or omit it.", 2);
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0)
    throw new TouchedTestsError(`Not a git repository: ${cwd}. Run inside a git working tree.`, 3);
  const root = top.stdout.replace(/\r?\n$/, "");
  assertNoRepositoryBetween(cwd, root);
  const branchOut = git(root, ["branch", "--show-current"]);
  const branch = branchOut.stdout.trim() || "(detached HEAD)";
  let changes: Change[];
  let mergeBase: string | undefined;
  if (base) {
    const verify = git(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
    if (verify.status !== 0) {
      throw new TouchedTestsError(
        `Git reference not found: ${base}. Fetch it yourself or pass an existing --base (this tool never fetches).`,
        3,
      );
    }
    // PR semantics: compare from where this branch diverged from `base`, not
    // from the current tip of `base`. If `base` has advanced since the fork,
    // a two-point diff would also select files this branch never touched.
    const mb = git(root, ["merge-base", base, "HEAD"]);
    if (mb.status !== 0 || !mb.stdout.trim()) {
      throw new TouchedTestsError(
        `Could not find a merge base between ${base} and HEAD (unrelated histories or no commits yet).`,
        3,
      );
    }
    mergeBase = mb.stdout.trim();
    changes = changedFiles(root, mergeBase);
  } else {
    const head = git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    changes =
      head.status === 0
        ? changedFiles(root, "HEAD")
        : [...changedFiles(root, "--cached"), ...changedFiles(root)];
  }
  const known = new Set(changes.map((c) => c.path));
  for (const name of changedSubmodules(root)) {
    if (known.has(name)) continue;
    known.add(name);
    changes.push({ status: "modified", path: name });
  }
  const untracked = gitOutput(root, ["ls-files", "--others", "--exclude-standard", "-z"])
    .split("\0")
    .filter((p) => p && !known.has(p))
    .map((p): Change => ({ status: "added", path: p }));
  return {
    root,
    branch,
    ...(base ? { base } : {}),
    ...(mergeBase ? { mergeBase } : {}),
    changes: [...changes, ...untracked],
  };
}

const CONFIG_EXTENSIONS = ["ts", "mts", "cts", "js", "mjs", "cjs"];

export function detectRunners(root: string): RunnerId[] {
  const found: RunnerId[] = [];
  let pkg: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    // A package.json holding `null`, a number, or a string is malformed,
    // not a crash: treat it as no metadata (config files may still match).
    if (parsed !== null && typeof parsed === "object") pkg = parsed as Record<string, unknown>;
  } catch {
    // no package.json
  }
  const deps = {
    ...(typeof pkg["dependencies"] === "object" && pkg["dependencies"]
      ? (pkg["dependencies"] as object)
      : {}),
    ...(typeof pkg["devDependencies"] === "object" && pkg["devDependencies"]
      ? (pkg["devDependencies"] as object)
      : {}),
  } as Record<string, string>;
  const scripts = (
    typeof pkg["scripts"] === "object" && pkg["scripts"] ? pkg["scripts"] : {}
  ) as Record<string, string>;
  const testScript = typeof scripts["test"] === "string" ? scripts["test"] : "";
  const hasConfig = (names: string[]): boolean => names.some((n) => existsSync(path.join(root, n)));
  if (
    deps["vitest"] ||
    hasConfig([
      ...CONFIG_EXTENSIONS.map((ext) => `vitest.config.${ext}`),
      ...CONFIG_EXTENSIONS.map((ext) => `vitest.workspace.${ext}`),
    ]) ||
    /\bvitest\b/.test(testScript)
  )
    found.push("vitest");
  if (
    deps["jest"] ||
    pkg["jest"] !== undefined ||
    hasConfig([...CONFIG_EXTENSIONS, "json"].map((ext) => `jest.config.${ext}`)) ||
    /\bjest\b/.test(testScript)
  )
    found.push("jest");
  if (
    /node\s+--test/.test(testScript) ||
    (found.length === 0 &&
      hasConfig(["test", "tests"]) &&
      !deps["vitest"] &&
      !deps["jest"] &&
      testScript === "")
  ) {
    // Only claim node:test from an explicit script; a bare tests/ dir is not proof.
    if (/node\s+--test/.test(testScript)) found.push("node");
  }
  return found;
}

export function resolveRunner(root: string, requested?: string): RunnerId {
  if (requested !== undefined) {
    if (requested === "vitest" || requested === "jest" || requested === "node") return requested;
    throw new TouchedTestsError(`Unknown runner "${requested}". Use vitest, jest, or node.`, 2);
  }
  const detected = detectRunners(root);
  if (detected.length === 0) {
    throw new TouchedTestsError(
      'No test runner detected. Add vitest or jest to package.json, or a "node --test" test script, or pass --runner.',
      4,
    );
  }
  if (detected.length > 1) {
    throw new TouchedTestsError(
      `Multiple test runners detected (${detected.join(", ")}). Pass --runner <name> to choose; refusing to guess.`,
      4,
    );
  }
  return detected[0] as RunnerId;
}

/**
 * Resolve the runner executable from the project's own `node_modules` only.
 * A `vitest`/`jest` found on an arbitrary PATH is never executed: in CI
 * that PATH is attacker- or accident-controlled, and silently running some
 * other binary would report success for tests that never ran.
 *
 * Windows approach (no `shell: true`, ever): `node_modules/.bin/vitest`
 * there is a POSIX shell script and `vitest.cmd` is a batch shim; Node
 * refuses to spawn `.cmd`/`.bat` without a shell (CVE-2024-27980), and a
 * shell would re-open argument-injection through changed filenames.
 * Instead we resolve the runner package's own JS entry point from its
 * `package.json` `bin` field (`vitest` -> `vitest.mjs`, `jest` ->
 * `bin/jest.js`) and execute it with the current Node binary. Arguments
 * stay an argv array on every platform, so dash-leading filenames remain
 * protected by `safeFileArg`. The `.bin` shim is only a POSIX fallback for
 * installs whose package metadata cannot be read; on Windows a shim-only
 * install is a clear exit-4 error, never a shell invocation.
 */
function runnerBin(root: string, runner: RunnerId): string {
  if (runner === "node") return process.execPath;
  const pkgDir = path.join(root, "node_modules", runner);
  try {
    const pkg = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8")) as {
      bin?: string | Record<string, string>;
    };
    const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[runner];
    if (rel) {
      const entry = path.resolve(pkgDir, rel);
      // The entry must stay inside the runner package and be a JS file we
      // can hand to Node; anything else falls through to the shim check.
      if (
        entry.startsWith(pkgDir + path.sep) &&
        /\.(?:mjs|cjs|js)$/.test(entry) &&
        existsSync(entry)
      ) {
        return entry;
      }
    }
  } catch {
    // No readable package metadata: fall through to the .bin shim.
  }
  const local = path.join(root, "node_modules", ".bin", runner);
  if (process.platform === "win32") {
    throw new TouchedTestsError(
      `${runner} JS entry point not found under node_modules/${runner}. Install the project's dependencies first (for example: pnpm install). Refusing to run a "${runner}" found on PATH or through a .cmd shim.`,
      4,
    );
  }
  if (!existsSync(local)) {
    throw new TouchedTestsError(
      `${runner} binary not found at node_modules/.bin/${runner}. Install the project's dependencies first (for example: pnpm install). Refusing to run a "${runner}" found on PATH.`,
      4,
    );
  }
  try {
    accessSync(local, constants.X_OK);
  } catch {
    throw new TouchedTestsError(
      `${runner} binary at node_modules/.bin/${runner} is not executable. Reinstall the project's dependencies.`,
      4,
    );
  }
  return local;
}

/**
 * Make a repo-relative changed-file path safe to pass as a runner argument.
 * A root file literally named `--version` or `--passWithNoTests` must reach
 * the runner as a file, never as a flag. Prefixing `./` is the form both
 * runners accept: verified against real Jest (`--findRelatedTests
 * ./--version.cjs` selects the importing test; `--` also stops flag parsing
 * but Jest then treats the value as a pattern that matches nothing) and real
 * Vitest (`related --run ./--version` selects the importing test, while
 * `related --run -- ./--version` finds no changed files at all).
 */
/**
 * Largest runner command line (in characters, counting a separator per
 * argument) that touched-tests passes as one argv. Windows limits a whole
 * command line to 32,767 characters (CreateProcess); this cap leaves room for
 * the Node binary path and quoting. Above it, selection falls back to the
 * full suite instead of failing to spawn or silently dropping files. The
 * same cap applies on every platform so plans are identical everywhere.
 */
export const MAX_COMMAND_CHARS = 24_000;
export function commandLength(command: string[]): number {
  // +3 per argument: separator and the quotes a Windows shim might add.
  return command.reduce((n, part) => n + part.length + 3, 0);
}

export function safeFileArg(filePath: string): string {
  return filePath.startsWith("-") ? `./${filePath}` : filePath;
}

/**
 * Files that can change the result of every test without being imported by
 * any: related-test selection cannot see that. Jest would report "no related
 * tests" (exit 0) for a change that breaks the whole suite.
 */
const PROJECT_CONFIG =
  /^(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-(?:lock|workspace)\.yaml|yarn\.lock|bun\.lockb?|[jt]sconfig(?:\..+)?\.json|(?:vitest|vite|jest|babel)\.(?:config|workspace)\.\w+|\.babelrc(?:\.\w+)?|\.swcrc|(?:jest|vitest)[.-]setup\.\w+|setupTests\.\w+)$/;
function affectsEveryTest(root: string, file: string): "configuration" | "directory" | undefined {
  // A manual mock replaces a module in tests that never name the mock file.
  if (/(?:^|\/)__mocks__\//.test(file)) return "configuration";
  if (PROJECT_CONFIG.test(path.posix.basename(file))) return "configuration";
  // Git reports a moved submodule (or an untracked nested repository) as one
  // path; the files that changed inside it are unknown here.
  try {
    if (statSync(path.join(root, file)).isDirectory()) return "directory";
  } catch {
    // not on disk
  }
  return undefined;
}

export interface PlanOptions {
  cwd?: string;
  base?: string;
  runner?: string;
  all?: boolean;
}

export function buildPlan(options: PlanOptions = {}): Plan {
  const cwd = options.cwd ?? process.cwd();
  const status = getStatus(cwd, options.base);
  const runner = resolveRunner(status.root, options.runner);
  const changedFiles = [
    ...new Set(status.changes.filter((c) => c.status !== "deleted").map((c) => c.path)),
  ];
  const broad = changedFiles
    .map((file) => ({ file, reason: affectsEveryTest(status.root, file) }))
    .find((entry) => entry.reason !== undefined);
  const counts = {
    added: 0,
    modified: 0,
    deleted: 0,
    renamed: 0,
    files: status.changes.map((c) => c.path),
  };
  for (const c of status.changes) counts[c.status]++;
  // Resolve the binary lazily: "no changes, nothing to run" must not fail
  // just because dependencies are not installed yet.
  let bin: string | undefined;
  const getBin = (): string => (bin ??= runnerBin(status.root, runner));
  const fullSuiteCommand = (): string[] =>
    runner === "vitest" ? [getBin(), "run"] : runner === "jest" ? [getBin()] : [getBin(), "--test"];
  let command: string[] | null;
  let strategy: string;
  let fullSuite = false;
  let note: string | undefined;
  if (options.all) {
    fullSuite = true;
    strategy = "full suite (--all)";
    command = fullSuiteCommand();
  } else if (status.changes.length === 0) {
    strategy = "native related tests";
    command = null;
    note = "No changed files; nothing to run. Use --all to run the full suite.";
  } else if (counts.deleted > 0 || counts.renamed > 0) {
    // Related-test selection works from files that exist. A deleted (or
    // renamed-away) file can break tests that import it, and those tests are
    // unchanged, so selection from the remaining files would never pick
    // them: reporting "nothing to run" would hide a broken suite. Run the
    // full suite instead, and say so.
    fullSuite = true;
    strategy = "full suite (deleted or renamed files)";
    command = fullSuiteCommand();
    note =
      "Deleted or renamed files can break tests that import them, and related-test selection cannot see those tests from the remaining files. Running the full suite instead of reporting nothing to run.";
  } else if (broad && runner !== "node") {
    fullSuite = true;
    strategy =
      broad.reason === "configuration"
        ? "full suite (project configuration or mocks changed)"
        : "full suite (submodule or nested repository changed)";
    command = fullSuiteCommand();
    note = `${printable(broad.file)} can affect tests that do not import it, and related-test selection cannot see those tests. Running the full suite instead.`;
  } else if (runner === "vitest" || runner === "jest") {
    const related =
      runner === "vitest"
        ? // Absolute: Vitest resolves relative paths against its own "root".
          [getBin(), "related", "--run", ...changedFiles.map((file) => `${status.root}/${file}`)]
        : [getBin(), "--findRelatedTests", ...changedFiles.map(safeFileArg)];
    if (commandLength(related) > MAX_COMMAND_CHARS) {
      // Too many changed files for one command line (Windows caps it at
      // 32,767 characters). Splitting into batches would run overlapping
      // suites and merge their results; the full suite is the safe superset.
      fullSuite = true;
      strategy = "full suite (too many changed files for one command line)";
      command = fullSuiteCommand();
      note = `The ${changedFiles.length} changed files exceed the ${MAX_COMMAND_CHARS}-character command-line limit for related-test selection. Running the full suite instead.`;
    } else {
      strategy =
        runner === "vitest"
          ? "native related tests (vitest related)"
          : "native related tests (jest --findRelatedTests)";
      command = related;
    }
  } else {
    fullSuite = true;
    strategy = "full suite fallback (node:test has no related-test selection)";
    command = [getBin(), "--test"];
    note =
      "Node.js test runner does not provide affected-test selection, so the full suite runs. This is a fallback, not a selection.";
  }
  return {
    tool: TOOL_NAME,
    version: VERSION,
    repository: status.root,
    branch: status.branch,
    ...(status.base ? { base: status.base } : {}),
    ...(status.mergeBase ? { mergeBase: status.mergeBase } : {}),
    changes: counts,
    runner,
    strategy,
    fullSuite,
    command,
    ...(note ? { note } : {}),
  };
}

/** Control characters and bidi overrides in file names must not reach the terminal. */
export function printable(text: string): string {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  return text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "\uFFFD");
}
/**
 * Quote one argument for display. A changed file named `$(command)` must not
 * run anything when the printed command is pasted into a shell.
 */
function quoteForDisplay(arg: string): string {
  const text = printable(arg);
  if (/[$`"'!;&|<>*?()[\]{}]|^[~#]/.test(text)) return `'${text.replaceAll("'", "'\\''")}'`;
  return /\s/.test(text) ? JSON.stringify(text) : text;
}

export function displayCommand(command: string[] | null, root: string): string {
  if (!command) return "(none)";
  return command
    .map((part, index) => {
      let shown = part;
      if (index === 0 && part === process.execPath) {
        shown = "node";
      } else if (index === 0 && /\.(?:mjs|cjs|js)$/.test(part)) {
        // Runner JS entry point (…/node_modules/vitest/vitest.mjs): show
        // the tool name, not the internal entry path.
        shown = path.basename(part).replace(/\.(?:mjs|cjs|js)$/, "");
      } else if (path.isAbsolute(part)) {
        // Only absolute paths are relativized. Relativizing a bare
        // argument ("related", "--run") would resolve it against the
        // process cwd and corrupt the displayed command on Windows.
        const rel = path.relative(root, part);
        // Changed files use "/" on every system, as git reports them.
        if (rel && !rel.startsWith(".."))
          shown = safeFileArg(part.includes("\\") ? rel : rel.replaceAll("\\", "/"));
      }
      return quoteForDisplay(shown);
    })
    .join(" ");
}

export function formatPlan(plan: Plan, color = false): string {
  const paint = (code: string, s: string): string => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const lines = [
    paint("1", "touched-tests"),
    "Repository",
    `  Branch: ${printable(plan.branch)}`,
    ...(plan.base ? [`  Base: ${printable(plan.base)}`] : []),
    ...(plan.mergeBase ? [`  Merge base: ${plan.mergeBase}`] : []),
    "Changes",
    `  Modified: ${plan.changes.modified}`,
    `  Added: ${plan.changes.added}`,
    `  Deleted: ${plan.changes.deleted}`,
    `  Renamed: ${plan.changes.renamed}`,
    "Detected runner",
    `  ${plan.runner}`,
    "Test selection",
    `  Strategy: ${plan.strategy}`,
    `  Changed files: ${plan.changes.files.length}`,
    `  Full suite required: ${plan.fullSuite ? "yes" : "no"}`,
    "Execution",
    "  Command:",
    `  ${displayCommand(plan.command, plan.repository)}`,
  ];
  if (plan.note) lines.push(plan.note);
  return lines.join("\n");
}

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

/**
 * Did the runner report that no test was selected / exists, as opposed to
 * tests failing? Patterns are the runners' own messages (verified against
 * Jest 30 and Vitest 5), and a run summary must be absent so a failing test
 * that merely prints similar text is never reclassified. The runner's exit
 * code must agree too: Vitest exits non-zero without a summary when, for
 * example, a coverage threshold fails, and that is a failure.
 */
function detectNoTestsFound(
  runner: RunnerId,
  fullSuite: boolean,
  output: string,
  code: number | null,
): boolean {
  const text = output.replace(ANSI_PATTERN, "");
  // At the start of a line: text that a test logs is indented. With
  // passWithNoTests the runners exit 0, but still nothing was verified.
  if (runner === "jest") {
    if (/^(?:PASS|FAIL) |Test Suites:/m.test(text)) return false;
    return code === 1
      ? /^No tests found, exiting with code 1\r?\nRun with `--passWithNoTests`/m.test(text)
      : code === 0 && /^No tests found, exiting with code 0\b/m.test(text);
  }
  if (runner === "vitest") {
    if (/Test Files\s/.test(text)) return false;
    if (new RegExp(`^No test files found, exiting with code ${code}\\b`, "m").test(text))
      return true;
    // "No affected test files found" (Vitest 5).
    return !fullSuite && code === 0 && /^No (?:affected )?test files found/m.test(text);
  }
  // node --test exits 0 even when it discovers no tests.
  return fullSuite && /(?:ℹ tests 0\b|^# tests 0$)/m.test(text);
}

/** The line of the runner's summary that counts passed tests, if above zero. */
const PASSED_TESTS: Record<RunnerId, RegExp> = {
  jest: /^Tests: .*\b[1-9]\d* passed/m,
  vitest: /^\s*Tests\s.*\b[1-9]\d* passed/m,
  node: /^(?:ℹ|#) pass [1-9]/m,
};

export interface ExecuteOptions {
  timeoutMs?: number;
  capture?: boolean;
}
/** Exit code of an interrupted run: 128 + signal number, as shells do. */
const SIGNAL_EXIT_CODES: Partial<Record<NodeJS.Signals, number>> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGQUIT: 131,
  SIGPIPE: 141,
  SIGTERM: 143,
};
/** How long the output may stay open after the runner itself has exited. */
const OUTPUT_GRACE_MS = 2000;

export async function executePlan(plan: Plan, options: ExecuteOptions = {}): Promise<RunResult> {
  const timeoutMs = validateTimeoutMs(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  if (!plan.command) {
    return {
      plan,
      executed: false,
      runnerExitCode: null,
      exitCode: 0,
      durationMs: 0,
      timedOut: false,
      noTestsFound: false,
      testsConfirmed: false,
      signal: null,
    };
  }
  const [bin, ...args] = plan.command as [string, ...string[]];
  // A JS entry point (the Windows-safe runner resolution, also used on
  // POSIX) runs through the current Node binary; argv stays an array.
  const isJsEntry = /\.(?:mjs|cjs|js)$/.test(bin) && bin !== process.execPath;
  const spawnBin = isJsEntry ? process.execPath : bin;
  const spawnArgs = isJsEntry ? [bin, ...args] : args;
  // Set while this tool itself runs under node --test; the runner would then
  // take itself for a test file and run nothing.
  const env = { ...process.env };
  delete env["NODE_TEST_CONTEXT"];
  const started = Date.now();
  return await new Promise<RunResult>((resolve) => {
    const child = spawn(spawnBin, spawnArgs, {
      cwd: plan.repository,
      shell: false,
      // Own process group, so timeout/signal handling can reach the runner
      // and anything it spawned instead of leaving orphans behind.
      detached: process.platform !== "win32",
      // Always pipe (and forward live) so "no tests found" can be told apart
      // from "tests failed" in the runner's own output.
      // No input: a runner waiting for it would only end at the timeout.
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    const killTree = (signal: NodeJS.Signals): void => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, signal);
        else if (child.pid && child.exitCode === null) {
          // Windows has no process groups: end the tree while its root lives.
          const taskkill = path.join(
            process.env["SystemRoot"] ?? "C:\\Windows",
            "System32",
            "taskkill.exe",
          );
          const r = spawnSync(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            shell: false,
            timeout: 5000,
          });
          if (r.status !== 0) child.kill(signal);
        }
      } catch {
        try {
          child.kill(signal);
        } catch {
          // already gone
        }
      }
    };
    /**
     * The runner can exit while something it started ignores the signal.
     * Give the rest of the group a moment, then end it.
     */
    const reapGroup = async (): Promise<void> => {
      if (!child.pid || process.platform === "win32") return;
      const deadline = Date.now() + 1000;
      while (Date.now() < deadline) {
        try {
          process.kill(-child.pid, 0);
        } catch {
          return; // nobody left
        }
        await new Promise((res) => setTimeout(res, 25));
      }
      killTree("SIGKILL");
    };
    let timedOut = false;
    let interruptedBy: NodeJS.Signals | null = null;
    let killTimer: NodeJS.Timeout | undefined;
    let outputTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree("SIGTERM");
      killTimer = setTimeout(() => killTree("SIGKILL"), 2000);
    }, timeoutMs);
    // Forward signals to the runner's process group. Without this, Ctrl-C
    // kills this process and leaves the detached runner orphaned. A second
    // signal escalates to SIGKILL.
    const onSignal = (signal: NodeJS.Signals): void => {
      if (interruptedBy) {
        killTree("SIGKILL");
        return;
      }
      interruptedBy = signal;
      killTree(signal === "SIGPIPE" ? "SIGTERM" : signal);
      killTimer = setTimeout(() => killTree("SIGKILL"), 5000);
    };
    const signals: NodeJS.Signals[] = ["SIGHUP", "SIGINT", "SIGTERM"];
    if (process.platform !== "win32") signals.push("SIGQUIT");
    for (const signal of signals) process.on(signal, onSignal);
    // The reader of our output is gone ("| head"): nobody waits for the rest.
    // Any other failure (full disk) also ends the run, as an error.
    let outputFailed = false;
    const onOutputError = (err: NodeJS.ErrnoException): void => {
      outputFailed ||= err.code !== "EPIPE";
      if (!interruptedBy) onSignal("SIGPIPE");
    };
    process.stdout.on("error", onOutputError);
    process.stderr.on("error", onOutputError);
    const cleanup = (): void => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearTimeout(outputTimer);
      for (const signal of signals) process.removeListener(signal, onSignal);
      process.stdout.removeListener("error", onOutputError);
      process.stderr.removeListener("error", onOutputError);
    };
    // "close" waits for every process that inherited the output, including
    // one that left the group and that no signal of ours can reach.
    child.on("exit", () => {
      clearTimeout(timer);
      outputTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, OUTPUT_GRACE_MS);
    });
    let outputTail = "";
    let testsConfirmed = false;
    const forward =
      (target: NodeJS.WriteStream) =>
      (d: Buffer): void => {
        target.write(d);
        outputTail = (outputTail + d.toString("utf8")).slice(-65_536);
        // Checked as it arrives: a long coverage table can follow it.
        testsConfirmed ||= PASSED_TESTS[plan.runner].test(
          outputTail.slice(-d.length - 1000).replace(ANSI_PATTERN, ""),
        );
      };
    child.stdout?.on("data", forward(options.capture ? process.stderr : process.stdout));
    child.stderr?.on("data", forward(process.stderr));
    let settled = false;
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      process.stderr.write(
        `Could not start runner "${bin}": ${err.message}. Install project dependencies first.\n`,
      );
      resolve({
        plan,
        executed: true,
        runnerExitCode: null,
        exitCode: 5,
        durationMs: Date.now() - started,
        timedOut,
        noTestsFound: false,
        testsConfirmed: false,
        signal: interruptedBy,
      });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      const noTestsFound = detectNoTestsFound(plan.runner, plan.fullSuite, outputTail, code);
      let exitCode: number;
      if (timedOut || outputFailed) exitCode = 5;
      else if (interruptedBy) exitCode = SIGNAL_EXIT_CODES[interruptedBy] ?? 5;
      else if (noTestsFound && !plan.fullSuite) {
        // Changed files with no related tests (e.g. README only): not a test
        // failure. Exit 0, but flagged so callers can warn that nothing was
        // verified. Jest exits 1 here; Vitest exits 0.
        exitCode = 0;
      } else if (noTestsFound && plan.fullSuite) {
        // The full suite contains no tests at all: a runner/configuration
        // problem, not passing tests and not failing tests.
        exitCode = 4;
      } else if (code === 0) exitCode = 0;
      else if (code === null)
        exitCode = 5; // runner died by a signal we did not send
      else exitCode = 1;
      const result: RunResult = {
        plan,
        executed: true,
        runnerExitCode: code,
        exitCode,
        durationMs: Date.now() - started,
        timedOut,
        noTestsFound,
        testsConfirmed,
        signal: interruptedBy,
      };
      // Signals stay handled until the group is gone: a second Ctrl-C must
      // kill what is left, not just this process.
      const reaped = timedOut || interruptedBy ? reapGroup() : Promise.resolve();
      void reaped.then(() => {
        cleanup();
        resolve(result);
      });
    });
  });
}

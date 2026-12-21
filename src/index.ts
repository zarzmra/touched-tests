import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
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
  /** Signal (SIGINT/SIGTERM) received by this process and forwarded to the runner, if any. */
  signal: string | null;
}

function git(cwd: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
  if (r.error) throw new TouchedTestsError(`Could not run git: ${r.error.message}`, 3);
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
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

export function getStatus(cwd: string, base?: string): RepoStatus {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0)
    throw new TouchedTestsError(`Not a git repository: ${cwd}. Run inside a git working tree.`, 3);
  const root = top.stdout.trim();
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
    changes = parseNameStatusZ(git(root, ["diff", "--name-status", "-M", "-z", mergeBase]).stdout);
  } else {
    const head = git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    changes =
      head.status === 0
        ? parseNameStatusZ(git(root, ["diff", "--name-status", "-M", "-z", "HEAD"]).stdout)
        : [
            ...parseNameStatusZ(
              git(root, ["diff", "--name-status", "-M", "-z", "--cached"]).stdout,
            ),
            ...parseNameStatusZ(git(root, ["diff", "--name-status", "-M", "-z"]).stdout),
          ];
  }
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"])
    .stdout.split("\0")
    .filter(Boolean)
    .filter((p) => !changes.some((c) => c.path === p))
    .map((p): Change => ({ status: "added", path: p }));
  return {
    root,
    branch,
    ...(base ? { base } : {}),
    ...(mergeBase ? { mergeBase } : {}),
    changes: [...changes, ...untracked],
  };
}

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
      "vitest.config.ts",
      "vitest.config.js",
      "vitest.config.mjs",
      "vitest.workspace.ts",
    ]) ||
    /\bvitest\b/.test(testScript)
  )
    found.push("vitest");
  if (
    deps["jest"] ||
    pkg["jest"] !== undefined ||
    hasConfig(["jest.config.ts", "jest.config.js", "jest.config.mjs", "jest.config.json"]) ||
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
  if (requested) {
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
  const changedFiles = status.changes.filter((c) => c.status !== "deleted").map((c) => c.path);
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
  } else if (runner === "vitest" || runner === "jest") {
    const related =
      runner === "vitest"
        ? [getBin(), "related", "--run", ...changedFiles.map(safeFileArg)]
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
        if (rel && !rel.startsWith("..")) shown = rel;
      }
      return /\s/.test(shown) ? JSON.stringify(shown) : shown;
    })
    .join(" ");
}

export function formatPlan(plan: Plan, color = false): string {
  const paint = (code: string, s: string): string => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const lines = [
    paint("1", "touched-tests"),
    "Repository",
    `  Branch: ${plan.branch}`,
    ...(plan.base ? [`  Base: ${plan.base}`] : []),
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
 * that merely prints similar text is never reclassified.
 */
function detectNoTestsFound(runner: RunnerId, fullSuite: boolean, output: string): boolean {
  const text = output.replace(ANSI_PATTERN, "");
  if (runner === "jest") {
    return /No tests found, exiting with code 1/.test(text) && !/Test Suites:/.test(text);
  }
  if (runner === "vitest") {
    if (fullSuite) return /No test files found, exiting with code 1/.test(text);
    return /No affected test files found/.test(text) && !/Test Files\s/.test(text);
  }
  // node --test exits 0 even when it discovers no tests.
  return fullSuite && /(?:ℹ tests 0\b|^# tests 0$)/m.test(text);
}

export interface ExecuteOptions {
  timeoutMs?: number;
  capture?: boolean;
}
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
      signal: null,
    };
  }
  const [bin, ...args] = plan.command as [string, ...string[]];
  // A JS entry point (the Windows-safe runner resolution, also used on
  // POSIX) runs through the current Node binary; argv stays an array.
  const isJsEntry = /\.(?:mjs|cjs|js)$/.test(bin) && bin !== process.execPath;
  const spawnBin = isJsEntry ? process.execPath : bin;
  const spawnArgs = isJsEntry ? [bin, ...args] : args;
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
      stdio: "pipe",
    });
    const killTree = (signal: NodeJS.Signals): void => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // already gone
        }
      }
    };
    let timedOut = false;
    let interruptedBy: NodeJS.Signals | null = null;
    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree("SIGTERM");
      killTimer = setTimeout(() => killTree("SIGKILL"), 2000);
    }, timeoutMs);
    // Forward SIGINT/SIGTERM to the runner's process group. Without this,
    // Ctrl-C kills this process and leaves the detached runner orphaned.
    // A second signal escalates to SIGKILL.
    const onSignal = (signal: NodeJS.Signals): void => {
      if (interruptedBy) {
        killTree("SIGKILL");
        return;
      }
      interruptedBy = signal;
      killTree(signal);
      killTimer = setTimeout(() => killTree("SIGKILL"), 5000);
    };
    const onSigint = (): void => onSignal("SIGINT");
    const onSigterm = (): void => onSignal("SIGTERM");
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    const cleanup = (): void => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      process.removeListener("SIGINT", onSigint);
      process.removeListener("SIGTERM", onSigterm);
    };
    let outputTail = "";
    const forward =
      (target: NodeJS.WriteStream) =>
      (d: Buffer): void => {
        target.write(d);
        outputTail = (outputTail + d.toString("utf8")).slice(-65_536);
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
        signal: interruptedBy,
      });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const noTestsFound = detectNoTestsFound(plan.runner, plan.fullSuite, outputTail);
      let exitCode: number;
      if (timedOut) exitCode = 5;
      else if (interruptedBy === "SIGINT") exitCode = 130;
      else if (interruptedBy === "SIGTERM") exitCode = 143;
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
      resolve({
        plan,
        executed: true,
        runnerExitCode: code,
        exitCode,
        durationMs: Date.now() - started,
        timedOut,
        noTestsFound,
        signal: interruptedBy,
      });
    });
  });
}

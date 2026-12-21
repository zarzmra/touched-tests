import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** Product name approved by the owner on 2026-12-21. */
export const TOOL_NAME = "touched-tests";
export const VERSION = "0.1.0";

export type RunnerId = "vitest" | "jest" | "node";
export class TouchedTestsError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode: number) {
    super(message);
    this.exitCode = exitCode;
  }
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
  changes: Change[];
}
export interface Plan {
  tool: string;
  version: string;
  repository: string;
  branch: string;
  base?: string;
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

export function getStatus(cwd: string, base?: string): RepoStatus {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.status !== 0)
    throw new TouchedTestsError(`Not a git repository: ${cwd}. Run inside a git working tree.`, 3);
  const root = top.stdout.trim();
  const branchOut = git(root, ["branch", "--show-current"]);
  const branch = branchOut.stdout.trim() || "(detached HEAD)";
  let changes: Change[];
  if (base) {
    const verify = git(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
    if (verify.status !== 0) {
      throw new TouchedTestsError(
        `Git reference not found: ${base}. Fetch it yourself or pass an existing --base (this tool never fetches).`,
        3,
      );
    }
    changes = parseNameStatus(git(root, ["diff", "--name-status", "-M", base]).stdout);
  } else {
    const head = git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
    changes =
      head.status === 0
        ? parseNameStatus(git(root, ["diff", "--name-status", "-M", "HEAD"]).stdout)
        : [
            ...parseNameStatus(git(root, ["diff", "--name-status", "-M", "--cached"]).stdout),
            ...parseNameStatus(git(root, ["diff", "--name-status", "-M"]).stdout),
          ];
  }
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard"])
    .stdout.split("\n")
    .filter(Boolean)
    .filter((p) => !changes.some((c) => c.path === p))
    .map((p): Change => ({ status: "added", path: p }));
  return { root, branch, ...(base ? { base } : {}), changes: [...changes, ...untracked] };
}

export function detectRunners(root: string): RunnerId[] {
  const found: RunnerId[] = [];
  let pkg: Record<string, unknown> = {};
  try {
    pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as Record<
      string,
      unknown
    >;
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
  const testScript = scripts["test"] ?? "";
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

function runnerBin(root: string, runner: RunnerId): string {
  if (runner === "node") return process.execPath;
  const local = path.join(root, "node_modules", ".bin", runner);
  return existsSync(local) ? local : runner;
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
  const bin = runnerBin(status.root, runner);
  let command: string[] | null;
  let strategy: string;
  let fullSuite = false;
  let note: string | undefined;
  if (options.all) {
    fullSuite = true;
    strategy = "full suite (--all)";
    command = runner === "vitest" ? [bin, "run"] : runner === "jest" ? [bin] : [bin, "--test"];
  } else if (changedFiles.length === 0) {
    strategy = "native related tests";
    command = null;
    note = "No changed files; nothing to run. Use --all to run the full suite.";
  } else if (runner === "vitest") {
    strategy = "native related tests (vitest related)";
    command = [bin, "related", "--run", ...changedFiles];
  } else if (runner === "jest") {
    strategy = "native related tests (jest --findRelatedTests)";
    command = [bin, "--findRelatedTests", ...changedFiles];
  } else {
    fullSuite = true;
    strategy = "full suite fallback (node:test has no related-test selection)";
    command = [bin, "--test"];
    note =
      "Node.js test runner does not provide affected-test selection, so the full suite runs. This is a fallback, not a selection.";
  }
  return {
    tool: TOOL_NAME,
    version: VERSION,
    repository: status.root,
    branch: status.branch,
    ...(status.base ? { base: status.base } : {}),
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
    .map((part) => {
      const rel = path.relative(root, part);
      const shown = rel && !rel.startsWith("..") ? rel : part === process.execPath ? "node" : part;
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

export interface ExecuteOptions {
  timeoutMs?: number;
  capture?: boolean;
}
export async function executePlan(plan: Plan, options: ExecuteOptions = {}): Promise<RunResult> {
  if (!plan.command) {
    return {
      plan,
      executed: false,
      runnerExitCode: null,
      exitCode: 0,
      durationMs: 0,
      timedOut: false,
    };
  }
  const [bin, ...args] = plan.command as [string, ...string[]];
  const started = Date.now();
  return await new Promise<RunResult>((resolve) => {
    const child = spawn(bin, args, {
      cwd: plan.repository,
      shell: false,
      detached: process.platform !== "win32",
      stdio: options.capture ? "pipe" : "inherit",
    });
    const killTree = (signal: NodeJS.Signals): void => {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        child.kill(signal);
      }
    };
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const timeoutMs = options.timeoutMs ?? 600000;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree("SIGTERM");
      killTimer = setTimeout(() => killTree("SIGKILL"), 2000);
    }, timeoutMs);
    if (options.capture) {
      child.stdout?.on("data", (d: Buffer) => process.stderr.write(d));
      child.stderr?.on("data", (d: Buffer) => process.stderr.write(d));
    }
    child.on("error", (err) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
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
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      const runnerExitCode = code;
      const exitCode = timedOut ? 5 : code === 0 ? 0 : 1;
      resolve({
        plan,
        executed: true,
        runnerExitCode,
        exitCode,
        durationMs: Date.now() - started,
        timedOut,
      });
    });
  });
}

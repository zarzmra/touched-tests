import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TouchedTestsError,
  buildPlan,
  detectRunners,
  displayCommand,
  executePlan,
  formatPlan,
  getStatus,
  parseNameStatus,
  parseNameStatusZ,
  resolveRunner,
  validateTimeoutMs,
  type Plan,
  type RunResult,
  type RunnerId,
} from "../src/index.js";
import { isEntryPoint, main } from "../src/cli.js";

/**
 * Branch-coverage tests that must also run on Windows CI, where the POSIX
 * signal/symlink tests are skipped and branch coverage drops. Everything
 * here is platform-independent: real temporary git repositories, fake
 * runners installed as JS-entry packages (the Windows-safe form), and a
 * partial mock only for outcomes a real cross-platform runner cannot
 * produce on demand (forwarded signal, generic non-TouchedTestsError).
 * The mock delegates to the real implementations by default.
 */
vi.mock("../src/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/index.js")>();
  return {
    ...actual,
    getStatus: vi.fn(actual.getStatus),
    buildPlan: vi.fn(actual.buildPlan),
    executePlan: vi.fn(actual.executePlan),
  };
});

const getStatusMock = vi.mocked(getStatus);
const buildPlanMock = vi.mocked(buildPlan);
const executePlanMock = vi.mocked(executePlan);
const actualGetStatus = getStatusMock.getMockImplementation();
const actualBuildPlan = buildPlanMock.getMockImplementation();
const actualExecutePlan = executePlanMock.getMockImplementation();

const projectRoot = process.cwd();
const argv = (...args: string[]) => ["node", "touched-tests", ...args];
let cwd: string;

beforeEach(() => {
  cwd = process.cwd();
});
afterEach(() => {
  process.chdir(cwd);
  process.exitCode = undefined;
  vi.restoreAllMocks();
  // restoreAllMocks must not leave the partial mock without its real
  // implementations (or with a queued mockImplementationOnce).
  if (actualGetStatus) getStatusMock.mockReset().mockImplementation(actualGetStatus);
  if (actualBuildPlan) buildPlanMock.mockReset().mockImplementation(actualBuildPlan);
  if (actualExecutePlan) executePlanMock.mockReset().mockImplementation(actualExecutePlan);
});

interface CaptureResult {
  code: number;
  out: string;
  err: string;
  stdout: string;
  stderr: string;
}

/** Run main() capturing console.* and direct stream writes (Commander, runner). */
async function capture(
  args: string[],
  opts: { isTTY?: boolean; noColor?: string } = {},
): Promise<CaptureResult> {
  const out: string[] = [];
  const err: string[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => err.push(a.join(" ")));
  const writeSpy =
    (sink: string[]) =>
    (chunk: unknown, ...rest: unknown[]): boolean => {
      sink.push(String(chunk));
      const cb = rest.find((r) => typeof r === "function") as (() => void) | undefined;
      cb?.();
      return true;
    };
  vi.spyOn(process.stdout, "write").mockImplementation(
    writeSpy(stdout) as typeof process.stdout.write,
  );
  vi.spyOn(process.stderr, "write").mockImplementation(
    writeSpy(stderr) as typeof process.stderr.write,
  );
  const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  const previousNoColor = process.env["NO_COLOR"];
  if (opts.isTTY !== undefined)
    Object.defineProperty(process.stdout, "isTTY", { value: opts.isTTY, configurable: true });
  if (opts.noColor !== undefined) process.env["NO_COLOR"] = opts.noColor;
  else delete process.env["NO_COLOR"];
  try {
    const code = await main(argv(...args));
    return {
      code,
      out: out.join("\n"),
      err: err.join("\n"),
      stdout: stdout.join(""),
      stderr: stderr.join(""),
    };
  } finally {
    if (ttyDescriptor) Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
    else delete (process.stdout as { isTTY?: boolean }).isTTY;
    if (previousNoColor === undefined) delete process.env["NO_COLOR"];
    else process.env["NO_COLOR"] = previousNoColor;
  }
}

function git(dir: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

async function writeFiles(dir: string, files: Record<string, string>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
}

async function repo(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-branches-"));
  await writeFiles(dir, files);
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "test@example.invalid"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "init"]);
  return dir;
}

async function plainDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-plain-"));
  await writeFiles(dir, files);
  return dir;
}

/** Install a fake runner as a JS-entry package (spawnable on Windows too). */
async function fakeRunner(dir: string, runner: RunnerId, body: string): Promise<void> {
  const pkgDir = path.join(dir, "node_modules", runner);
  await mkdir(pkgDir, { recursive: true });
  await writeFile(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: runner, version: "0.0.0-fake", bin: { [runner]: `./${runner}.cjs` } }),
  );
  await writeFile(path.join(pkgDir, `${runner}.cjs`), body);
}

const nodeProject = {
  ".gitignore": "node_modules/\n",
  "package.json": JSON.stringify({
    name: "fixture",
    type: "module",
    scripts: { test: "node --test" },
  }),
  "src/math.js": "export const add = (a, b) => a + b;\n",
  "tests/math.test.js":
    'import { test } from "node:test";\nimport assert from "node:assert";\nimport { add } from "../src/math.js";\ntest("add", () => assert.equal(add(1, 2), 3));\n',
};
const vitestProject = {
  ".gitignore": "node_modules/\n",
  "package.json": JSON.stringify({
    name: "fixture",
    type: "module",
    devDependencies: { vitest: "5.1.2" },
  }),
  "src/math.js": "export const add = (a, b) => a + b;\n",
  "tests/math.test.js":
    'import { expect, test } from "vitest";\ntest("add", () => expect(1 + 2).toBe(3));\n',
};

async function touchMath(dir: string): Promise<void> {
  await writeFile(path.join(dir, "src/math.js"), "export const add = (a, b) => a + b + 0;\n");
}

function craftedPlan(
  dir: string,
  runner: RunnerId,
  fullSuite: boolean,
  command: string[] | null,
): Plan {
  return {
    tool: "touched-tests",
    version: "0.1.0",
    repository: dir,
    branch: "main",
    changes: { added: 0, modified: 1, deleted: 0, renamed: 0, files: ["src/math.js"] },
    runner,
    strategy: "crafted for executePlan branch tests",
    fullSuite,
    command,
  };
}

/** A node script fixture printing fixed output and exiting with a fixed code. */
async function scriptFixture(
  dir: string,
  name: string,
  stdout: string,
  exitCode: number,
  stderr = "",
): Promise<string> {
  const file = path.join(dir, name);
  await writeFile(
    file,
    `process.stdout.write(${JSON.stringify(stdout)});\n` +
      `process.stderr.write(${JSON.stringify(stderr)});\n` +
      `process.exitCode = ${exitCode};\n`,
  );
  return file;
}

describe("cli main: help, version, usage errors, exitCode restoration", () => {
  it("empty argv and bare node exit 2 with help on stderr", async () => {
    const empty = await capture([]);
    expect(empty.code).toBe(2);
    expect(empty.err).toContain("status");
    expect(empty.err).toContain("plan");
    expect(empty.err).toContain("run");
    expect((await capture(["--unknown"])).code).toBe(2);
    expect((await capture(["bogus-command"])).code).toBe(2);
  });

  it("help/version/subcommand help exit 0 and write to stdout", async () => {
    const help = await capture(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("status");
    const version = await capture(["--version"]);
    expect(version.code).toBe(0);
    expect(version.stdout.trim()).toBe("0.1.0");
    const runHelp = await capture(["run", "--help"]);
    expect(runHelp.code).toBe(0);
    expect(runHelp.stdout).toContain("--timeout");
    expect(runHelp.stdout).toContain("--dry-run");
    const helpPlan = await capture(["help", "plan"]);
    expect(helpPlan.code).toBe(0);
    expect(helpPlan.stdout).toContain("--runner");
  });

  it("restores the previous process.exitCode", async () => {
    process.exitCode = 7;
    const r = await capture(["--version"]);
    expect(r.code).toBe(0);
    expect(process.exitCode).toBe(7);
  });

  it("invalid --format is exit 2 with a message on every command", async () => {
    for (const cmd of ["status", "plan", "run"]) {
      const r = await capture([cmd, "--format", "yaml"]);
      expect(r.code, cmd).toBe(2);
      expect(r.err).toContain('Invalid --format "yaml"');
    }
  });

  it("invalid --timeout values are exit 2 before anything runs", async () => {
    const dir = await repo(nodeProject);
    process.chdir(dir);
    for (const bad of ["0", "-1", "1.5", "abc", "86400001"]) {
      const r = await capture(["run", "--timeout", bad]);
      expect(r.code, bad).toBe(2);
      expect(r.err).toContain("Invalid --timeout");
    }
  });

  it("isEntryPoint: real cli path is true, other/missing paths are false", () => {
    expect(isEntryPoint(path.join(projectRoot, "src", "cli.ts"))).toBe(true);
    expect(isEntryPoint(path.join(projectRoot, "package.json"))).toBe(false);
    expect(isEntryPoint("/definitely/not/here/cli.js")).toBe(false);
    const saved = process.argv[1];
    try {
      process.argv[1] = undefined as unknown as string;
      expect(isEntryPoint()).toBe(false);
    } finally {
      process.argv[1] = saved as string;
    }
  });
});

describe("cli status: base, merge base, renames", () => {
  it("terminal and JSON show base, merge base, and from -> path", async () => {
    const dir = await repo({
      ...nodeProject,
      "src/old-name.js": "export const x = 1;\n",
    });
    git(dir, ["mv", "src/old-name.js", "src/new-name.js"]);
    await touchMath(dir);
    const head = git(dir, ["rev-parse", "HEAD"]).trim();
    process.chdir(dir);

    const term = await capture(["status", "--base", "HEAD"]);
    expect(term.code).toBe(0);
    expect(term.out).toContain("Branch: main");
    expect(term.out).toContain("Base: HEAD");
    expect(term.out).toContain(`Merge base: ${head}`);
    expect(term.out).toContain("renamed  src/old-name.js -> src/new-name.js");
    expect(term.out).toContain("modified  src/math.js");

    const json = await capture(["status", "--base", "HEAD", "--format", "json"]);
    expect(json.code).toBe(0);
    const parsed = JSON.parse(json.out) as {
      base: string;
      mergeBase: string;
      changes: { status: string; path: string; from?: string }[];
    };
    expect(parsed.base).toBe("HEAD");
    expect(parsed.mergeBase).toBe(head);
    expect(parsed.changes).toContainEqual({
      status: "renamed",
      from: "src/old-name.js",
      path: "src/new-name.js",
    });

    const noBase = await capture(["status"]);
    expect(noBase.code).toBe(0);
    expect(noBase.out).not.toContain("Base:");
    expect(noBase.out).not.toContain("Merge base:");
  });

  it("missing base reference and non-repo are exit 3 with messages", async () => {
    const dir = await repo(nodeProject);
    process.chdir(dir);
    const missing = await capture(["status", "--base", "no-such-ref"]);
    expect(missing.code).toBe(3);
    expect(missing.err).toContain("Git reference not found: no-such-ref");

    const plain = await plainDir({ "file.txt": "x\n" });
    process.chdir(plain);
    const notRepo = await capture(["status"]);
    expect(notRepo.code).toBe(3);
    expect(notRepo.err).toContain("Not a git repository");
    expect((await capture(["plan"])).code).toBe(3);
    expect((await capture(["run"])).code).toBe(3);
  });
});

describe("cli plan: runner/base combinations and color", () => {
  it("detects the runner when --runner is omitted; --base reaches the plan", async () => {
    const dir = await repo(nodeProject);
    await touchMath(dir);
    process.chdir(dir);

    const detected = await capture(["plan"]);
    expect(detected.code).toBe(0);
    expect(detected.out).toContain("node");
    expect(detected.out).toContain("Use `run` to execute the plan.");

    const withBase = await capture(["plan", "--base", "HEAD", "--format", "json"]);
    expect(withBase.code).toBe(0);
    const parsed = JSON.parse(withBase.out) as { base: string; mergeBase: string; runner: string };
    expect(parsed.base).toBe("HEAD");
    expect(parsed.mergeBase).toMatch(/^[0-9a-f]{40}$/);
    expect(parsed.runner).toBe("node");

    const explicit = await capture(["plan", "--runner", "node", "--all", "--format", "json"]);
    expect(JSON.parse(explicit.out).fullSuite).toBe(true);
  });

  it("unknown runner is exit 2; missing runner is exit 4", async () => {
    const dir = await repo({ "package.json": "{}", "src/a.js": "export const a = 1;\n" });
    await writeFile(path.join(dir, "src/a.js"), "export const a = 2;\n");
    process.chdir(dir);
    const unknown = await capture(["plan", "--runner", "mocha"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain('Unknown runner "mocha"');
    const missing = await capture(["plan"]);
    expect(missing.code).toBe(4);
    expect(missing.err).toContain("No test runner detected");
  });

  it("color only on a TTY without NO_COLOR (plan, dry-run, run)", async () => {
    const dir = await repo(nodeProject);
    await touchMath(dir);
    process.chdir(dir);

    const tty = await capture(["plan", "--runner", "node"], { isTTY: true });
    expect(tty.out).toContain("\x1b[1mtouched-tests\x1b[0m");
    const noColor = await capture(["plan", "--runner", "node"], { isTTY: true, noColor: "1" });
    expect(noColor.out).not.toContain("\x1b[");
    const piped = await capture(["plan", "--runner", "node"], { isTTY: false });
    expect(piped.out).not.toContain("\x1b[");

    const dryTty = await capture(["run", "--runner", "node", "--dry-run"], { isTTY: true });
    expect(dryTty.out).toContain("\x1b[1m");
    expect(dryTty.out).toContain("Dry run: nothing executed.");
    const dryNoColor = await capture(["run", "--runner", "node", "--dry-run"], {
      isTTY: true,
      noColor: "1",
    });
    expect(dryNoColor.out).not.toContain("\x1b[");

    const runTty = await capture(["run", "--runner", "node", "--all"], { isTTY: true });
    expect(runTty.code).toBe(0);
    expect(runTty.out).toContain("\x1b[1m");
    const runNoColor = await capture(["run", "--runner", "node", "--all"], {
      isTTY: true,
      noColor: "1",
    });
    expect(runNoColor.code).toBe(0);
    expect(runNoColor.out).not.toContain("\x1b[");
  });
});

describe("cli run: dry-run, execution, notes, no-tests, timeout", () => {
  it("dry-run terminal/JSON with and without --base/--runner", async () => {
    const dir = await repo(nodeProject);
    await touchMath(dir);
    process.chdir(dir);

    const dry = await capture(["run", "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("Dry run: nothing executed.");
    const dryJson = await capture(["run", "--dry-run", "--base", "HEAD", "--format", "json"]);
    const parsed = JSON.parse(dryJson.out) as {
      executed: boolean;
      exitCode: number;
      plan: { base: string; mergeBase: string };
    };
    expect(parsed.executed).toBe(false);
    expect(parsed.exitCode).toBe(0);
    expect(parsed.plan.base).toBe("HEAD");
    expect(parsed.plan.mergeBase).toMatch(/^[0-9a-f]{40}$/);
  });

  it("related run prints the selected-tests note; JSON shows display command", async () => {
    const dir = await repo(vitestProject);
    await fakeRunner(dir, "vitest", 'console.log("1 passed");\n');
    await touchMath(dir);
    process.chdir(dir);

    const term = await capture(["run"]);
    expect(term.code).toBe(0);
    expect(term.out).toContain("Finished in");
    expect(term.out).toContain("Runner exit code: 0.");
    expect(term.out).toContain(
      "Note: only the selected tests ran; this does not prove the full suite passes.",
    );
    expect(term.stdout).toContain("1 passed");

    const json = await capture(["run", "--format", "json"]);
    expect(json.code).toBe(0);
    const parsed = JSON.parse(json.out) as {
      executed: boolean;
      command: string;
      noTestsFound: boolean;
    };
    expect(parsed.executed).toBe(true);
    expect(parsed.command).toBe("vitest related --run src/math.js");
    expect(parsed.noTestsFound).toBe(false);
    // Captured runner output goes to stderr so stdout stays parseable JSON.
    expect(json.stderr).toContain("1 passed");
  });

  it("failing runner maps to exit 1 and keeps its own exit code in the message", async () => {
    const dir = await repo(vitestProject);
    await fakeRunner(dir, "vitest", 'console.error("1 failed");\nprocess.exitCode = 3;\n');
    await touchMath(dir);
    process.chdir(dir);
    const r = await capture(["run"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("Runner exit code: 3.");
    expect(r.stderr).toContain("1 failed");
  });

  it("no changes: nothing executed, no Finished line, command (none) in JSON", async () => {
    const dir = await repo(nodeProject);
    process.chdir(dir);
    const term = await capture(["run", "--runner", "node"]);
    expect(term.code).toBe(0);
    expect(term.out).toContain("No changed files; nothing to run.");
    expect(term.out).not.toContain("Finished in");
    const json = await capture(["run", "--runner", "node", "--format", "json"]);
    const parsed = JSON.parse(json.out) as { executed: boolean; command: string; exitCode: number };
    expect(parsed.executed).toBe(false);
    expect(parsed.command).toBe("(none)");
    expect(parsed.exitCode).toBe(0);
  });

  it("no related tests warns (exit 0); empty full suite errors (exit 4)", async () => {
    const dir = await repo(vitestProject);
    await fakeRunner(dir, "vitest", 'console.log("No affected test files found");\n');
    await touchMath(dir);
    process.chdir(dir);
    const related = await capture(["run"]);
    expect(related.code).toBe(0);
    expect(related.err).toContain("Warning: no related tests were found");
    expect(related.err).toContain("nothing was verified");
    expect(related.out).not.toContain("Note: only the selected tests ran");

    await fakeRunner(
      dir,
      "vitest",
      'console.log("No test files found, exiting with code 1");\nprocess.exitCode = 1;\n',
    );
    const full = await capture(["run", "--all"]);
    expect(full.code).toBe(4);
    expect(full.err).toContain("Error: the full suite contains no tests");
  });

  it("timeout kills the runner, reports (timed out), exit 5", async () => {
    const dir = await repo(vitestProject);
    await fakeRunner(dir, "vitest", "setTimeout(() => {}, 30000);\n");
    await touchMath(dir);
    process.chdir(dir);
    const started = Date.now();
    const r = await capture(["run", "--timeout", "300"]);
    expect(r.code).toBe(5);
    expect(r.out).toContain("(timed out)");
    expect(Date.now() - started).toBeLessThan(15_000);
  });
});

describe("cli error mapping: TouchedTestsError vs generic errors", () => {
  it("generic Error from a command action is exit 5 with its message", async () => {
    getStatusMock.mockImplementationOnce(() => {
      throw new Error("disk exploded");
    });
    const r = await capture(["status"]);
    expect(r.code).toBe(5);
    expect(r.err).toContain("disk exploded");
  });

  it("non-Error thrown value is stringified and exit 5", async () => {
    buildPlanMock.mockImplementationOnce(() => {
      throw "plain string failure";
    });
    const r = await capture(["plan"]);
    expect(r.code).toBe(5);
    expect(r.err).toContain("plain string failure");
  });

  it("TouchedTestsError keeps its own exit code through run", async () => {
    const dir = await repo(nodeProject);
    await touchMath(dir);
    process.chdir(dir);
    executePlanMock.mockRejectedValueOnce(new TouchedTestsError("runner config broken", 4));
    const r = await capture(["run", "--runner", "node"]);
    expect(r.code).toBe(4);
    expect(r.err).toContain("runner config broken");

    executePlanMock.mockRejectedValueOnce(new Error("spawn blew up"));
    const generic = await capture(["run", "--runner", "node"]);
    expect(generic.code).toBe(5);
    expect(generic.err).toContain("spawn blew up");
  });

  it("error escaping main's own help path is exit 5, not a crash", async () => {
    const err: string[] = [];
    vi.spyOn(console, "error")
      .mockImplementationOnce(() => {
        throw new Error("stderr closed");
      })
      .mockImplementation((...a: unknown[]) => err.push(a.join(" ")));
    const code = await main(argv());
    expect(code).toBe(5);
    expect(err.join("\n")).toContain("stderr closed");
  });

  it("finished message covers timedOut, signal, and null runner exit code", async () => {
    const dir = await repo(nodeProject);
    await touchMath(dir);
    process.chdir(dir);
    executePlanMock.mockImplementationOnce(async (plan: Plan): Promise<RunResult> => ({
      plan,
      executed: true,
      runnerExitCode: null,
      exitCode: 143,
      durationMs: 42,
      timedOut: true,
      noTestsFound: false,
      signal: "SIGTERM",
    }));
    const r = await capture(["run", "--runner", "node", "--all"]);
    expect(r.code).toBe(143);
    expect(r.out).toContain(
      "Finished in 42ms. Runner exit code: none (timed out) (interrupted by SIGTERM).",
    );
  });
});

describe("parsers: malformed and edge inputs", () => {
  it("parseNameStatus skips lines without a path and maps unknown codes", () => {
    expect(
      parseNameStatus("M\nA\nR100\tonly-old.ts\nD\tgone.ts\nC100\tfrom.ts\tto.ts\n\n"),
    ).toEqual([
      // A rename record missing its target falls back to modified.
      { status: "modified", path: "only-old.ts" },
      { status: "deleted", path: "gone.ts" },
      { status: "modified", path: "from.ts" },
    ]);
    expect(parseNameStatus("")).toEqual([]);
  });

  it("parseNameStatusZ handles added, copies, and truncated records", () => {
    expect(parseNameStatusZ("A\0new.ts\0C100\0old.ts\0copy.ts\0M\0\0R100\0truncated.ts\0")).toEqual(
      [
        { status: "added", path: "new.ts" },
        { status: "renamed", from: "old.ts", path: "copy.ts" },
      ],
    );
    expect(parseNameStatusZ("")).toEqual([]);
    expect(parseNameStatusZ("\0\0")).toEqual([]);
  });
});

describe("getStatus: detached HEAD, no commits, unrelated base, bad cwd", () => {
  it("detached HEAD is reported as such", async () => {
    const dir = await repo(nodeProject);
    git(dir, ["checkout", "-q", "--detach", "HEAD"]);
    const status = getStatus(dir);
    expect(status.branch).toBe("(detached HEAD)");
    expect(status.changes).toEqual([]);
  });

  it("repository without commits reports staged, unstaged, and untracked", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-nocommit-"));
    git(dir, ["init", "-q", "-b", "main"]);
    git(dir, ["config", "user.email", "test@example.invalid"]);
    git(dir, ["config", "user.name", "Test"]);
    await writeFile(path.join(dir, "staged.js"), "export const a = 1;\n");
    git(dir, ["add", "staged.js"]);
    await writeFile(path.join(dir, "staged.js"), "export const a = 2;\n");
    await writeFile(path.join(dir, "untracked.js"), "export const b = 1;\n");
    const status = getStatus(dir);
    expect(status.branch).toBe("main");
    expect(status.changes).toContainEqual({ status: "added", path: "staged.js" });
    expect(status.changes).toContainEqual({ status: "modified", path: "staged.js" });
    expect(status.changes).toContainEqual({ status: "added", path: "untracked.js" });
  });

  it("unrelated histories have no merge base (exit 3)", async () => {
    const dir = await repo(nodeProject);
    git(dir, ["checkout", "-q", "--orphan", "unrelated"]);
    git(dir, ["rm", "-q", "-rf", "."]);
    await writeFile(path.join(dir, "other.txt"), "unrelated\n");
    git(dir, ["add", "other.txt"]);
    git(dir, ["commit", "-qm", "unrelated root"]);
    git(dir, ["checkout", "-q", "main"]);
    try {
      getStatus(dir, "unrelated");
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(TouchedTestsError);
      expect((err as TouchedTestsError).exitCode).toBe(3);
      expect((err as Error).message).toContain("merge base");
    }
  });

  it("nonexistent cwd is a git spawn error (exit 3), not a crash", () => {
    const missing = path.join(tmpdir(), "touched-tests-definitely-missing-dir-xyz");
    try {
      getStatus(missing);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(TouchedTestsError);
      expect((err as TouchedTestsError).exitCode).toBe(3);
    }
  });
});

describe("runner detection and resolution", () => {
  it("detects from dependencies, config files, jest key, and test scripts", async () => {
    const cases: [Record<string, string>, RunnerId[]][] = [
      [{ "package.json": JSON.stringify({ dependencies: { vitest: "5.1.2" } }) }, ["vitest"]],
      [{ "package.json": JSON.stringify({ dependencies: { jest: "30.5.2" } }) }, ["jest"]],
      [{ "package.json": "{}", "vitest.config.mjs": "export default {};\n" }, ["vitest"]],
      [{ "package.json": "{}", "vitest.workspace.ts": "export default [];\n" }, ["vitest"]],
      [{ "package.json": "{}", "jest.config.json": "{}\n" }, ["jest"]],
      [{ "package.json": JSON.stringify({ jest: { testMatch: [] } }) }, ["jest"]],
      [{ "package.json": JSON.stringify({ scripts: { test: "vitest run" } }) }, ["vitest"]],
      [{ "package.json": JSON.stringify({ scripts: { test: "jest --ci" } }) }, ["jest"]],
      [{ "package.json": JSON.stringify({ scripts: { test: "node --test tests/" } }) }, ["node"]],
      [
        {
          "package.json": JSON.stringify({ devDependencies: { vitest: "5.1.2", jest: "30.5.2" } }),
        },
        ["vitest", "jest"],
      ],
    ];
    for (const [files, expected] of cases) {
      expect(detectRunners(await plainDir(files)), JSON.stringify(files)).toEqual(expected);
    }
  });

  it("a bare tests/ directory is not proof of node:test", async () => {
    const bare = await plainDir({
      "package.json": "{}",
      "tests/a.test.js": "test('a', () => {});\n",
    });
    expect(detectRunners(bare)).toEqual([]);
    const echoScript = await plainDir({
      "package.json": JSON.stringify({ scripts: { test: "echo no tests" } }),
      "tests/a.test.js": "test('a', () => {});\n",
    });
    expect(detectRunners(echoScript)).toEqual([]);
    const noPkg = await plainDir({ "tests/a.test.js": "test('a', () => {});\n" });
    expect(detectRunners(noPkg)).toEqual([]);
  });

  it("malformed package.json shapes are ignored, not crashes", async () => {
    for (const pkg of [
      "{not json",
      JSON.stringify({ dependencies: null, devDependencies: "vitest", scripts: "vitest" }),
      JSON.stringify({ dependencies: ["vitest"], scripts: { test: 42 } }),
      "null",
      "[]",
    ]) {
      expect(detectRunners(await plainDir({ "package.json": pkg })), pkg).toEqual([]);
    }
  });

  it("resolveRunner: explicit choice wins, unknown/missing/ambiguous error", async () => {
    const both = await plainDir({
      "package.json": JSON.stringify({ devDependencies: { vitest: "5.1.2", jest: "30.5.2" } }),
    });
    expect(resolveRunner(both, "vitest")).toBe("vitest");
    expect(resolveRunner(both, "jest")).toBe("jest");
    expect(resolveRunner(both, "node")).toBe("node");
    expect(() => resolveRunner(both)).toThrowError(
      /Multiple test runners detected \(vitest, jest\)/,
    );
    const none = await plainDir({ "package.json": "{}" });
    expect(() => resolveRunner(none, "ava")).toThrowError(/Unknown runner "ava"/);
    try {
      resolveRunner(none);
      expect.unreachable();
    } catch (err) {
      expect((err as TouchedTestsError).exitCode).toBe(4);
    }
  });
});

describe("runner binary resolution fallbacks", () => {
  it("string bin field resolves the JS entry and executes it", async () => {
    const dir = await repo(vitestProject);
    const pkgDir = path.join(dir, "node_modules", "vitest");
    await mkdir(pkgDir, { recursive: true });
    await writeFile(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "vitest", version: "0.0.0-fake", bin: "./fake.cjs" }),
    );
    await writeFile(path.join(pkgDir, "fake.cjs"), 'console.log("string bin ran");\n');
    await touchMath(dir);
    const plan = buildPlan({ cwd: dir });
    expect(realpathSync.native(plan.command?.[0] ?? "")).toBe(
      realpathSync.native(path.join(pkgDir, "fake.cjs")),
    );
    const result = await executePlan(plan, { capture: true });
    expect(result.exitCode).toBe(0);
  });

  it("unusable bin metadata falls back to .bin on POSIX, errors on Windows", async () => {
    const dir = await repo(vitestProject);
    const pkgDir = path.join(dir, "node_modules", "vitest");
    const binDir = path.join(dir, "node_modules", ".bin");
    await mkdir(pkgDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
    const shim = path.join(binDir, "vitest");
    await writeFile(shim, "fake shim\n");
    await chmod(shim, 0o755);
    // Entry points that must not be trusted: missing file, escaping the
    // package, non-JS file, absent bin field, bin without the runner key.
    await writeFile(path.join(dir, "node_modules", "outside.js"), "console.log('outside');\n");
    await writeFile(path.join(pkgDir, "fake.sh"), "echo fake\n");
    await touchMath(dir);
    const variants: Record<string, unknown>[] = [
      { name: "vitest", bin: { vitest: "./missing.mjs" } },
      { name: "vitest", bin: { vitest: "../outside.js" } },
      { name: "vitest", bin: { vitest: "./fake.sh" } },
      { name: "vitest" },
      { name: "vitest", bin: { other: "./fake.cjs" } },
      { name: "vitest", bin: 42 },
    ];
    for (const pkg of variants) {
      await writeFile(path.join(pkgDir, "package.json"), JSON.stringify(pkg));
      if (process.platform === "win32") {
        try {
          buildPlan({ cwd: dir });
          expect.unreachable(JSON.stringify(pkg));
        } catch (err) {
          expect((err as TouchedTestsError).exitCode).toBe(4);
          expect((err as Error).message).toContain("JS entry point not found");
        }
      } else {
        expect(
          realpathSync.native(buildPlan({ cwd: dir }).command?.[0] ?? ""),
          JSON.stringify(pkg),
        ).toBe(realpathSync.native(shim));
      }
    }
    // Unreadable package metadata takes the same fallback path.
    await writeFile(path.join(pkgDir, "package.json"), "{not json");
    if (process.platform === "win32") {
      expect(() => buildPlan({ cwd: dir })).toThrowError(TouchedTestsError);
    } else {
      expect(realpathSync.native(buildPlan({ cwd: dir }).command?.[0] ?? "")).toBe(
        realpathSync.native(shim),
      );
    }
  });

  it.skipIf(process.platform === "win32")(
    "non-executable .bin shim is exit 4 with reinstall guidance",
    async () => {
      const dir = await repo(vitestProject);
      const binDir = path.join(dir, "node_modules", ".bin");
      await mkdir(binDir, { recursive: true });
      const shim = path.join(binDir, "vitest");
      await writeFile(shim, "not executable\n");
      await chmod(shim, 0o644);
      await touchMath(dir);
      try {
        buildPlan({ cwd: dir });
        expect.unreachable();
      } catch (err) {
        expect((err as TouchedTestsError).exitCode).toBe(4);
        expect((err as Error).message).toContain("not executable");
      }
    },
  );

  it("jest full suite and renamed files plan the full suite", async () => {
    const jestDir = await repo({
      ".gitignore": "node_modules/\n",
      "package.json": JSON.stringify({ name: "fixture", devDependencies: { jest: "30.5.2" } }),
      "src/math.cjs": "exports.add = (a, b) => a + b;\n",
    });
    await fakeRunner(jestDir, "jest", 'console.log("jest ran");\n');
    const jestPlan = buildPlan({ cwd: jestDir, all: true });
    expect(jestPlan.runner).toBe("jest");
    expect(jestPlan.fullSuite).toBe(true);
    expect(jestPlan.command?.slice(1)).toEqual([]);
    expect((await executePlan(jestPlan, { capture: true })).exitCode).toBe(0);

    const dir = await repo(vitestProject);
    await fakeRunner(dir, "vitest", 'console.log("vitest ran");\n');
    git(dir, ["mv", "src/math.js", "src/renamed.js"]);
    const plan = buildPlan({ cwd: dir });
    expect(plan.fullSuite).toBe(true);
    expect(plan.strategy).toContain("deleted or renamed");
    expect(plan.changes.renamed).toBe(1);
    expect(plan.command?.slice(1)).toEqual(["run"]);
  });
});

describe("displayCommand and formatPlan", () => {
  it("relativizes absolute paths inside the root, keeps outside ones, quotes spaces", () => {
    const root = path.join(tmpdir(), "tt-display-root");
    const inside = path.join(root, "node_modules", ".bin", "vitest");
    const spaced = path.join(root, "src", "a b.js");
    const outside = path.join(path.dirname(root), "outside.js");
    const shown = displayCommand([inside, "related", spaced, outside, root, "plain arg.js"], root);
    expect(shown).toBe(
      [
        path.join("node_modules", ".bin", "vitest"),
        "related",
        JSON.stringify(path.join("src", "a b.js")),
        outside,
        root,
        JSON.stringify("plain arg.js"),
      ].join(" "),
    );
    expect(displayCommand([], root)).toBe("");
    expect(displayCommand(null, root)).toBe("(none)");
    expect(displayCommand([process.execPath, "--test"], root)).toBe("node --test");
    const entry = path.join(root, "node_modules", "jest", "bin", "jest.js");
    expect(displayCommand([entry, "--findRelatedTests", "src/a.cjs"], root)).toBe(
      "jest --findRelatedTests src/a.cjs",
    );
  });

  it("formatPlan shows base/merge base/note and paints only with color", async () => {
    const dir = await repo(nodeProject);
    await touchMath(dir);
    const plan = buildPlan({ cwd: dir, base: "HEAD", runner: "node", all: true });
    const plain = formatPlan(plan);
    expect(plain).toContain("  Base: HEAD");
    expect(plain).toMatch(/ {2}Merge base: [0-9a-f]{40}/);
    expect(plain).toContain("  Full suite required: yes");
    expect(plain).not.toContain("\x1b[");
    const colored = formatPlan(plan, true);
    expect(colored).toContain("\x1b[1mtouched-tests\x1b[0m");
    // eslint-disable-next-line no-control-regex
    expect(colored.replace(/\x1b\[[0-9;]*m/g, "")).toBe(plain);

    const noChanges = buildPlan({ cwd: await repo(vitestProject) });
    const formatted = formatPlan(noChanges);
    expect(formatted).toContain("  Full suite required: no");
    expect(formatted).toContain("  (none)");
    expect(formatted).toContain("No changed files; nothing to run.");
    expect(formatted).not.toContain("Base:");
  });
});

describe("executePlan exit-code and no-tests mapping", () => {
  it("runner exit codes map to 0/1 and are preserved", async () => {
    const dir = await plainDir({});
    for (const [runnerCode, expected] of [
      [0, 0],
      [1, 1],
      [2, 1],
    ] as const) {
      const script = await scriptFixture(dir, `exit-${runnerCode}.cjs`, "output\n", runnerCode);
      const result = await executePlan(
        craftedPlan(dir, "vitest", false, [process.execPath, script]),
        {
          capture: true,
        },
      );
      expect(result.exitCode).toBe(expected);
      expect(result.runnerExitCode).toBe(runnerCode);
      expect(result.executed).toBe(true);
      expect(result.timedOut).toBe(false);
      expect(result.signal).toBeNull();
    }
  });

  it("capture forwards runner stdout to stderr; without capture to stdout", async () => {
    const dir = await plainDir({});
    const script = await scriptFixture(dir, "streams.cjs", "to-stdout\n", 0, "to-stderr\n");
    const plan = craftedPlan(dir, "node", true, [process.execPath, script]);

    const stdout: string[] = [];
    const stderr: string[] = [];
    const spy = (sink: string[]) =>
      ((chunk: unknown) => {
        sink.push(String(chunk));
        return true;
      }) as typeof process.stdout.write;
    vi.spyOn(process.stdout, "write").mockImplementation(spy(stdout));
    vi.spyOn(process.stderr, "write").mockImplementation(spy(stderr));

    await executePlan(plan, { capture: true });
    expect(stdout.join("")).not.toContain("to-stdout");
    expect(stderr.join("")).toContain("to-stdout");
    expect(stderr.join("")).toContain("to-stderr");

    stdout.length = 0;
    stderr.length = 0;
    await executePlan(plan);
    expect(stdout.join("")).toContain("to-stdout");
    expect(stderr.join("")).toContain("to-stderr");
  });

  it("no-tests detection per runner, with summary guards and ANSI stripping", async () => {
    const dir = await plainDir({});
    const cases: {
      runner: RunnerId;
      fullSuite: boolean;
      output: string;
      runnerCode: number;
      noTestsFound: boolean;
      exitCode: number;
    }[] = [
      // Jest related: no tests is flagged, exit 0 despite Jest's code 1.
      {
        runner: "jest",
        fullSuite: false,
        output:
          "No tests found, exiting with code 1\nRun with `--passWithNoTests` to exit with code 0\n",
        runnerCode: 1,
        noTestsFound: true,
        exitCode: 0,
      },
      // Same phrase plus a real summary: a failing suite, not no-tests.
      {
        runner: "jest",
        fullSuite: false,
        output: "No tests found, exiting with code 1\nTest Suites: 1 failed\n",
        runnerCode: 1,
        noTestsFound: false,
        exitCode: 1,
      },
      // ANSI-colored Jest message is still recognized.
      {
        runner: "jest",
        fullSuite: true,
        output:
          "\x1b[31mNo tests found, exiting with code 1\x1b[0m\nRun with `--passWithNoTests` to exit with code 0\n",
        runnerCode: 1,
        noTestsFound: true,
        exitCode: 4,
      },
      // Vitest full suite with no test files: configuration error, exit 4.
      {
        runner: "vitest",
        fullSuite: true,
        output: "No test files found, exiting with code 1\n",
        runnerCode: 1,
        noTestsFound: true,
        exitCode: 4,
      },
      // Vitest full suite failing for another reason stays exit 1.
      {
        runner: "vitest",
        fullSuite: true,
        output: "Test Files  1 failed\n",
        runnerCode: 1,
        noTestsFound: false,
        exitCode: 1,
      },
      // Vitest related message with a summary is not reclassified.
      {
        runner: "vitest",
        fullSuite: false,
        output: "No affected test files found\nTest Files  1 failed\n",
        runnerCode: 1,
        noTestsFound: false,
        exitCode: 1,
      },
      // node --test discovers nothing: only a full-suite problem.
      {
        runner: "node",
        fullSuite: true,
        output: "# tests 0\n",
        runnerCode: 0,
        noTestsFound: true,
        exitCode: 4,
      },
      {
        runner: "node",
        fullSuite: true,
        output: "ℹ tests 0\n",
        runnerCode: 0,
        noTestsFound: true,
        exitCode: 4,
      },
      {
        runner: "node",
        fullSuite: false,
        output: "# tests 0\n",
        runnerCode: 0,
        noTestsFound: false,
        exitCode: 0,
      },
      {
        runner: "node",
        fullSuite: true,
        output: "ℹ tests 3\n",
        runnerCode: 0,
        noTestsFound: false,
        exitCode: 0,
      },
    ];
    for (const [i, c] of cases.entries()) {
      const script = await scriptFixture(dir, `case-${i}.cjs`, c.output, c.runnerCode);
      const result = await executePlan(
        craftedPlan(dir, c.runner, c.fullSuite, [process.execPath, script]),
        {
          capture: true,
        },
      );
      expect(result.noTestsFound, JSON.stringify(c)).toBe(c.noTestsFound);
      expect(result.exitCode, JSON.stringify(c)).toBe(c.exitCode);
      expect(result.runnerExitCode).toBe(c.runnerCode);
    }
  });

  it("spawn failure is exit 5 with guidance on stderr", async () => {
    const dir = await plainDir({});
    const stderr: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const missing = path.join(dir, "no-such-runner-binary");
    const result = await executePlan(craftedPlan(dir, "vitest", false, [missing, "related"]), {
      capture: true,
    });
    expect(result.exitCode).toBe(5);
    expect(result.runnerExitCode).toBeNull();
    expect(result.executed).toBe(true);
    expect(stderr.join("")).toContain("Could not start runner");
  });

  it("validateTimeoutMs accepts the documented bounds", () => {
    expect(validateTimeoutMs(1)).toBe(1);
    expect(validateTimeoutMs(86_400_000)).toBe(86_400_000);
    expect(() => validateTimeoutMs(86_400_001)).toThrowError(TouchedTestsError);
  });
});

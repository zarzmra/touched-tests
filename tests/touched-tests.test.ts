import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  TouchedTestsError,
  buildPlan,
  detectRunners,
  executePlan,
  formatPlan,
  getStatus,
  parseNameStatus,
  resolveRunner,
} from "../src/index.js";
import { createProgram } from "../src/cli.js";

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}
async function repo(files: Record<string, string>, linkNodeModules = false): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
  if (linkNodeModules)
    await symlink(path.join(process.cwd(), "node_modules"), path.join(dir, "node_modules"), "dir");
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "test@example.invalid"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "init"]);
  return dir;
}
const vitestProject = {
  "package.json": JSON.stringify({
    name: "fixture",
    type: "module",
    devDependencies: { vitest: "5.1.2" },
  }),
  "src/math.js": "export const add = (a, b) => a + b;\n",
  "src/other.js": "export const sub = (a, b) => a - b;\n",
  "tests/math.test.js":
    'import { expect, test } from "vitest";\nimport { add } from "../src/math.js";\ntest("add", () => expect(add(1, 2)).toBe(3));\n',
  "tests/other.test.js":
    'import { expect, test } from "vitest";\nimport { sub } from "../src/other.js";\ntest("sub", () => expect(sub(3, 1)).toBe(2));\n',
};

describe("git status", () => {
  it("parses name-status including renames", () => {
    expect(parseNameStatus("A\ta.ts\nM\tb.ts\nD\tc.ts\nR100\told.ts\tnew.ts\n")).toEqual([
      { status: "added", path: "a.ts" },
      { status: "modified", path: "b.ts" },
      { status: "deleted", path: "c.ts" },
      { status: "renamed", from: "old.ts", path: "new.ts" },
    ]);
  });
  it("detects modified, staged, untracked, deleted, renamed", async () => {
    const dir = await repo(vitestProject);
    await writeFile(path.join(dir, "src/math.js"), "export const add = (a, b) => a + b + 0;\n");
    await writeFile(path.join(dir, "src/new.js"), "export const x = 1;\n");
    git(dir, ["rm", "-q", "src/other.js"]);
    git(dir, ["mv", "tests/other.test.js", "tests/renamed.test.js"]);
    const status = getStatus(dir);
    const byPath = Object.fromEntries(status.changes.map((c) => [c.path, c.status]));
    expect(byPath["src/math.js"]).toBe("modified");
    expect(byPath["src/new.js"]).toBe("added");
    expect(byPath["src/other.js"]).toBe("deleted");
    expect(byPath["tests/renamed.test.js"]).toBe("renamed");
    expect(status.branch).toBe("main");
  });
  it("base comparison and missing reference error (exit 3)", async () => {
    const dir = await repo(vitestProject);
    await writeFile(path.join(dir, "src/math.js"), "export const add = (a, b) => a + b + 0;\n");
    expect(getStatus(dir, "HEAD").changes.map((c) => c.path)).toContain("src/math.js");
    try {
      getStatus(dir, "origin/does-not-exist");
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(TouchedTestsError);
      expect((err as TouchedTestsError).exitCode).toBe(3);
    }
  });
  it("non-repository error (exit 3)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-nogit-"));
    expect(() => getStatus(dir)).toThrowError(TouchedTestsError);
  });
});

describe("runner detection", () => {
  it("detects vitest, jest, node; ambiguous and missing are errors", async () => {
    const v = await repo(vitestProject);
    expect(detectRunners(v)).toEqual(["vitest"]);
    const j = await repo({
      "package.json": JSON.stringify({ devDependencies: { jest: "30.5.2" } }),
    });
    expect(detectRunners(j)).toEqual(["jest"]);
    const n = await repo({ "package.json": JSON.stringify({ scripts: { test: "node --test" } }) });
    expect(detectRunners(n)).toEqual(["node"]);
    const both = await repo({
      "package.json": JSON.stringify({ devDependencies: { vitest: "5.1.2", jest: "30.5.2" } }),
    });
    expect(() => resolveRunner(both)).toThrowError(/Multiple test runners/);
    expect(resolveRunner(both, "jest")).toBe("jest");
    const none = await repo({ "package.json": "{}" });
    expect(() => resolveRunner(none)).toThrowError(/No test runner/);
    expect(() => resolveRunner(none, "mocha")).toThrowError(/Unknown runner/);
  });
});

describe("plan and run", () => {
  it("vitest plan uses native related with changed files only", async () => {
    const dir = await repo(vitestProject, true);
    await writeFile(path.join(dir, "src/math.js"), "export const add = (a, b) => a + b + 0;\n");
    const plan = buildPlan({ cwd: dir });
    expect(plan.runner).toBe("vitest");
    expect(plan.command?.slice(1)).toEqual([
      "related",
      "--run",
      path.join(plan.repository, "src/math.js"),
    ]);
    expect(plan.fullSuite).toBe(false);
    expect(formatPlan(plan)).toContain("vitest related --run src/math.js");
    const before = git(dir, ["status", "--porcelain"]);
    const result = await executePlan(plan, { capture: true });
    expect(result.exitCode).toBe(0);
    expect(git(dir, ["status", "--porcelain"])).toBe(before);
  });
  it("failing related test yields exit 1 and preserves runner code", async () => {
    const dir = await repo(vitestProject, true);
    await writeFile(path.join(dir, "src/math.js"), "export const add = (a, b) => a - b;\n");
    const result = await executePlan(buildPlan({ cwd: dir }), { capture: true });
    expect(result.exitCode).toBe(1);
    expect(result.runnerExitCode).not.toBe(0);
  });
  it("jest plan uses --findRelatedTests and runs", async () => {
    const dir = await repo(
      {
        "package.json": JSON.stringify({ name: "fixture", devDependencies: { jest: "30.5.2" } }),
        "src/math.cjs": "exports.add = (a, b) => a + b;\n",
        "tests/math.test.cjs":
          'const { add } = require("../src/math.cjs");\ntest("add", () => expect(add(1, 2)).toBe(3));\n',
      },
      true,
    );
    await writeFile(path.join(dir, "src/math.cjs"), "exports.add = (a, b) => a + b + 0;\n");
    const plan = buildPlan({ cwd: dir });
    expect(plan.command?.slice(1)).toEqual(["--findRelatedTests", "src/math.cjs"]);
    const result = await executePlan(plan, { capture: true });
    expect(result.exitCode).toBe(0);
  });
  it("node runner falls back to full suite honestly", async () => {
    const dir = await repo({
      "package.json": JSON.stringify({ type: "module", scripts: { test: "node --test" } }),
      "src/math.js": "export const add = (a, b) => a + b;\n",
      "tests/math.test.js":
        'import { test } from "node:test";\nimport assert from "node:assert";\nimport { add } from "../src/math.js";\ntest("add", () => assert.equal(add(1, 2), 3));\n',
    });
    await writeFile(path.join(dir, "src/math.js"), "export const add = (a, b) => a + b + 0;\n");
    const plan = buildPlan({ cwd: dir });
    expect(plan.fullSuite).toBe(true);
    expect(plan.note).toContain("fallback");
    const result = await executePlan(plan, { capture: true });
    expect(result.exitCode).toBe(0);
  });
  it("no changes -> no command, exit 0; --all plans full suite", async () => {
    const dir = await repo(vitestProject, true);
    const plan = buildPlan({ cwd: dir });
    expect(plan.command).toBeNull();
    expect((await executePlan(plan)).exitCode).toBe(0);
    const all = buildPlan({ cwd: dir, all: true });
    expect(all.fullSuite).toBe(true);
    expect(all.command?.slice(1)).toEqual(["run"]);
  });
  it("timeout kills the runner and maps to exit 5", async () => {
    const dir = await repo(vitestProject);
    // Fake runner as a JS-entry package: a .bin sh script cannot spawn on
    // Windows, and the timeout path must be exercised there too.
    const pkgDir = path.join(dir, "node_modules", "vitest");
    await mkdir(pkgDir, { recursive: true });
    await writeFile(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "vitest", version: "0.0.0-fake", bin: { vitest: "./fake.cjs" } }),
    );
    await writeFile(path.join(pkgDir, "fake.cjs"), "setTimeout(() => {}, 30000);\n");
    await writeFile(path.join(dir, "src/math.js"), "export const add = (a, b) => a + b + 0;\n");
    const started = Date.now();
    const result = await executePlan(buildPlan({ cwd: dir }), { timeoutMs: 500, capture: true });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBe(5);
    expect(Date.now() - started).toBeLessThan(15000);
  });
  it("missing runner binary maps to exit 5", async () => {
    // Local bin must exist for buildPlan (PATH runners are refused, exit 4);
    // the spawn failure itself is then exercised via a bogus command below.
    const dir = await repo(vitestProject, true);
    await writeFile(path.join(dir, "src/math.js"), "export const add = (a, b) => a + b + 0;\n");
    const plan = buildPlan({ cwd: dir });
    plan.command = ["/definitely/not/a/runner-xyz", "related"];
    const result = await executePlan(plan, { capture: true });
    expect(result.exitCode).toBe(5);
  });
});

describe("CLI", () => {
  it("help lists status/plan/run", async () => {
    const program = createProgram();
    let out = "";
    program.configureOutput({ writeOut: (s) => (out += s) });
    program.exitOverride();
    await expect(program.parseAsync(["node", "cli", "--help"])).rejects.toThrow();
    expect(out).toContain("plan");
    expect(out).toContain("run");
  });
});

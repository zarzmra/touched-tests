import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isEntryPoint, main } from "../src/cli.js";

const argv = (...args: string[]) => ["node", "touched-tests", ...args];
let cwd: string;

beforeEach(() => {
  cwd = process.cwd();
});
afterEach(() => {
  process.chdir(cwd);
  vi.restoreAllMocks();
});

async function capture(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => err.push(a.join(" ")));
  const code = await main(argv(...args));
  return { code, out: out.join("\n"), err: err.join("\n") };
}

async function gitRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-cli-"));
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  await writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "x", type: "module" }));
  await writeFile(
    path.join(dir, "a.test.js"),
    "import {test} from 'node:test';\ntest('a',()=>{});\n",
  );
  git("add", "-A");
  git("commit", "-qm", "init");
  await writeFile(
    path.join(dir, "a.test.js"),
    "import {test} from 'node:test';\ntest('a',()=>{ });\n",
  );
  process.chdir(dir);
  return dir;
}

describe("cli main (coverage: cli.ts included, not excluded)", () => {
  it("no args / unknown option exit 2; help/version exit 0", async () => {
    expect((await capture([])).code).toBe(2);
    expect((await capture(["--nope"])).code).toBe(2);
    expect((await capture(["--help"])).code).toBe(0);
    expect((await capture(["--version"])).code).toBe(0);
  });

  it("invalid --format and --timeout exit 2 on every command", async () => {
    expect((await capture(["status", "--format", "yaml"])).code).toBe(2);
    expect((await capture(["plan", "--format", "yaml"])).code).toBe(2);
    expect((await capture(["run", "--format", "yaml"])).code).toBe(2);
    expect((await capture(["run", "--timeout", "abc"])).code).toBe(2);
    expect((await capture(["run", "--timeout", "999999999999"])).code).toBe(2);
  });

  it("status terminal + JSON in a real repo", async () => {
    await gitRepo();
    const term = await capture(["status"]);
    expect(term.code).toBe(0);
    expect(term.out).toContain("Changed files: 1");
    const json = await capture(["status", "--format", "json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out).changes).toHaveLength(1);
  });

  it("plan and run --dry-run, terminal + JSON", async () => {
    await gitRepo();
    const plan = await capture(["plan", "--runner", "node"]);
    expect(plan.code).toBe(0);
    expect(plan.out).toContain("Use `run`");
    const planJson = await capture(["plan", "--runner", "node", "--format", "json", "--all"]);
    expect(JSON.parse(planJson.out).fullSuite).toBe(true);
    const dry = await capture(["run", "--runner", "node", "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("Dry run");
    const dryJson = await capture(["run", "--runner", "node", "--dry-run", "--format", "json"]);
    expect(JSON.parse(dryJson.out).executed).toBe(false);
  });

  it("run executes node:test selection and reports", async () => {
    await gitRepo();
    const r = await capture(["run", "--runner", "node", "--all"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Finished in");
    const json = await capture(["run", "--runner", "node", "--all", "--format", "json"]);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out).executed).toBe(true);
  });

  it("errors outside a git repo map to documented exit codes", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-nogit-"));
    process.chdir(dir);
    const r = await capture(["status"]);
    expect(r.code).toBe(3);
    expect(r.err.length).toBeGreaterThan(0);
  });

  it("isEntryPoint false for missing/nonexistent argv[1]", () => {
    expect(isEntryPoint(undefined)).toBe(false);
    expect(isEntryPoint("/definitely/not/here/cli.js")).toBe(false);
  });
});

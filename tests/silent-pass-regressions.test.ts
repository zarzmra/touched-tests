// Regression tests for the second review: cases where nothing was verified
// but the run looked fine, processes left behind, and unsafe output.
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildPlan,
  detectRunners,
  displayCommand,
  executePlan,
  getStatus,
  type Plan,
  type RunnerId,
} from "../src/index.js";

const projectRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}
async function write(dir: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
}
async function repo(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-silent-"));
  await write(dir, { ".gitignore": "node_modules\n", ...files });
  await symlink(path.join(projectRoot, "node_modules"), path.join(dir, "node_modules"), "junction");
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "test@example.invalid"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "init"]);
  return dir;
}
const jestProject = {
  "package.json": JSON.stringify({ devDependencies: { jest: "*" } }),
  "jest.config.js": 'module.exports = { testMatch: ["**/*.test.cjs"] };\n',
  "src/a.cjs": "module.exports = 1;\n",
  "t/a.test.cjs":
    'const a = require("../src/a.cjs");\ntest("a", () => { expect(a).toBe(1); expect(globalThis.BROKEN).toBeUndefined(); });\n',
};
const vitestPackage = JSON.stringify({ type: "module", devDependencies: { vitest: "*" } });

describe("changes that no test imports but every test depends on", () => {
  it("a Jest configuration change that breaks the suite is not a pass", async () => {
    const dir = await repo(jestProject);
    await write(dir, {
      "jest.config.js":
        'module.exports = { testMatch: ["**/*.test.cjs"], globals: { BROKEN: true } };\n',
    });
    const plan = buildPlan({ cwd: dir });
    expect(plan.fullSuite).toBe(true);
    expect(plan.strategy).toContain("configuration");
    const result = await executePlan(plan, { capture: true });
    expect(result.exitCode).toBe(1);
  });

  it.each(["package-lock.json", "pnpm-lock.yaml", "tsconfig.build.json", "babel.config.cjs"])(
    "%s runs the full suite",
    async (name) => {
      const dir = await repo(jestProject);
      await write(dir, { [name]: "{}\n" });
      expect(buildPlan({ cwd: dir }).fullSuite).toBe(true);
    },
  );

  it("documentation and similar names still use related selection", async () => {
    const dir = await repo(jestProject);
    await write(dir, { "README.md": "x\n", "src/package.json.md": "x\n" });
    expect(buildPlan({ cwd: dir }).fullSuite).toBe(false);
  });

  it("a nested repository runs the full suite, because its changes are unknown", async () => {
    const dir = await repo(jestProject);
    const nested = path.join(dir, "vendor");
    await write(nested, { "x.txt": "x\n" });
    git(nested, ["init", "-q"]);
    git(nested, ["-c", "user.email=t@e.invalid", "-c", "user.name=T", "add", "-A"]);
    git(nested, ["-c", "user.email=t@e.invalid", "-c", "user.name=T", "commit", "-qm", "x"]);
    expect(buildPlan({ cwd: dir }).strategy).toContain("nested repository");
  });
});

describe("git failures and sizes", () => {
  it("a failing git diff is an error (exit 3), never 'no changed files'", async () => {
    const dir = await repo(jestProject);
    await writeFile(path.join(dir, ".git", "index"), "damaged");
    expect(() => getStatus(dir)).toThrowError(
      expect.objectContaining({ exitCode: 3, message: expect.stringContaining("unknown") }),
    );
  });

  it("reads more than 1 MiB of file names and falls back to the full suite", async () => {
    const dir = await repo(jestProject);
    // Index entries are enough: writing thousands of files is slow on Windows.
    const blob = git(dir, ["hash-object", "-w", "src/a.cjs"]).trim();
    const info = Array.from(
      { length: 9000 },
      (_, i) => `100644 ${blob}\tgen/${"n".repeat(120)}${i}.cjs\n`,
    ).join("");
    const r = spawnSync("git", ["update-index", "--index-info"], { cwd: dir, input: info });
    expect(r.status).toBe(0);
    git(dir, ["commit", "-qm", "many"]);
    const plan = buildPlan({ cwd: dir });
    expect(plan.changes.deleted).toBe(9000);
    expect(plan.fullSuite).toBe(true);
  });
});

describe("runner detection", () => {
  it.each([
    ["jest.config.cjs", "jest"],
    ["jest.config.cts", "jest"],
    ["vitest.config.mts", "vitest"],
    ["vitest.config.cjs", "vitest"],
    ["vitest.workspace.js", "vitest"],
  ])("%s is %s", async (name, runner) => {
    const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-detect-"));
    await writeFile(path.join(dir, name), "");
    expect(detectRunners(dir)).toEqual([runner]);
  });
  it("two runners stay ambiguous when one is only a .cjs configuration", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-detect-"));
    await write(dir, { "package.json": vitestPackage, "jest.config.cjs": "" });
    expect(detectRunners(dir)).toEqual(["vitest", "jest"]);
  });
});

describe("no related tests versus a failure", () => {
  const run = async (output: string, code: number) => {
    const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-none-"));
    const script = path.join(dir, "runner.cjs");
    await writeFile(
      script,
      `console.log(${JSON.stringify(output)});\nprocess.exitCode = ${code};\n`,
    );
    const plan = craft(dir, "vitest", [process.execPath, script]);
    return executePlan(plan, { capture: true });
  };
  it("Vitest failing without a summary (coverage threshold) stays a failure", async () => {
    const r = await run("No affected test files found\nERROR: Coverage below threshold", 1);
    expect(r).toMatchObject({ exitCode: 1, noTestsFound: false });
  });
  it("Vitest 3 wording is recognized", async () => {
    const r = await run("No test files found, exiting with code 0", 0);
    expect(r).toMatchObject({ exitCode: 0, noTestsFound: true });
  });
});

function craft(dir: string, runner: RunnerId, command: string[]): Plan {
  return {
    tool: "touched-tests",
    version: "0.0.0",
    repository: dir,
    branch: "main",
    changes: { added: 0, modified: 1, deleted: 0, renamed: 0, files: ["a"] },
    runner,
    strategy: "crafted",
    fullSuite: false,
    command,
  };
}

describe("no process is left behind", () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const waitFor = async (condition: () => boolean | Promise<boolean>, ms = 15_000) => {
    const end = Date.now() + ms;
    while (!(await condition()) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    return condition();
  };
  /** A runner that exits on a signal while its child ignores every signal. */
  async function runnerWithStubbornChild() {
    const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-orphan-"));
    const pidFile = path.join(dir, "pid");
    const child = `for (const s of ["SIGTERM","SIGINT","SIGHUP"]) process.on(s, () => {}); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const script = path.join(dir, "runner.cjs");
    await writeFile(
      script,
      `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "ignore" });\nsetInterval(() => {}, 1000);\n`,
    );
    const pid = async () => Number(await readFile(pidFile, "utf8").catch(() => "0"));
    return { dir, script, pid, pidFile };
  }

  it("a timeout ends children that ignore the signal", async () => {
    const { dir, script, pid } = await runnerWithStubbornChild();
    const plan = craft(dir, "vitest", [process.execPath, script]);
    const r = await executePlan(plan, { capture: true, timeoutMs: 3000 });
    expect(r).toMatchObject({ exitCode: 5, timedOut: true });
    const child = await pid();
    expect(child).toBeGreaterThan(0);
    expect(await waitFor(() => !alive(child))).toBe(true);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  // Windows: process.kill() ends the process at once, without a handler.
  it.skipIf(process.platform === "win32").each([
    ["SIGHUP", 129],
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const)("%s exits %i and ends the whole group", async (signal, code) => {
    const { dir, script, pid } = await runnerWithStubbornChild();
    const plan = craft(dir, "vitest", [process.execPath, script]);
    const ts = path.join(projectRoot, "node_modules", "typescript", "bin", "tsc");
    const out = path.join(dir, "dist");
    const built = spawnSync(
      process.execPath,
      [ts, "-p", path.join(projectRoot, "tsconfig.json"), "--outDir", out],
      { cwd: projectRoot },
    );
    expect(built.status).toBe(0);
    await writeFile(path.join(dir, "package.json"), '{"type":"module"}');
    const driver = `const m = await import(${JSON.stringify(pathToFileURL(path.join(out, "index.js")).href)}); const r = await m.executePlan(${JSON.stringify(plan)}); process.exit(r.exitCode);`;
    const cli = spawn(process.execPath, ["--input-type=module", "-e", driver], {
      cwd: dir,
      stdio: "ignore",
    });
    const exit = new Promise<number | null>((resolve) => cli.on("exit", (c) => resolve(c)));
    expect(await waitFor(async () => (await pid()) > 0)).toBe(true);
    const child = await pid();
    cli.kill(signal);
    expect(await exit).toBe(code);
    expect(await waitFor(() => !alive(child))).toBe(true);
  });
});

describe("printed commands", () => {
  const root = path.resolve("/repo");
  it("quotes file names a shell would execute", () => {
    expect(displayCommand(["vitest.mjs", "$(touch x).js", "it's`y`.js"], root)).toBe(
      "vitest '$(touch x).js' 'it'\\''s`y`.js'",
    );
  });
  it("leaves Windows short paths alone and quotes a leading tilde", () => {
    expect(displayCommand(["vitest.mjs", "RUNNER~1/a.js", "~x.js"], root)).toBe(
      "vitest RUNNER~1/a.js '~x.js'",
    );
  });
  it("replaces control characters", () => {
    expect(displayCommand(["vitest.mjs", "a\u001b[2Jb\u202e.js"], root)).not.toMatch(
      // eslint-disable-next-line no-control-regex -- matching control characters is the point
      /[\x00-\x1f\u202e]/,
    );
  });
});

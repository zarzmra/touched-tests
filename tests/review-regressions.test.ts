// Findings of an independent review. Each test failed before its fix.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { buildPlan, executePlan, getStatus, type Plan, type RunnerId } from "../src/index.js";

const projectRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(projectRoot, "dist", "cli.js");
const windows = process.platform === "win32";

function git(cwd: string, args: string[]): string {
  const identity = ["-c", "user.email=t@example.invalid", "-c", "user.name=T"];
  const r = spawnSync("git", [...identity, "-c", "protocol.file.allow=always", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}
async function repo(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-review-"));
  for (const [name, content] of Object.entries({ ".gitignore": "node_modules\n", ...files })) {
    await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await writeFile(path.join(dir, name), content);
  }
  await symlink(path.join(projectRoot, "node_modules"), path.join(dir, "node_modules"), "junction");
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "init"]);
  return dir;
}
const jestProject = {
  "package.json": JSON.stringify({ devDependencies: { jest: "*" } }),
  "src/a.cjs": "module.exports = 1;\n",
};
function craft(dir: string, runner: RunnerId, command: string[], fullSuite = false): Plan {
  return {
    tool: "touched-tests",
    version: "0.0.0",
    repository: dir,
    branch: "main",
    changes: { added: 0, modified: 1, deleted: 0, renamed: 0, files: ["a"] },
    runner,
    strategy: "crafted",
    fullSuite,
    command,
  };
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function waitFor(condition: () => boolean | Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await condition()) && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  return condition();
}

beforeAll(() => {
  const tsc = path.join(projectRoot, "node_modules", "typescript", "bin", "tsc");
  const r = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], { cwd: projectRoot });
  if (r.status !== 0) throw new Error(String(r.stdout));
}, 60_000);

describe("submodules", () => {
  async function withSubmodule() {
    const library = await repo({ "lib.cjs": "module.exports = 1;\n" });
    const dir = await repo(jestProject);
    git(dir, ["submodule", "add", "-q", library, "vendor"]);
    git(dir, ["commit", "-qm", "submodule"]);
    return dir;
  }
  it.each([
    ["diff.ignoreSubmodules", "all"],
    ["submodule.vendor.ignore", "all"],
    ["submodule.vendor.ignore", "untracked"],
  ])("changes inside one are seen with %s=%s", async (key, value) => {
    const dir = await withSubmodule();
    git(dir, ["config", key, value]);
    expect(getStatus(dir).changes).toEqual([]);
    await writeFile(path.join(dir, "vendor", "new.cjs"), "");
    expect(buildPlan({ cwd: dir }).strategy).toContain("submodule");
    git(path.join(dir, "vendor"), ["add", "-A"]);
    git(path.join(dir, "vendor"), ["commit", "-qm", "moved"]);
    expect(buildPlan({ cwd: dir }).strategy).toContain("submodule");
    expect(buildPlan({ cwd: dir, base: "HEAD" }).strategy).toContain("submodule");
  });
});

describe("nothing was verified", () => {
  const run = async (runner: RunnerId, output: string, code: number, fullSuite: boolean) => {
    const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-none-"));
    const script = path.join(dir, "runner.cjs");
    await writeFile(
      script,
      `console.log(${JSON.stringify(output)});\nprocess.exitCode = ${code};\n`,
    );
    const plan = craft(dir, runner, [process.execPath, script], fullSuite);
    return executePlan(plan, { capture: true });
  };
  it("passWithNoTests does not turn an empty suite into a pass", async () => {
    const jest = "No tests found, exiting with code 0";
    const vitest = "No test files found, exiting with code 0";
    expect(await run("vitest", vitest, 0, true)).toMatchObject({ exitCode: 4, noTestsFound: true });
    expect(await run("jest", jest, 0, true)).toMatchObject({ exitCode: 4, noTestsFound: true });
    expect(await run("jest", jest, 0, false)).toMatchObject({ exitCode: 0, noTestsFound: true });
  });
  it("a failing test that logs the message is still a failure", async () => {
    const output = "FAIL t/a.test.cjs\n  console.log\n    No tests found, exiting with code 1";
    expect(await run("jest", output, 1, false)).toMatchObject({ exitCode: 1, noTestsFound: false });
  });
  it("real Jest and Vitest with passWithNoTests", async () => {
    const jest = await repo({
      "package.json": JSON.stringify({
        devDependencies: { jest: "*" },
        jest: { passWithNoTests: true },
      }),
    });
    const vitest = await repo({
      "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
      "vitest.config.js": "export default { test: { passWithNoTests: true } };\n",
    });
    for (const cwd of [jest, vitest]) {
      const result = await executePlan(buildPlan({ cwd, all: true }), { capture: true });
      expect(result, cwd).toMatchObject({ exitCode: 4, noTestsFound: true });
    }
  }, 60_000);
  it.each(["--base", "--runner"])("%s with an empty value is a usage error", async (option) => {
    const dir = await repo(jestProject);
    const r = spawnSync(process.execPath, [cli, "plan", option, ""], { cwd: dir });
    expect(r.status).toBe(2);
  });
  it.each(["__mocks__/fs.cjs", "jest.setup.cjs", "src/setupTests.ts"])(
    "%s affects every test",
    async (name) => {
      const dir = await repo(jestProject);
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await writeFile(path.join(dir, name), "");
      expect(buildPlan({ cwd: dir }).fullSuite).toBe(true);
    },
  );
});

describe("processes", () => {
  /** A project whose "jest" starts a child, and what that child does. */
  async function project(options: { detached?: boolean; stdio: string; ignoreSignals?: boolean }) {
    const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-processes-"));
    const pidFile = path.join(dir, "pid");
    const ignore = options.ignoreSignals
      ? 'for (const s of ["SIGTERM","SIGINT","SIGHUP"]) process.on(s, () => {});'
      : "";
    const child = `${ignore} require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const files = {
      "package.json": JSON.stringify({ devDependencies: { jest: "*" } }),
      "node_modules/jest/package.json": JSON.stringify({ bin: "./jest.js" }),
      "node_modules/jest/jest.js": `require("child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: ${JSON.stringify(options.stdio)}, detached: ${options.detached ?? false} });
        const later = () => require("fs").existsSync(${JSON.stringify(pidFile)}) ? eval(process.env.THEN ?? "") : setTimeout(later, 20);
        later(); setInterval(() => {}, 1000);`,
    };
    for (const [name, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await writeFile(path.join(dir, name), content);
    }
    git(dir, ["init", "-q"]);
    const pid = async () => Number(await readFile(pidFile, "utf8").catch(() => "0"));
    const start = (args: string[], env = {}) =>
      spawn(process.execPath, [cli, "run", "--all", ...args], {
        cwd: dir,
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
    return { pid, start };
  }
  const exitOf = (child: ReturnType<typeof spawn>) =>
    new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));

  it.skipIf(windows)(
    "a second Ctrl-C while children are being ended kills them",
    async () => {
      const { pid, start } = await project({ stdio: "ignore", ignoreSignals: true });
      const run = start([]);
      const exit = exitOf(run);
      expect(await waitFor(async () => (await pid()) > 0)).toBe(true);
      run.kill("SIGINT");
      await new Promise((r) => setTimeout(r, 300)); // the runner is gone, its child is not
      run.kill("SIGINT");
      expect(await exit).toBe(130);
      expect(await waitFor(async () => !alive(await pid()))).toBe(true);
    },
    30_000,
  );

  it.skipIf(windows)(
    "SIGQUIT is forwarded",
    async () => {
      const { pid, start } = await project({ stdio: "ignore" });
      const run = start([]);
      const exit = exitOf(run);
      expect(await waitFor(async () => (await pid()) > 0)).toBe(true);
      run.kill("SIGQUIT");
      expect(await exit).toBe(131);
      expect(await waitFor(async () => !alive(await pid()))).toBe(true);
    },
    30_000,
  );

  it("a timeout ends the run even if a detached process keeps the output open", async () => {
    const { pid, start } = await project({ stdio: "inherit", detached: true });
    const run = start(["--timeout", "1500"]);
    const exit = exitOf(run);
    try {
      expect(await Promise.race([exit, new Promise((r) => setTimeout(r, 12_000, "hung"))])).toBe(5);
    } finally {
      run.kill("SIGKILL");
      const left = await pid();
      if (left && alive(left)) process.kill(left, "SIGKILL");
    }
  }, 30_000);

  it("the runner's result is used when a detached process keeps the output open", async () => {
    const { pid, start } = await project({ stdio: "inherit", detached: true });
    const run = start([], { THEN: "process.exit(0)" });
    const exit = exitOf(run);
    try {
      expect(await Promise.race([exit, new Promise((r) => setTimeout(r, 12_000, "hung"))])).toBe(0);
    } finally {
      run.kill("SIGKILL");
      const left = await pid();
      if (left && alive(left)) process.kill(left, "SIGKILL");
    }
  }, 30_000);

  it.skipIf(windows)(
    "a closed output pipe ends the runner too",
    async () => {
      const { pid, start } = await project({ stdio: "ignore" });
      const run = start([], { THEN: "setInterval(() => console.log('x'), 20)" });
      const exit = exitOf(run);
      expect(await waitFor(async () => (await pid()) > 0)).toBe(true);
      run.stdout.destroy();
      expect(await exit).toBe(141);
      expect(await waitFor(async () => !alive(await pid()))).toBe(true);
    },
    30_000,
  );
});

it.skipIf(windows)("status prints no control characters from a branch name", async () => {
  const dir = await repo(jestProject);
  // Git refuses to create such a name, but not to read one.
  await writeFile(path.join(dir, ".git", "HEAD"), "ref: refs/heads/a\u009b2J\u202eb\n");
  const r = spawnSync(process.execPath, [cli, "status"], { cwd: dir, encoding: "utf8" });
  expect(r.stdout).toContain("Branch: a");
  expect(r.stdout).not.toMatch(/[\u0080-\u009f\u202e]/);
});

it.skipIf(process.platform !== "linux")("a report that cannot be written is an error", async () => {
  const dir = await repo(jestProject);
  const full = openSync("/dev/full", "w");
  const r = spawnSync(process.execPath, [cli, "status"], {
    cwd: dir,
    stdio: ["ignore", full, "ignore"],
  });
  closeSync(full);
  expect(r.status).toBe(5);
});

describe("second review", () => {
  const vitestProject = (config: string) => ({
    "package.json": JSON.stringify({ type: "module", devDependencies: { vitest: "*" } }),
    "vitest.config.js": `export default ${config};\n`,
    "README.md": "x\n",
    "app/src/a.js": "export const a = 1;\n",
    "app/a.test.js":
      'import { expect, test } from "vitest";\nimport { a } from "./src/a.js";\ntest("a", () => expect(a).toBe(1));\n',
  });
  const run = (cwd: string, args: string[], env = {}) =>
    spawnSync(process.execPath, [cli, "run", ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, ...env },
    });

  it("without a readable summary, nothing counts as verified", async () => {
    const dir = await repo(vitestProject('{ test: { reporters: ["json"] } }'));
    await writeFile(path.join(dir, "README.md"), "changed\n");
    const plain = run(dir, []);
    expect(plain.status).toBe(0);
    expect(plain.stderr).toContain("could not confirm");
    expect(run(dir, ["--fail-if-none"]).status).toBe(6);
  }, 60_000);

  it("a run of skipped tests only is not a verified run", async () => {
    const dir = await repo({
      "package.json": JSON.stringify({ devDependencies: { jest: "*" } }),
      "a.test.cjs": 'test.skip("a", () => {});\n',
      "jest.config.cjs": 'module.exports = { testMatch: ["**/*.test.cjs"] };\n',
    });
    expect(run(dir, ["--all", "--fail-if-none"]).status).toBe(6);
  }, 60_000);

  it("tests that pass are confirmed with every runner", async () => {
    const node = await repo({
      "package.json": JSON.stringify({ scripts: { test: "node --test" } }),
      "a.test.mjs": 'import test from "node:test";\ntest("a", () => {});\n',
    });
    const jest = await repo({
      "package.json": JSON.stringify({ devDependencies: { jest: "*" } }),
      "a.test.cjs": 'test("a", () => {});\n',
      "jest.config.cjs": 'module.exports = { testMatch: ["**/*.test.cjs"] };\n',
    });
    const vitest = await repo(vitestProject("{}"));
    for (const dir of [node, jest, vitest]) {
      const r = run(dir, ["--all", "--fail-if-none"], { FORCE_COLOR: "1" });
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stderr).not.toContain("could not confirm");
    }
  }, 60_000);

  it("a node --test run started inside another one still runs the tests", async () => {
    const dir = await repo({
      "package.json": JSON.stringify({ scripts: { test: "node --test" } }),
      "a.test.mjs": 'import test from "node:test";\ntest("a", () => { throw new Error("x"); });\n',
    });
    expect(run(dir, ["--all"], { NODE_TEST_CONTEXT: "child-v8" }).status).toBe(1);
  }, 60_000);

  it("Vitest with a root directory selects its tests", async () => {
    const dir = await repo(vitestProject('{ root: "app" }'));
    await writeFile(path.join(dir, "app/src/a.js"), "export const a = 2;\n");
    expect(run(dir, []).status).toBe(1);
  }, 60_000);

  it("the runner's exit code must agree with its message", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-code-"));
    for (const [runner, text, code] of [
      ["jest", "No tests found, exiting with code 0", 1],
      ["jest", "No tests found, exiting with code 1", 1],
      ["vitest", "No test files found, exiting with code 0", 1],
    ] as const) {
      const script = path.join(dir, "runner.cjs");
      await writeFile(
        script,
        `console.log(${JSON.stringify(text)}); process.exitCode = ${code};\n`,
      );
      const result = await executePlan(craft(dir, runner, [process.execPath, script]), {
        capture: true,
      });
      expect(result, text).toMatchObject({ exitCode: 1, noTestsFound: false });
    }
  });

  it("sees changes in submodules whatever the settings or their state", async () => {
    const inner = await repo({ "inner.cjs": "1\n" });
    const library = await repo({ "lib.cjs": "1\n" });
    git(library, ["submodule", "add", "-q", inner, "inner"]);
    git(library, ["config", "-f", ".gitmodules", "submodule.inner.ignore", "all"]);
    git(library, ["commit", "-qam", "nested"]);
    const dir = await repo(jestProject);
    git(dir, ["submodule", "add", "-q", library, "vendor"]);
    git(dir, ["submodule", "update", "-q", "--init", "--recursive"]);
    git(dir, ["commit", "-qm", "submodule"]);
    expect(getStatus(dir).changes).toEqual([]);
    const vendor = path.join(dir, "vendor");
    const strategy = () => buildPlan({ cwd: dir }).strategy;

    await writeFile(path.join(vendor, "inner", "inner.cjs"), "2\n");
    expect(strategy()).toContain("submodule");
    git(path.join(vendor, "inner"), ["checkout", "-q", "."]);
    expect(getStatus(dir).changes).toEqual([]);

    git(vendor, ["config", "status.showUntrackedFiles", "no"]);
    await writeFile(path.join(vendor, "new.cjs"), "");
    expect(strategy()).toContain("submodule");
    await rm(path.join(vendor, "new.cjs"));
    expect(getStatus(dir).changes).toEqual([]);

    await rm(path.join(vendor, ".git"));
    expect(strategy()).toContain("submodule");
  }, 60_000);

  it("an uninitialized, empty submodule is not a change", async () => {
    const library = await repo({ "lib.cjs": "1\n" });
    const dir = await repo(jestProject);
    git(dir, ["submodule", "add", "-q", library, "vendor"]);
    git(dir, ["commit", "-qm", "submodule"]);
    git(dir, ["submodule", "deinit", "-q", "-f", "vendor"]);
    expect(getStatus(dir).changes).toEqual([]);
  });

  it("a damaged repository does not fall through to the one around it", async () => {
    const outer = await repo({ ...jestProject, ".gitignore": "node_modules\ninner\n" });
    const inner = path.join(outer, "inner");
    await mkdir(path.join(inner, "src"), { recursive: true });
    git(inner, ["init", "-q"]);
    await rm(path.join(inner, ".git", "HEAD"));
    for (const cwd of [inner, path.join(inner, "src")])
      expect(() => getStatus(cwd)).toThrowError(expect.objectContaining({ exitCode: 3 }));
  });

  it.skipIf(process.platform !== "linux")(
    "a full disk while tests run is exit 5",
    async () => {
      const dir = await repo(vitestProject("{}"));
      const full = openSync("/dev/full", "w");
      const r = spawnSync(process.execPath, [cli, "run", "--all"], {
        cwd: dir,
        stdio: ["ignore", full, "ignore"],
      });
      closeSync(full);
      expect(r.status).toBe(5);
    },
    60_000,
  );

  it("a runner that reads its input does not wait forever", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-stdin-"));
    const script = path.join(dir, "runner.cjs");
    await writeFile(script, 'process.stdin.resume().on("end", () => console.log("done"));\n');
    const plan = craft(dir, "vitest", [process.execPath, script]);
    expect(await executePlan(plan, { capture: true, timeoutMs: 5000 })).toMatchObject({
      timedOut: false,
      exitCode: 0,
    });
  }, 20_000);
});

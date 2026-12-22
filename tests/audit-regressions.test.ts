import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  MAX_TIMEOUT_MS,
  TouchedTestsError,
  buildPlan,
  displayCommand,
  executePlan,
  formatPlan,
  getStatus,
  parseNameStatusZ,
  parseTimeoutMs,
  safeFileArg,
  validateTimeoutMs,
} from "../src/index.js";

/**
 * Regression tests for the 2026-12-21 adversarial audit. Each test
 * reproduces the original failure mode against real git repositories and
 * real Jest/Vitest binaries.
 */

const projectRoot = process.cwd();
const cliJs = path.join(projectRoot, "dist", "cli.js");

function git(cwd: string, args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}
async function repo(files: Record<string, string>, linkNodeModules = false): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-audit-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
  if (linkNodeModules)
    await symlink(path.join(projectRoot, "node_modules"), path.join(dir, "node_modules"), "dir");
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "test@example.invalid"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "init"]);
  return dir;
}
function runCli(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [cliJs, ...args], { cwd, encoding: "utf8", env });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}
const jestProject = {
  "package.json": JSON.stringify({ name: "fixture", devDependencies: { jest: "30.5.2" } }),
  "src/math.cjs": "exports.add = (a, b) => a + b;\n",
  "tests/math.test.cjs":
    'const { add } = require("../src/math.cjs");\ntest("add", () => expect(add(1, 2)).toBe(3));\n',
  "README.md": "# fixture\n",
};
const vitestProject = {
  "package.json": JSON.stringify({
    name: "fixture",
    type: "module",
    devDependencies: { vitest: "5.1.2" },
  }),
  "src/math.js": "export const add = (a, b) => a + b;\n",
  "tests/math.test.js":
    'import { expect, test } from "vitest";\nimport { add } from "../src/math.js";\ntest("add", () => expect(add(1, 2)).toBe(3));\n',
  "README.md": "# fixture\n",
};

beforeAll(() => {
  // Run tsc through Node: node_modules/.bin/tsc is a shell script on POSIX
  // and a .cmd shim on Windows, neither spawnable without a shell there.
  const tsc = path.join(projectRoot, "node_modules", "typescript", "bin", "tsc");
  const r = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json"], {
    cwd: projectRoot,
    encoding: "utf8",
  });
  if (r.status !== 0)
    throw new Error(
      `tsc build failed: ${r.error?.message ?? ""}${r.stdout ?? ""}${r.stderr ?? ""}`,
    );
}, 60_000);

/** Install a fake vitest as a real JS-entry package (the Windows-safe form). */
async function fakeVitest(dir: string, body: string): Promise<void> {
  const pkgDir = path.join(dir, "node_modules", "vitest");
  await mkdir(pkgDir, { recursive: true });
  await writeFile(
    path.join(pkgDir, "package.json"),
    JSON.stringify({ name: "vitest", version: "0.0.0-fake", bin: { vitest: "./fake.cjs" } }),
  );
  await writeFile(path.join(pkgDir, "fake.cjs"), body);
}

describe("installed bin (symlink entrypoint)", () => {
  // Windows: npm bins are .cmd shims and file symlinks need privilege;
  // entry-point logic is covered platform-independently via main().
  it.skipIf(process.platform === "win32")(
    "bin invoked through a symlink named touched-tests actually runs",
    async () => {
      await chmod(cliJs, 0o755); // npm/pnpm make the installed bin executable
      const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-bin-"));
      const link = path.join(dir, "touched-tests");
      await symlink(cliJs, link);
      const version = spawnSync(link, ["--version"], { encoding: "utf8" });
      expect(version.status).toBe(0);
      expect(version.stdout.trim()).toBe("0.1.0");
      const help = spawnSync(link, ["--help"], { encoding: "utf8" });
      expect(help.status).toBe(0);
      expect(help.stdout).toContain("plan");
      expect(help.stdout).toContain("run");
    },
    30_000,
  );
});

describe("Commander usage errors exit 2, help/version exit 0", () => {
  it("unknown command, unknown option, missing value, and no command are exit 2", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-usage-"));
    for (const args of [
      ["bogus-command"],
      ["plan", "--bogus"],
      ["run", "--timeout"],
      ["status", "--base"],
      [],
    ]) {
      expect(runCli(args, dir).status, args.join(" ")).toBe(2);
    }
    for (const args of [["--help"], ["--version"], ["run", "--help"], ["help", "plan"]]) {
      expect(runCli(args, dir).status, args.join(" ")).toBe(0);
    }
  }, 30_000);
});

describe("packaging", () => {
  it("prepack builds dist and publishConfig.access is public", async () => {
    const pkg = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
      publishConfig?: { access?: string };
    };
    expect(pkg.scripts["prepack"]).toBeTruthy();
    expect(pkg.publishConfig?.access).toBe("public");
  });
});

describe("flag injection through filenames", () => {
  it("safeFileArg prefixes only dash-leading paths", () => {
    expect(safeFileArg("--version")).toBe("./--version");
    expect(safeFileArg("--passWithNoTests")).toBe("./--passWithNoTests");
    expect(safeFileArg("src/math.js")).toBe("src/math.js");
    expect(safeFileArg("src/-odd.js")).toBe("src/-odd.js");
  });

  it("vitest: root file named --version is a file, its importing test runs", async () => {
    const dir = await repo(
      {
        ...vitestProject,
        "--version": "export default 42;\n",
        "tests/version.test.js":
          'import { expect, test } from "vitest";\nimport v from "../--version";\ntest("v", () => expect(v).toBe(42));\n',
      },
      true,
    );
    await writeFile(path.join(dir, "--version"), "export default 42;\n// touched\n");
    const plan = buildPlan({ cwd: dir });
    expect(plan.command?.slice(1)).toEqual([
      "related",
      "--run",
      path.join(plan.repository, "--version"),
    ]);
    expect(formatPlan(plan)).toContain("vitest related --run ./--version");
    expect(formatPlan(plan)).toContain("vitest related --run ./--version");
    const result = await executePlan(plan, { capture: true });
    expect(result.exitCode).toBe(0);
    expect(result.noTestsFound).toBe(false);
  }, 60_000);

  it("vitest: root file named --passWithNoTests does not become a flag", async () => {
    const dir = await repo({ ...vitestProject, "--passWithNoTests": "export default 43;\n" }, true);
    await writeFile(path.join(dir, "--passWithNoTests"), "export default 43;\n// touched\n");
    const plan = buildPlan({ cwd: dir });
    expect(plan.command).toContain(path.join(plan.repository, "--passWithNoTests"));
    expect(plan.command).not.toContain("--passWithNoTests");
    const result = await executePlan(plan, { capture: true });
    // No test imports it: honestly flagged as no related tests, not a
    // silent pass manufactured by the injected flag.
    expect(result.exitCode).toBe(0);
    expect(result.noTestsFound).toBe(true);
  }, 60_000);

  it("jest: root file named --version.cjs selects its importing test", async () => {
    const dir = await repo(
      {
        ...jestProject,
        "--version.cjs": "module.exports = 42;\n",
        "tests/version.test.cjs":
          'const v = require("../--version.cjs");\ntest("v", () => expect(v).toBe(42));\n',
      },
      true,
    );
    await writeFile(path.join(dir, "--version.cjs"), "module.exports = 42;\n// touched\n");
    const plan = buildPlan({ cwd: dir });
    expect(plan.command?.slice(1)).toEqual(["--findRelatedTests", "./--version.cjs"]);
    expect(formatPlan(plan)).toContain("jest --findRelatedTests ./--version.cjs");
    const result = await executePlan(plan, { capture: true });
    expect(result.exitCode).toBe(0);
    expect(result.noTestsFound).toBe(false);
  }, 60_000);

  it("jest: files named --version and --passWithNoTests never act as flags", async () => {
    const dir = await repo(
      { ...jestProject, "--version": "module.exports = 42;\n", "--passWithNoTests": "x\n" },
      true,
    );
    await writeFile(path.join(dir, "--version"), "module.exports = 42;\n// touched\n");
    await writeFile(path.join(dir, "--passWithNoTests"), "x\n// touched\n");
    const plan = buildPlan({ cwd: dir });
    expect(plan.command).toContain("./--version");
    expect(plan.command).toContain("./--passWithNoTests");
    expect(plan.command).not.toContain("--version");
    expect(plan.command).not.toContain("--passWithNoTests");
    const r = runCli(["run"], dir);
    // Jest cannot index extensionless files, so no related tests: exit 0
    // with our explicit warning, and never Jest's version printed as if
    // --version had been passed (the original bug: version + exit 0).
    expect(r.status).toBe(0);
    expect(r.stdout + r.stderr).toContain("no related tests were found");
    expect(r.stdout + r.stderr).not.toMatch(/^\d+\.\d+\.\d+$/m);
  }, 60_000);
});

describe("git -z filename handling", () => {
  it("parseNameStatusZ handles renames, spaces, and non-ASCII verbatim", () => {
    expect(
      parseNameStatusZ("R100\0old name.cjs\0new name.cjs\0M\0src/café.cjs\0D\0gone.cjs\0"),
    ).toEqual([
      { status: "renamed", from: "old name.cjs", path: "new name.cjs" },
      { status: "modified", path: "src/café.cjs" },
      { status: "deleted", path: "gone.cjs" },
    ]);
  });

  it("src/café.cjs and names with spaces reach status, plan, and the runner intact", async () => {
    const dir = await repo(
      {
        "package.json": JSON.stringify({ name: "fixture", devDependencies: { jest: "30.5.2" } }),
        "src/café.cjs": "exports.add = (a, b) => a + b;\n",
        "tests/café.test.cjs":
          'const { add } = require("../src/café.cjs");\ntest("add", () => expect(add(1, 2)).toBe(3));\n',
      },
      true,
    );
    await writeFile(path.join(dir, "src/café.cjs"), "exports.add = (a, b) => a + b + 0;\n");
    await writeFile(path.join(dir, "src/new file.cjs"), "exports.x = 1;\n");
    const status = getStatus(dir);
    expect(status.changes.map((c) => c.path)).toContain("src/café.cjs");
    expect(status.changes.map((c) => c.path)).toContain("src/new file.cjs");
    expect(status.changes.map((c) => c.path).join(" ")).not.toContain("\\303");
    const plan = buildPlan({ cwd: dir });
    expect(plan.command).toContain("src/café.cjs");
    const result = await executePlan(plan, { capture: true });
    expect(result.exitCode).toBe(0);
    expect(result.noTestsFound).toBe(false);
  }, 60_000);
});

describe("--base compares from the merge base (PR semantics)", () => {
  it("main advancing after the fork does not select files the branch never touched", async () => {
    const dir = await repo(
      {
        ...vitestProject,
        "src/other.js": "export const sub = (a, b) => a - b;\n",
        "tests/other.test.js":
          'import { expect, test } from "vitest";\nimport { sub } from "../src/other.js";\ntest("sub", () => expect(sub(3, 1)).toBe(2));\n',
      },
      true,
    );
    const fork = git(dir, ["rev-parse", "HEAD"]).trim();
    git(dir, ["checkout", "-qb", "feature"]);
    await writeFile(path.join(dir, "src/math.js"), "export const add = (a, b) => a + b + 0;\n");
    git(dir, ["commit", "-qam", "feature change"]);
    git(dir, ["checkout", "-q", "main"]);
    await writeFile(path.join(dir, "src/other.js"), "export const sub = (a, b) => a - b - 0;\n");
    git(dir, ["commit", "-qam", "main advances"]);
    git(dir, ["checkout", "-q", "feature"]);
    const status = getStatus(dir, "main");
    expect(status.mergeBase).toBe(fork);
    expect(status.changes.map((c) => c.path)).toEqual(["src/math.js"]);
    const plan = buildPlan({ cwd: dir, base: "main" });
    expect(plan.command?.slice(1)).toEqual([
      "related",
      "--run",
      path.join(plan.repository, "src/math.js"),
    ]);
    expect(plan.mergeBase).toBe(fork);
  }, 60_000);
});

describe("deletions and no related tests", () => {
  it("deletion-only change runs the full suite and catches the broken importer (jest)", async () => {
    const dir = await repo(jestProject, true);
    git(dir, ["rm", "-q", "src/math.cjs"]);
    const plan = buildPlan({ cwd: dir });
    expect(plan.fullSuite).toBe(true);
    expect(plan.strategy).toContain("deleted");
    expect(plan.note).toContain("full suite");
    expect(plan.command?.slice(1)).toEqual([]);
    const result = await executePlan(plan, { capture: true });
    // The test importing the deleted file fails: exit 1, not the old
    // misleading "nothing to run" exit 0.
    expect(result.exitCode).toBe(1);
    expect(result.noTestsFound).toBe(false);
  }, 60_000);

  it("deletion-only change plans the full suite (vitest)", async () => {
    const dir = await repo(vitestProject, true);
    git(dir, ["rm", "-q", "src/math.js"]);
    const plan = buildPlan({ cwd: dir });
    expect(plan.fullSuite).toBe(true);
    expect(plan.command?.slice(1)).toEqual(["run"]);
  }, 60_000);

  it("README-only change in jest is no-related-tests (exit 0, flagged), not a failure", async () => {
    const dir = await repo(jestProject, true);
    await writeFile(path.join(dir, "README.md"), "# fixture\n\nmore docs\n");
    const plan = buildPlan({ cwd: dir });
    expect(plan.fullSuite).toBe(false);
    const result = await executePlan(plan, { capture: true });
    expect(result.runnerExitCode).toBe(1); // Jest's own "No tests found" code
    expect(result.exitCode).toBe(0);
    expect(result.noTestsFound).toBe(true);
    const r = runCli(["run"], dir);
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("no related tests were found");
    expect(r.stderr).toContain("nothing was verified");
  }, 60_000);

  it("README-only change in vitest is flagged no-related-tests with a warning", async () => {
    const dir = await repo(vitestProject, true);
    await writeFile(path.join(dir, "README.md"), "# fixture\n\nmore docs\n");
    const result = await executePlan(buildPlan({ cwd: dir }), { capture: true });
    expect(result.exitCode).toBe(0);
    expect(result.noTestsFound).toBe(true);
    const r = runCli(["run", "--format", "json"], dir);
    expect(r.status).toBe(0);
    const parsed = JSON.parse(r.stdout) as { noTestsFound: boolean; exitCode: number };
    expect(parsed.noTestsFound).toBe(true);
    expect(parsed.exitCode).toBe(0);
  }, 60_000);

  it("full suite with no tests at all is exit 4, not pass or fail (jest --all)", async () => {
    const dir = await repo(
      {
        "package.json": JSON.stringify({ name: "fixture", devDependencies: { jest: "30.5.2" } }),
        "src/math.cjs": "exports.add = (a, b) => a + b;\n",
      },
      true,
    );
    const result = await executePlan(buildPlan({ cwd: dir, all: true }), { capture: true });
    expect(result.noTestsFound).toBe(true);
    expect(result.exitCode).toBe(4);
  }, 60_000);
});

describe("signal forwarding", () => {
  async function signalFixture(): Promise<{ dir: string; pidFile: string }> {
    const dir = await repo(vitestProject);
    await mkdir(path.join(dir, "node_modules", ".bin"), { recursive: true });
    const pidFile = path.join(dir, "pids.json");
    // Fake runner: spawns a grandchild sleeper and stays alive. If the CLI
    // does not forward the signal to the process group, both survive.
    const fake = [
      "#!/usr/bin/env node",
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      'const child = spawn("sleep", ["60"], { stdio: "ignore" });',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ runner: process.pid, grandchild: child.pid }));`,
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n");
    await writeFile(path.join(dir, "node_modules", ".bin", "vitest"), fake, { mode: 0o755 });
    await writeFile(path.join(dir, "src/math.js"), "export const add = (a, b) => a + b + 0;\n");
    return { dir, pidFile };
  }
  async function waitFor(file: string, timeoutMs = 15_000): Promise<void> {
    const start = Date.now();
    while (!existsSync(file)) {
      if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${file}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  function alive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  async function waitDead(pid: number, timeoutMs = 10_000): Promise<void> {
    const start = Date.now();
    while (alive(pid)) {
      if (Date.now() - start > timeoutMs) throw new Error(`pid ${pid} still alive`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  // Windows has no POSIX signals or process groups; runner kill there
  // degrades to child.kill() (documented in README).
  it.skipIf(process.platform === "win32").each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "%s to the CLI kills the runner group, no orphans, exit %i",
    async (signal, code) => {
      const { dir, pidFile } = await signalFixture();
      const cli: ChildProcess = spawn(process.execPath, [cliJs, "run"], {
        cwd: dir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      cli.stdout?.on("data", (d: Buffer) => (out += d.toString()));
      cli.stderr?.on("data", (d: Buffer) => (out += d.toString()));
      const exited = new Promise<number | null>((resolve) => cli.on("close", resolve));
      await waitFor(pidFile);
      const pids = JSON.parse(await readFile(pidFile, "utf8")) as {
        runner: number;
        grandchild: number;
      };
      expect(alive(pids.runner)).toBe(true);
      expect(alive(pids.grandchild)).toBe(true);
      cli.kill(signal); // signal only the CLI, like Ctrl-C / CI cancellation
      const exitCode = await exited;
      expect(exitCode, out).toBe(code);
      await waitDead(pids.runner);
      await waitDead(pids.grandchild);
    },
    60_000,
  );
});

describe("runner binary resolution (never PATH)", () => {
  it("missing local runner is exit 4 and a PATH fake is never executed", async () => {
    const dir = await repo(vitestProject); // no node_modules at all
    await writeFile(path.join(dir, "src/math.js"), "export const add = (a, b) => a + b + 0;\n");
    const fakeDir = await mkdtemp(path.join(tmpdir(), "touched-tests-path-"));
    const marker = path.join(fakeDir, "path-fake-ran");
    if (process.platform === "win32") {
      await writeFile(
        path.join(fakeDir, "vitest.cmd"),
        `@echo off\r\ntype nul > "${marker}"\r\nexit /b 0\r\n`,
      );
    } else {
      await writeFile(path.join(fakeDir, "vitest"), `#!/bin/sh\ntouch ${marker}\nexit 0\n`, {
        mode: 0o755,
      });
    }
    const env = {
      ...process.env,
      PATH: `${fakeDir}${path.delimiter}${process.env["PATH"] ?? ""}`,
    };
    expect(() => buildPlan({ cwd: dir })).toThrowError(TouchedTestsError);
    try {
      buildPlan({ cwd: dir });
      expect.unreachable();
    } catch (err) {
      expect((err as TouchedTestsError).exitCode).toBe(4);
      expect((err as Error).message).toContain(
        process.platform === "win32" ? "node_modules/vitest" : "node_modules/.bin/vitest",
      );
    }
    const r = runCli(["run"], dir, env);
    expect(r.status).toBe(4);
    expect(r.stderr).toContain("Refusing to run");
    expect(existsSync(marker)).toBe(false);
  }, 60_000);

  it("local bin wins over a contaminated PATH", async () => {
    const dir = await repo(vitestProject);
    const localMarker = path.join(dir, "local-ran");
    await fakeVitest(
      dir,
      `require("node:fs").writeFileSync(${JSON.stringify(localMarker)}, "");\n`,
    );
    const fakeDir = await mkdtemp(path.join(tmpdir(), "touched-tests-path-"));
    const pathMarker = path.join(fakeDir, "path-fake-ran");
    if (process.platform === "win32") {
      await writeFile(
        path.join(fakeDir, "vitest.cmd"),
        `@echo off\r\ntype nul > "${pathMarker}"\r\nexit /b 99\r\n`,
      );
    } else {
      await writeFile(path.join(fakeDir, "vitest"), `#!/bin/sh\ntouch ${pathMarker}\nexit 99\n`, {
        mode: 0o755,
      });
    }
    await writeFile(path.join(dir, "src/math.js"), "export const add = (a, b) => a + b + 0;\n");
    const env = {
      ...process.env,
      PATH: `${fakeDir}${path.delimiter}${process.env["PATH"] ?? ""}`,
    };
    const r = runCli(["run"], dir, env);
    expect(r.status).toBe(0);
    expect(existsSync(localMarker)).toBe(true);
    expect(existsSync(pathMarker)).toBe(false);
  }, 60_000);
});

describe("--timeout validation", () => {
  it("parseTimeoutMs accepts the documented range and rejects everything else with exit 2", () => {
    expect(parseTimeoutMs("1")).toBe(1);
    expect(parseTimeoutMs("600000")).toBe(600_000);
    expect(parseTimeoutMs(String(MAX_TIMEOUT_MS))).toBe(MAX_TIMEOUT_MS);
    for (const bad of [
      "0",
      "-5",
      "abc",
      "1.5",
      "",
      "1e9",
      String(MAX_TIMEOUT_MS + 1),
      "99999999999999999999999999",
    ]) {
      try {
        parseTimeoutMs(bad);
        expect.unreachable(bad);
      } catch (err) {
        expect(err).toBeInstanceOf(TouchedTestsError);
        expect((err as TouchedTestsError).exitCode).toBe(2);
      }
    }
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31, 1.5]) {
      expect(() => validateTimeoutMs(bad)).toThrowError(TouchedTestsError);
    }
  });

  it("CLI rejects giant/zero/non-numeric timeouts with exit 2 before running anything", async () => {
    const dir = await repo(vitestProject, true);
    await writeFile(path.join(dir, "src/math.js"), "export const add = (a, b) => a + b + 0;\n");
    for (const bad of ["0", "abc", "99999999999999999999999999", String(MAX_TIMEOUT_MS + 1)]) {
      const r = runCli(["run", "--timeout", bad], dir);
      expect(r.status, bad).toBe(2);
      expect(r.stderr).toContain("Invalid --timeout");
    }
  }, 60_000);

  it("executePlan rejects an overflowing timeout instead of firing instantly", async () => {
    const dir = await repo(vitestProject, true);
    await writeFile(path.join(dir, "src/math.js"), "export const add = (a, b) => a + b + 0;\n");
    const plan = buildPlan({ cwd: dir });
    await expect(executePlan(plan, { timeoutMs: 2 ** 31, capture: true })).rejects.toThrowError(
      TouchedTestsError,
    );
    await expect(executePlan(plan, { timeoutMs: 0, capture: true })).rejects.toThrowError(
      TouchedTestsError,
    );
  }, 60_000);
});

describe("Windows runner resolution and command display", () => {
  it("displayCommand never relativizes bare arguments (flags/subcommands)", () => {
    const root = process.platform === "win32" ? "D:\\a\\repo" : "/repo";
    const entry =
      process.platform === "win32"
        ? "D:\\a\\repo\\node_modules\\vitest\\vitest.mjs"
        : "/repo/node_modules/vitest/vitest.mjs";
    expect(displayCommand([entry, "related", "--run", "./--version"], root)).toBe(
      "vitest related --run ./--version",
    );
    expect(displayCommand([process.execPath, "--test"], root)).toBe("node --test");
    expect(displayCommand(null, root)).toBe("(none)");
  });

  it("plan resolves the runner JS entry inside node_modules, argv intact", async () => {
    const dir = await repo(vitestProject, true);
    await writeFile(path.join(dir, "src/math.js"), "export const add = (a, b) => a + b + 0;\n");
    const plan = buildPlan({ cwd: dir });
    expect(plan.command?.[0]).toMatch(/node_modules[/\\]vitest[/\\]vitest\.mjs$/);
    expect(plan.command?.slice(1)).toEqual([
      "related",
      "--run",
      path.join(plan.repository, "src/math.js"),
    ]);
    expect(formatPlan(plan)).toContain("vitest related --run src/math.js");
    const result = await executePlan(plan, { capture: true });
    expect(result.exitCode).toBe(0);
  }, 60_000);
});

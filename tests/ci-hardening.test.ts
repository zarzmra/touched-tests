// Regression tests for the 2026-12-21 distribution audit:
// P2-4 (--fail-if-none) and P2-5 (command-line length on Windows).
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/cli.js";
import { MAX_COMMAND_CHARS, buildPlan, commandLength, displayCommand } from "../src/index.js";

function git(cwd: string, args: string[]): void {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}
async function repo(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "touched-tests-ci-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
  // The real vitest from this repository, as a project-local dependency.
  await symlink(path.join(process.cwd(), "node_modules"), path.join(dir, "node_modules"), "dir");
  await writeFile(path.join(dir, ".gitignore"), "node_modules\n");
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
  "tests/math.test.js":
    'import { expect, test } from "vitest";\nimport { add } from "../src/math.js";\ntest("add", () => expect(add(1, 2)).toBe(3));\n',
  "README.md": "# fixture\n",
};

const cwd = process.cwd();
beforeEach(() => process.chdir(cwd));
afterEach(() => {
  process.chdir(cwd);
  vi.restoreAllMocks();
});
async function capture(dir: string, args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => err.push(a.join(" ")));
  process.chdir(dir);
  const code = await main(["node", "touched-tests", ...args]);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("P2-4 --fail-if-none", () => {
  it("no changed files: exit 0 by default, exit 6 with --fail-if-none", async () => {
    const dir = await repo(vitestProject);
    expect((await capture(dir, ["run"])).code).toBe(0);
    const strict = await capture(dir, ["run", "--fail-if-none"]);
    expect(strict.code).toBe(6);
    expect(strict.err).toContain("--fail-if-none: no test ran");
  });

  it("no related tests: warning and exit 0 by default, exit 6 with --fail-if-none", async () => {
    const dir = await repo(vitestProject);
    await writeFile(path.join(dir, "README.md"), "# fixture, edited\n");
    const plain = await capture(dir, ["run"]);
    expect(plain.code).toBe(0);
    expect(plain.err).toContain("no related tests were found");
    const strict = await capture(dir, ["run", "--fail-if-none", "--format", "json"]);
    expect(strict.code).toBe(6);
    const parsed = JSON.parse(strict.out) as {
      exitCode: number;
      noTestsFound: boolean;
      failIfNone: boolean;
    };
    expect(parsed).toMatchObject({ exitCode: 6, noTestsFound: true, failIfNone: true });
  });

  it("related tests that run keep their own exit code", async () => {
    const dir = await repo(vitestProject);
    await writeFile(path.join(dir, "src/math.js"), "export const add = (a, b) => a + b + 0;\n");
    expect((await capture(dir, ["run", "--fail-if-none"])).code).toBe(0);
    await writeFile(path.join(dir, "src/math.js"), "export const add = (a, b) => a - b;\n");
    expect((await capture(dir, ["run", "--fail-if-none"])).code).toBe(1);
  });
});

describe("P2-5 command-line length", () => {
  it("commandLength counts a separator per argument", () => {
    expect(commandLength(["ab", "c"])).toBe(2 + 3 + 1 + 3);
    expect(MAX_COMMAND_CHARS).toBeLessThan(32_767);
  });

  it("awkward names stay separate argv entries, never shell-joined", async () => {
    const long = `src/${"deep/".repeat(20)}file-with-a-really-long-name.js`;
    const names = ["src/con espacio.js", "src/café ñ.js", "--version.js", "-x.js", long];
    const files: Record<string, string> = { ...vitestProject };
    for (const n of names) files[n] = "export const x = 1;\n";
    const dir = await repo(files);
    for (const n of names) await writeFile(path.join(dir, n), "export const x = 2;\n");
    const plan = buildPlan({ cwd: dir });
    expect(plan.fullSuite).toBe(false);
    const args = plan.command?.slice(3) ?? [];
    expect(args.sort()).toEqual(names.map((name) => path.join(plan.repository, name)).sort());
    expect(displayCommand(plan.command, plan.repository)).toContain(" ./--version.js");
    expect(displayCommand(plan.command, plan.repository)).toContain('"src/con espacio.js"');
  });

  it("many changed files exceeding the limit fall back to the full suite", async () => {
    const files: Record<string, string> = { ...vitestProject };
    const count = 400;
    for (let i = 0; i < count; i++)
      files[`src/generated/module-with-a-long-descriptive-name-${String(i).padStart(4, "0")}.js`] =
        `export const v${i} = ${i};\n`;
    const dir = await repo(files);
    for (let i = 0; i < count; i++)
      await writeFile(
        path.join(
          dir,
          `src/generated/module-with-a-long-descriptive-name-${String(i).padStart(4, "0")}.js`,
        ),
        `export const v${i} = ${i + 1};\n`,
      );
    const plan = buildPlan({ cwd: dir });
    expect(plan.fullSuite).toBe(true);
    expect(plan.strategy).toBe("full suite (too many changed files for one command line)");
    expect(plan.note).toContain(`${count} changed files`);
    expect(plan.command?.slice(1)).toEqual(["run"]);
    expect(commandLength(plan.command ?? [])).toBeLessThan(MAX_COMMAND_CHARS);
    // And it really runs: the full suite passes.
    const r = await capture(dir, ["run"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Full suite required: yes");
  });
});

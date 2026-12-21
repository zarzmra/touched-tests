#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Command, CommanderError } from "commander";
import {
  TOOL_NAME,
  VERSION,
  TouchedTestsError,
  buildPlan,
  displayCommand,
  executePlan,
  formatPlan,
  getStatus,
  parseTimeoutMs,
} from "./index.js";

interface CommonOpts {
  base?: string;
  runner?: string;
  format: string;
}
function fail(err: unknown): void {
  if (err instanceof TouchedTestsError) {
    console.error(err.message);
    process.exitCode = err.exitCode;
  } else {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 5;
  }
}
function validFormat(format: string): boolean {
  if (format === "terminal" || format === "json") return true;
  console.error(`Invalid --format "${format}". Use terminal or json.`);
  process.exitCode = 2;
  return false;
}

export function createProgram(): Command {
  const program = new Command();
  program
    .name(TOOL_NAME)
    .description("Run the tests affected by your code changes.")
    .version(VERSION)
    // Usage errors must surface as exit 2 (see docs/EXIT-CODES.md), not
    // Commander's default 1, which here means "tests failed".
    .exitOverride();
  program
    .command("status")
    .exitOverride()
    .description("Show repository, branch, and changed files.")
    .option("--base <ref>", "compare against the merge base with a git reference")
    .option("--format <format>", "output format: terminal or json", "terminal")
    .action((opts: CommonOpts) => {
      if (!validFormat(opts.format)) return;
      try {
        const status = getStatus(process.cwd(), opts.base);
        if (opts.format === "json") console.log(JSON.stringify(status, null, 2));
        else {
          console.log(
            `Repository: ${status.root}\nBranch: ${status.branch}${status.base ? `\nBase: ${status.base}` : ""}${status.mergeBase ? `\nMerge base: ${status.mergeBase}` : ""}\nChanged files: ${status.changes.length}`,
          );
          for (const c of status.changes)
            console.log(`  ${c.status}  ${c.from ? `${c.from} -> ` : ""}${c.path}`);
        }
      } catch (err) {
        fail(err);
      }
    });
  program
    .command("plan")
    .exitOverride()
    .description("Show which tests would run, without executing them.")
    .option("--base <ref>", "compare against the merge base with a git reference")
    .option("--runner <name>", "vitest, jest, or node")
    .option("--all", "plan the full suite")
    .option("--format <format>", "output format: terminal or json", "terminal")
    .action((opts: CommonOpts & { all?: boolean }) => {
      if (!validFormat(opts.format)) return;
      try {
        const plan = buildPlan({
          ...(opts.base ? { base: opts.base } : {}),
          ...(opts.runner ? { runner: opts.runner } : {}),
          all: opts.all ?? false,
        });
        if (opts.format === "json") console.log(JSON.stringify(plan, null, 2));
        else
          console.log(
            formatPlan(plan, process.stdout.isTTY === true && !process.env["NO_COLOR"]) +
              "\nUse `run` to execute the plan.",
          );
      } catch (err) {
        fail(err);
      }
    });
  program
    .command("run")
    .exitOverride()
    .description("Run the tests affected by your changes using the runner's native selection.")
    .option("--base <ref>", "compare against the merge base with a git reference")
    .option("--runner <name>", "vitest, jest, or node")
    .option("--all", "run the full suite")
    .option("--dry-run", "show the plan without executing")
    .option("--timeout <ms>", "runner timeout in milliseconds (integer, 1 to 86400000)", "600000")
    .option("--format <format>", "output format: terminal or json", "terminal")
    .action(async (opts: CommonOpts & { all?: boolean; dryRun?: boolean; timeout: string }) => {
      if (!validFormat(opts.format)) return;
      let timeoutMs: number;
      try {
        timeoutMs = parseTimeoutMs(opts.timeout);
      } catch (err) {
        fail(err);
        return;
      }
      try {
        const plan = buildPlan({
          ...(opts.base ? { base: opts.base } : {}),
          ...(opts.runner ? { runner: opts.runner } : {}),
          all: opts.all ?? false,
        });
        if (opts.dryRun) {
          if (opts.format === "json")
            console.log(JSON.stringify({ plan, executed: false, exitCode: 0 }, null, 2));
          else
            console.log(
              formatPlan(plan, process.stdout.isTTY === true && !process.env["NO_COLOR"]) +
                "\nDry run: nothing executed.",
            );
          process.exitCode = 0;
          return;
        }
        if (opts.format !== "json")
          console.log(formatPlan(plan, process.stdout.isTTY === true && !process.env["NO_COLOR"]));
        const result = await executePlan(plan, { timeoutMs, capture: opts.format === "json" });
        if (result.noTestsFound && !plan.fullSuite) {
          console.error(
            "Warning: no related tests were found for the changed files; no tests ran and nothing was verified. Use --all to run the full suite.",
          );
        } else if (result.noTestsFound && plan.fullSuite) {
          console.error(
            "Error: the full suite contains no tests; nothing was verified. Check the runner configuration.",
          );
        }
        if (opts.format === "json") {
          console.log(
            JSON.stringify(
              { ...result, command: displayCommand(plan.command, plan.repository) },
              null,
              2,
            ),
          );
        } else if (result.executed) {
          console.log(
            `Finished in ${result.durationMs}ms. Runner exit code: ${result.runnerExitCode ?? "none"}${result.timedOut ? " (timed out)" : ""}${result.signal ? ` (interrupted by ${result.signal})` : ""}.`,
          );
          if (!plan.fullSuite && !result.noTestsFound)
            console.log(
              "Note: only the selected tests ran; this does not prove the full suite passes.",
            );
        }
        process.exitCode = result.exitCode;
      } catch (err) {
        fail(err);
      }
    });
  return program;
}

/**
 * True when this file is the process entry point. npm/pnpm install the bin
 * as a symlink named `touched-tests`, so comparing `argv[1]` against a
 * filename suffix would make the installed CLI a silent no-op exiting 0.
 * Compare real paths instead, which resolves the symlink to this file.
 */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    await createProgram().parseAsync(process.argv);
  } catch (err) {
    if (err instanceof CommanderError) {
      // Help/version exit 0; every usage error (unknown command/option,
      // missing argument, no command) is exit 2, never 1 ("tests failed").
      process.exitCode = err.exitCode === 0 ? 0 : 2;
    } else {
      fail(err);
    }
  }
}

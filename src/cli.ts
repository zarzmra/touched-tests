#!/usr/bin/env node
import { Command } from "commander";
import {
  TOOL_NAME,
  VERSION,
  TouchedTestsError,
  buildPlan,
  displayCommand,
  executePlan,
  formatPlan,
  getStatus,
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
    .version(VERSION);
  program
    .command("status")
    .description("Show repository, branch, and changed files.")
    .option("--base <ref>", "compare against a git reference")
    .option("--format <format>", "output format: terminal or json", "terminal")
    .action((opts: CommonOpts) => {
      if (!validFormat(opts.format)) return;
      try {
        const status = getStatus(process.cwd(), opts.base);
        if (opts.format === "json") console.log(JSON.stringify(status, null, 2));
        else {
          console.log(
            `Repository: ${status.root}\nBranch: ${status.branch}${status.base ? `\nBase: ${status.base}` : ""}\nChanged files: ${status.changes.length}`,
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
    .description("Show which tests would run, without executing them.")
    .option("--base <ref>", "compare against a git reference")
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
    .description("Run the tests affected by your changes using the runner's native selection.")
    .option("--base <ref>", "compare against a git reference")
    .option("--runner <name>", "vitest, jest, or node")
    .option("--all", "run the full suite")
    .option("--dry-run", "show the plan without executing")
    .option("--timeout <ms>", "runner timeout in milliseconds", "600000")
    .option("--format <format>", "output format: terminal or json", "terminal")
    .action(async (opts: CommonOpts & { all?: boolean; dryRun?: boolean; timeout: string }) => {
      if (!validFormat(opts.format)) return;
      const timeoutMs = Number(opts.timeout);
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        console.error("Invalid --timeout. Use a positive number of milliseconds.");
        process.exitCode = 2;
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
            `Finished in ${result.durationMs}ms. Runner exit code: ${result.runnerExitCode ?? "none"}${result.timedOut ? " (timed out)" : ""}.`,
          );
          if (!plan.fullSuite)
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

const entry = process.argv[1] ?? "";
if (entry.endsWith("cli.js") || entry.endsWith("cli.ts")) {
  await createProgram().parseAsync(process.argv);
}

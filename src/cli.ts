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
  printable,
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
            `Repository: ${status.root}\nBranch: ${printable(status.branch)}${status.base ? `\nBase: ${printable(status.base)}` : ""}${status.mergeBase ? `\nMerge base: ${status.mergeBase}` : ""}\nChanged files: ${status.changes.length}`,
          );
          for (const c of status.changes)
            console.log(
              `  ${c.status}  ${c.from ? `${printable(c.from)} -> ` : ""}${printable(c.path)}`,
            );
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
          ...(opts.base !== undefined ? { base: opts.base } : {}),
          ...(opts.runner !== undefined ? { runner: opts.runner } : {}),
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
    .option(
      "--fail-if-none",
      "exit 6 when no test ran (no changed files, or no related tests), instead of 0",
    )
    .action(
      async (
        opts: CommonOpts & {
          all?: boolean;
          dryRun?: boolean;
          timeout: string;
          failIfNone?: boolean;
        },
      ) => {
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
            ...(opts.base !== undefined ? { base: opts.base } : {}),
            ...(opts.runner !== undefined ? { runner: opts.runner } : {}),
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
            console.log(
              formatPlan(plan, process.stdout.isTTY === true && !process.env["NO_COLOR"]),
            );
          const executed = await executePlan(plan, { timeoutMs, capture: opts.format === "json" });
          // --fail-if-none: "nothing ran" must not look like a pass in CI.
          const unconfirmed =
            executed.executed &&
            executed.exitCode === 0 &&
            !executed.noTestsFound &&
            !executed.testsConfirmed;
          const noneRan = !executed.executed || executed.noTestsFound || unconfirmed;
          const result =
            opts.failIfNone && noneRan && executed.exitCode === 0
              ? { ...executed, exitCode: 6 }
              : executed;
          if (opts.failIfNone && noneRan && result.exitCode === 6)
            console.error(
              unconfirmed
                ? "Error: --fail-if-none: the runner's output does not show that any test passed (exit 6)."
                : "Error: --fail-if-none: no test ran, so nothing was verified (exit 6). Use --all to run the full suite.",
            );
          if (unconfirmed)
            console.error(
              "Warning: could not confirm that any test ran: the runner exited 0, but its output has no summary with passed tests (only skipped tests, or a reporter such as json, junit or dot).",
            );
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
                {
                  ...result,
                  failIfNone: opts.failIfNone ?? false,
                  command: displayCommand(plan.command, plan.repository),
                },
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
      },
    );
  return program;
}

/**
 * True when this file is the process entry point. npm/pnpm install the bin
 * as a symlink named `touched-tests`, so comparing `argv[1]` against a
 * filename suffix would make the installed CLI a silent no-op exiting 0.
 * Compare real paths instead, which resolves the symlink to this file.
 */
export function isEntryPoint(argv1: string | undefined = process.argv[1]): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

/** Run the CLI and return its exit code (0 ok, 1 tests failed, 2 usage). */
export async function main(argv: string[] = process.argv): Promise<number> {
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    if (argv.length <= 2) {
      console.error(createProgram().helpInformation());
      return 2;
    }
    await createProgram().parseAsync(argv);
    return typeof process.exitCode === "number" ? process.exitCode : 0;
  } catch (err) {
    if (err instanceof CommanderError) return err.exitCode === 0 ? 0 : 2;
    fail(err);
    return typeof process.exitCode === "number" ? process.exitCode : 5;
  } finally {
    process.exitCode = previousExitCode;
  }
}

if (isEntryPoint()) {
  // A reader that leaves early ("| head") is not an error; a report that
  // could not be written (full disk) is.
  let outputFailed = false;
  for (const stream of [process.stdout, process.stderr])
    stream.on("error", (err: NodeJS.ErrnoException) => {
      outputFailed ||= err.code !== "EPIPE";
    });
  process.on("exit", () => {
    if (outputFailed && !process.exitCode) process.exitCode = 5;
  });
  process.exitCode = await main();
}

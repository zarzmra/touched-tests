import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // Tests spawn real git/Jest/Vitest processes; the 5s default flakes
    // under parallel load.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // Tests spawn real Vitest/Jest runs on fixture projects, some of which
    // fail on purpose. Inside GitHub Actions those nested runs would print
    // ::error annotations for the intended failures. Workers (and therefore
    // the nested runners they spawn) see GITHUB_ACTIONS=false; this
    // process's own reporter still annotates real failures of this suite.
    env: { GITHUB_ACTIONS: "false" },
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text", "json-summary"],
      thresholds: { lines: 85, branches: 80, functions: 85 },
    },
  },
});

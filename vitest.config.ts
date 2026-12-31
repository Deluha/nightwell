import { defineConfig } from "vitest/config";

// Thresholds: 80% overall; 90% for the engine, model, score and plan modules (ROADMAP.md, Tests).
const strict = { lines: 90, branches: 90 };

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    // The live proofs create a login role in the shared fixture while they scan, and a snapshot of the
    // fixture lists every role; live files therefore run one after another.
    fileParallelism: process.env["NIGHTWELL_LIVE"] !== "1",
    setupFiles: ["tests/setup/offline.ts"],
    // The hosted Windows runners need several times as long as the others for the heavier tests.
    ...(process.platform === "win32" ? { testTimeout: 30_000 } : {}),
    coverage: {
      provider: "v8",
      include: [
        "src/**/*.ts",
        "scripts/checkers/**/*.ts",
        "scripts/lib/glob.ts",
        "scripts/lib/problem.ts",
      ],
      exclude: ["src/cli/main.ts"],
      reporter: ["text-summary", "lcov"],
      thresholds: {
        lines: 80,
        branches: 80,
        "src/engine/**": strict,
        "src/model/**": strict,
        "src/score/**": strict,
        "src/plan/**": strict,
        "src/gate/**": strict,
      },
    },
  },
});

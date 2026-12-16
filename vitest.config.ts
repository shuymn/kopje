import { defineConfig } from "vitest/config";

const covered = ["src/**/*.{ts,tsx}", "cli/**/*.js"];

export default defineConfig({
  test: {
    projects: ["packages/kopje/vitest.config.ts", "packages/kopje/vitest.node.config.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text-summary", "html"],
      include: [...covered, ...covered.map((glob) => `packages/kopje/${glob}`)],
      exclude: ["**/*.d.ts"],
    },
  },
});

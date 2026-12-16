import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "kopje-cli",
    environment: "node",
    include: [fileURLToPath(new URL("./test-node/**/*.test.ts", import.meta.url))],
    testTimeout: 20_000,
  },
});

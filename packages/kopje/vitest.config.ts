import { fileURLToPath } from "node:url";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: fileURLToPath(new URL("./wrangler.jsonc", import.meta.url)) },
      miniflare: {
        bindings: { SETUP_TOKEN: "setup-token-of-at-least-32-characters", USER_KEK: "test-user-kek" },
        ratelimits: {
          APP_REGISTRATION_LIMIT: { namespace_id: "4201", simple: { limit: 1_000_000, period: 60 } },
          LOGIN_LIMIT: { namespace_id: "4202", simple: { limit: 1_000_000, period: 60 } },
        },
      },
    }),
  ],
  resolve: { alias: { postcss: fileURLToPath(new URL("./stubs/postcss.cjs", import.meta.url)) } },
  test: {
    name: "kopje",
    include: [fileURLToPath(new URL("./test/**/*.test.ts", import.meta.url))],
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: ["sanitize-html"],
        },
      },
    },
    isolate: false,
    testTimeout: 20_000,
    fsModuleCache: false,
  },
});

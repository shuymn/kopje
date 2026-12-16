import { fileURLToPath } from "node:url";

import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

// The files of one worker share one CoreStore (isolate: false), and two of them need it as a new install leaves it:
// skeleton.test.ts reads the defaults and m1a.test.ts runs /setup. They come first, so each is the first file of its
// worker or follows only the other; every later file sets up the install itself when it finds none.
const FIRST = ["skeleton.test.ts", "m1a.test.ts"];

class InstallOrder extends BaseSequencer {
  override sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const first = FIRST.flatMap((name) => files.filter((file) => file.moduleId.endsWith(`/${name}`)));
    return Promise.resolve([...first, ...files.filter((file) => !first.includes(file))]);
  }
}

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
    sequence: { sequencer: InstallOrder },
    testTimeout: 20_000,
    fsModuleCache: false,
  },
});

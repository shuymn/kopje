import { copyFile, mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildMaintenance } from "../scripts/build-maintenance.mjs";

// The npm package ships no sources: there the cutover loads its runtime from dist/maintenance-render.js
// (cli/lib/cutover/kopje-runtime.js), built from src/maintenance-render.ts. A package laid out as npm ships it,
// kopje-runtime.js and the built bundle with no src/, must give the cutover every name the sources give it, working.

const root = fileURLToPath(new URL("..", import.meta.url));
// Under the package's node_modules, as the other bundle caches: the build's scratch files stay there too.
const cache = join(root, "node_modules", ".cache", "kopje-runtime");
const packaged = join(cache, "package");
const runtimePath = join(packaged, "cli", "lib", "cutover", "kopje-runtime.js");

beforeAll(async () => {
  await rm(cache, { recursive: true, force: true });
  await mkdir(dirname(runtimePath), { recursive: true });
  await copyFile(join(root, "cli", "lib", "cutover", "kopje-runtime.js"), runtimePath);
  const tmp = process.env.TMPDIR;
  process.env.TMPDIR = join(cache, "tmp");
  await mkdir(process.env.TMPDIR, { recursive: true });
  try {
    buildMaintenance(join(packaged, "dist"));
  } finally {
    process.env.TMPDIR = tmp;
  }
}, 300_000);

afterAll(async () => {
  await rm(cache, { recursive: true, force: true });
});

describe("the packaged cutover runtime", () => {
  it("loads every name from the built bundle when the package has no sources, and the writers work", async () => {
    const source = await readFile(runtimePath, "utf8");
    const names = /export const \{([^}]*)\} = runtime/.exec(source)?.[1]?.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
    expect(names).toEqual(expect.arrayContaining(["storedInstanceSetting", "isBlank", "INSTANCE_DOCUMENTS"]));
    const packagedRuntime = (await import(runtimePath)) as Record<string, unknown>;
    const fromSources = (await import("../cli/lib/cutover/kopje-runtime.js")) as Record<string, unknown>;
    expect(names.filter((name) => packagedRuntime[name] === undefined)).toEqual([]);
    for (const name of names) {
      expect(typeof packagedRuntime[name], name).toBe(typeof fromSources[name]);
    }
    const stored = packagedRuntime.storedInstanceSetting as (name: string, value: string) => string | null;
    expect(stored("title", "T".repeat(1025))).toBe("T".repeat(1024));
    expect(stored("privacy_policy", " \v ")).toBeNull();
    expect((packagedRuntime.isBlank as (text: string) => boolean)("　")).toBe(false);
    expect(packagedRuntime.INSTANCE_DOCUMENTS).toEqual(fromSources.INSTANCE_DOCUMENTS);
    expect((packagedRuntime.sanitizeRemoteHtml as (html: string) => string)("<p>a<script>x</script></p>")).toBe(
      "<p>a</p>",
    );
    const literal = packagedRuntime.valueLiteral as (type: string, value: Uint8Array) => string;
    expect(literal("text", new Uint8Array([0x61, 0x00]))).toBe("CAST(X'6100' AS TEXT)");
    expect(literal("blob", new Uint8Array([0x00, 0xff]))).toBe("X'00FF'");
    const bounds = {
      EDIT_MEDIA_BYTES: 315_392,
      MAX_STATUS_MEDIA: 4,
      ACCOUNT_OCCURRENCE_JSON_MAX: 150_428,
      EDIT_ENTRY_JSON_MAX: 78_002,
      EDIT_FRAME_JSON_MAX: 146,
      HISTORY_ANSWER_BYTES: 8_388_607,
    };
    expect(names).toEqual(
      expect.arrayContaining(["focusOf", "storedBlurhash", "adoptedMedia", ...Object.keys(bounds)]),
    );
    expect(Object.fromEntries(Object.keys(bounds).map((name) => [name, packagedRuntime[name]]))).toEqual(bounds);
    expect((packagedRuntime.focusOf as (value: unknown) => unknown)("0.5,0.25")).toEqual({ x: 0.5, y: 0.25 });
    const blurhash = packagedRuntime.storedBlurhash as (value: unknown) => string | null;
    expect([blurhash("LEHV6nWB2yk8pyo0adR*.7kCMdnj"), blurhash("LEHV6nWB2yk8pyo0adR*.7kCMdn")]).toEqual([
      "LEHV6nWB2yk8pyo0adR*.7kCMdnj",
      null,
    ]);
    const adopted = packagedRuntime.adoptedMedia as (value: unknown) => unknown;
    expect(
      adopted([
        { type: "Link", href: "https://link.example/", url: "https://m.example/card" },
        { type: "Image", url: "https://m.example/a.png" },
      ]),
    ).toEqual([{ index: 1, url: "https://m.example/a.png" }]);
  });
});

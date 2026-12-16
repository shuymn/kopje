// Deterministically builds src/web/kopje.css (minified) and src/client/main.ts as content-hashed
// public/assets/kopje.<hash>.{css,js} and writes their paths to src/web/asset-versions.ts.
// No git tag history is required.
//
//   node scripts/build-assets.mjs          writes the files
//   node scripts/build-assets.mjs --check  verifies files on disk match the deterministic build
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildSync, transformSync } from "esbuild";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ASSETS = "public/assets";
const VERSIONS = "src/web/asset-versions.ts";
const OWNED = /^kopje(?:\.[0-9a-f]{10})?\.(?:css|js)$/;

/** @param {string} root */
export function bundle(root) {
  const result = buildSync({
    absWorkingDir: root,
    entryPoints: ["src/client/main.ts"],
    tsconfig: "src/client/tsconfig.json",
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    minify: true,
    sourcemap: false,
    legalComments: "none",
    charset: "utf8",
    write: false,
    logLevel: "silent",
  });
  return Buffer.from(/** @type {import("esbuild").OutputFile} */ (result.outputFiles[0]).contents);
}

/** @param {string} root */
export function stylesheet(root) {
  const text = readFileSync(join(root, "src/web/kopje.css"), "utf8");
  const result = transformSync(text, {
    loader: "css",
    sourcefile: "src/web/kopje.css",
    minifyWhitespace: true,
    sourcemap: false,
    legalComments: "none",
    charset: "utf8",
    logLevel: "silent",
  });
  if (result.warnings.length > 0) {
    const first = /** @type {import("esbuild").Message} */ (result.warnings[0]);
    throw new Error(`build-assets: esbuild warning in kopje.css: ${first.text}`);
  }
  return Buffer.from(result.code);
}

/** @param {Buffer} bytes */
function fingerprint(bytes) {
  return createHash("sha256").update(bytes).digest("hex").slice(0, 10);
}

/** @param {string} [root] */
export function plan(root = ROOT) {
  const cssBytes = stylesheet(root);
  const jsBytes = bundle(root);
  const cssName = `kopje.${fingerprint(cssBytes)}.css`;
  const jsName = `kopje.${fingerprint(jsBytes)}.js`;
  const versions = [
    "// Written by scripts/build-assets.mjs from src/web/kopje.css and src/client/; never edited by hand.",
    "",
    `export const STYLESHEET = "/assets/${cssName}";`,
    `export const CLIENT_SCRIPT = "/assets/${jsName}";`,
    "",
  ].join("\n");
  return {
    versions,
    files: new Map([
      [cssName, cssBytes],
      [jsName, jsBytes],
    ]),
  };
}

/** @param {string} [root] */
export function check(root = ROOT) {
  const { versions, files } = plan(root);
  const problems = [];
  const versionsPath = join(root, VERSIONS);
  if (!existsSync(versionsPath) || readFileSync(versionsPath, "utf8") !== versions) {
    problems.push(`${VERSIONS} is out of date`);
  }
  for (const name of readdirSync(join(root, ASSETS))) {
    if (OWNED.test(name) && !files.has(name)) {
      problems.push(`${ASSETS}/${name} is stale`);
    }
  }
  for (const [name, bytes] of files) {
    const path = join(root, ASSETS, name);
    if (!existsSync(path) || !readFileSync(path).equals(bytes)) {
      problems.push(`${ASSETS}/${name} does not match build output`);
    }
  }
  return problems;
}

/** @param {string} [root] */
export function build(root = ROOT) {
  const { versions, files } = plan(root);
  for (const name of readdirSync(join(root, ASSETS))) {
    if (OWNED.test(name) && !files.has(name)) {
      rmSync(join(root, ASSETS, name));
    }
  }
  for (const [name, bytes] of files) {
    const path = join(root, ASSETS, name);
    if (!existsSync(path) || !readFileSync(path).equals(bytes)) {
      writeFileSync(path, bytes);
    }
  }
  writeFileSync(join(root, VERSIONS), versions);
  return [...files.keys()];
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    const problems = check();
    if (problems.length > 0) {
      console.error(`build-assets: ${problems.join("; ")}. Run node scripts/build-assets.mjs.`);
      process.exit(1);
    }
  } else {
    const written = build();
    console.log(`build-assets: ${written.map((name) => `/assets/${name}`).join(", ")}`);
  }
}

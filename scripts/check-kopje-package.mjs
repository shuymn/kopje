// Checks the kopje npm package the way an instance uses it:
//   1. verifies deterministic asset build, builds the package, and packs it with pnpm;
//   2. checks the packed manifest, license notices, source map, Latin1 source encoding, and absence of wasm/sources;
//   3. installs the tarball into a copy of deploy/, dry-runs `wrangler deploy`, and checks bundle gzip budget (<= 1024 KiB);
//   4. boots the template in workerd: CoreStore applies `0001_init`, fetch, static asset, scheduled, and queue handlers work;
//   5. installs the tarball with npm into an empty project: `kopje-admin --help` runs and public TypeScript declarations check.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { createTestHarness, experimental_readRawConfig as readRawConfig } from "wrangler";

import { withManifestVersion } from "./kopje-release-lib.mjs";

const LIMIT_KIB = 1024;
const TOLERANCE = 0.02;
const UNVERSIONED = "0.0.0";
const CHECK_VERSION = "0.0.1-check";

const repo = fileURLToPath(new URL("..", import.meta.url));
const pkg = join(repo, "packages", "kopje");
const template = join(repo, "deploy");
const bin = join(repo, "node_modules", ".bin");
const wrangler = join(bin, "wrangler");
const { values } = parseArgs({ options: { out: { type: "string" }, version: { type: "string" } } });

const manifestPath = join(pkg, "package.json");
const current = /** @type {{ version: string }} */ (JSON.parse(readFileSync(manifestPath, "utf8"))).version;
const version = values.version ?? (current === UNVERSIONED ? CHECK_VERSION : current);

const work = mkdtempSync(join(tmpdir(), "kopje-package-"));
/** @type {string[]} */
const failures = [];
const fail = (/** @type {string} */ message) => failures.push(message);

try {
  run("node", [join(pkg, "scripts", "build-assets.mjs"), "--check"], pkg);
  const out = resolve(values.out ?? join(work, "pack"));
  const { repoKiB, packed } = withManifestVersion(manifestPath, version, () => {
    const kib = gzipKiB(
      run("node", [join(pkg, "scripts", "build-package.mjs")], pkg, {
        env: { PATH: `${bin}${delimiter}${process.env.PATH}` },
      }),
    );
    mkdirSync(out, { recursive: true });
    const result = /** @type {{ filename: string, files: unknown[] }} */ (
      JSON.parse(
        run("pnpm", ["pack", "--json", "--config.ignore-scripts=true", "--pack-destination", out], pkg, {
          quiet: true,
        }),
      )
    );
    return { repoKiB: kib, packed: result };
  });
  const tarball = resolve(out, packed.filename);
  console.log(
    `packed ${basename(tarball)}: ${packed.files.length} files, ${(statSync(tarball).size / 1024).toFixed(1)} KiB`,
  );

  const unpacked = join(work, "unpacked");
  extract(tarball, unpacked);
  checkPackage(unpacked);

  const app = join(work, "template");
  cpSync(template, app, {
    recursive: true,
    filter: (path) => !/[\\/](node_modules|public|\.wrangler)$/.test(path),
  });
  extract(tarball, join(app, "node_modules", "kopje"));
  const templateDist = join(work, "template-dist");
  const templateKiB = gzipKiB(run(wrangler, ["deploy", "--dry-run", "--outdir", templateDist], app));
  console.log(`gzip: in-repo ${repoKiB} KiB, template ${templateKiB} KiB`);
  for (const [what, kib] of /** @type {[string, number][]} */ ([
    ["in-repo", repoKiB],
    ["template", templateKiB],
  ])) {
    if (kib > LIMIT_KIB) {
      fail(`the ${what} bundle is ${kib} KiB gzipped, over ${LIMIT_KIB} KiB`);
    }
  }
  if (Math.abs(templateKiB - repoKiB) > Math.max(1, repoKiB * TOLERANCE)) {
    fail(`the template's bundle (${templateKiB} KiB) differs from the in-repo build (${repoKiB} KiB)`);
  }
  checkSourceMap(join(templateDist, "index.js"), "the template bundle");
  checkNoWasm(templateDist, "index.js", "the template bundle");
  checkLatin1(join(templateDist, "index.js"), "the template bundle");

  const assets = hashes(join(app, "public"));
  const shipped = hashes(join(pkg, "public"));
  if (JSON.stringify(assets) !== JSON.stringify(shipped)) {
    fail(`the template's public/ is not the package's`);
  }
  compareConfigs();

  const ours = /** @type {{ version: string }} */ (
    JSON.parse(readFileSync(join(repo, "node_modules", "wrangler", "package.json"), "utf8"))
  ).version;
  const templateManifest =
    /** @type {{ dependencies?: Record<string, string>, devDependencies: Record<string, string> }} */ (
      JSON.parse(readFileSync(join(template, "package.json"), "utf8"))
    );
  const theirs = templateManifest.devDependencies.wrangler;
  if (ours !== theirs) {
    fail(`deploy/package.json pins wrangler ${theirs}, the repository ${ours}: update them together`);
  }
  checkTemplateLock(
    templateManifest,
    /** @type {{ packages?: Record<string, { version?: string, dependencies?: Record<string, string>, devDependencies?: Record<string, string> }> }} */ (
      JSON.parse(readFileSync(join(template, "package-lock.json"), "utf8"))
    ),
  );

  await smoke(app, shipped);
  checkInstall(tarball, join(work, "consumer"));
  checkAdminScript(app, join(work, "without-install"));
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(failures.map((failure) => `check-kopje-package: ${failure}`).join("\n"));
  process.exit(1);
}
console.log(`check-kopje-package: ok (kopje ${version})`);

/** @param {string} dir */
function checkPackage(dir) {
  const manifest =
    /** @type {Record<string, unknown> & { version: string, bin?: Record<string, string>, types: string, exports: Record<string, string | Record<string, string>>, scripts?: Record<string, string> }} */ (
      JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))
    );
  if (manifest.version !== version) {
    fail(`the packed version is ${manifest.version}, expected ${version}`);
  }
  if (version === UNVERSIONED) {
    fail(`a package is never packed as ${UNVERSIONED}`);
  }
  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
    "bundleDependencies",
    "bundledDependencies",
  ]) {
    if (manifest[field] !== undefined && Object.keys(/** @type {object} */ (manifest[field])).length > 0) {
      fail(`the packed manifest has ${field}; the bundle must carry everything it needs`);
    }
  }
  for (const [field, specs] of Object.entries(manifest)) {
    if (!/[dD]ependencies$/.test(field)) {
      continue;
    }
    for (const [name, spec] of Object.entries(/** @type {Record<string, string>} */ (specs))) {
      if (/^(catalog|workspace):/.test(spec)) {
        fail(`the packed manifest's ${field} keeps ${name}@${spec}`);
      }
    }
  }
  if (manifest.scripts?.install !== undefined || manifest.scripts?.postinstall !== undefined) {
    fail("the packed manifest has install scripts");
  }
  const targets = [
    ...Object.values(manifest.bin ?? {}),
    manifest.types,
    ...Object.values(manifest.exports).flatMap((target) =>
      typeof target === "string" ? [target] : Object.values(target),
    ),
  ].filter((target) => !target.includes("*"));
  for (const target of targets) {
    if (!existsSync(join(dir, target))) {
      fail(`the packed manifest names ${target}, which is not in the package`);
    }
  }
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).map((file) => file.split("\\").join("/"));
  const shippedSources = files.filter((file) => /^(src|test|test-node|stubs|scripts)\//.test(file));
  if (shippedSources.length > 0) {
    fail(`the package ships sources: ${shippedSources.join(",")}`);
  }
  for (const required of [
    "LICENSE",
    "NOTICE",
    "README.md",
    "CHANGELOG.md",
    "docs/observability.md",
    "dist/worker.js.map",
    "types/index.d.ts",
  ]) {
    if (!files.includes(required)) {
      fail(`the package lacks ${required}`);
    }
  }
  const license = files.includes("LICENSE") ? readFileSync(join(dir, "LICENSE"), "utf8") : "";
  if (!license.includes("TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION")) {
    fail("the package LICENSE is not the full Apache-2.0 text");
  }
  const notice = files.includes("NOTICE") ? readFileSync(join(dir, "NOTICE"), "utf8") : "";
  if (!notice.includes("Copyright (c) Kopje contributors") || !notice.includes("Copyright (c) 2023 Cloudflare, Inc.")) {
    fail("the package NOTICE lacks the Kopje contributors or the Wildebeest attribution");
  }
  const notices = join(dir, "dist", "THIRD_PARTY_NOTICES.md");
  if (!existsSync(notices) || !readFileSync(notices, "utf8").includes("\n## ")) {
    fail("the package lacks dist/THIRD_PARTY_NOTICES.md or it lists no package");
  } else if (readFileSync(notices, "utf8").includes("@jsquash/webp")) {
    fail("dist/THIRD_PARTY_NOTICES.md carries @jsquash/webp");
  }
  checkSourceMap(join(dir, "dist", "worker.js"), "the packed bundle");
  checkNoWasm(join(dir, "dist"), "worker.js", "the packed bundle");
  checkLatin1(join(dir, "dist", "worker.js"), "the packed bundle");
}

/**
 * @param {{ dependencies?: Record<string, string>, devDependencies?: Record<string, string> }} manifest
 * @param {{ packages?: Record<string, { version?: string, dependencies?: Record<string, string>, devDependencies?: Record<string, string> }> }} lock
 */
function checkTemplateLock(manifest, lock) {
  const root = lock.packages?.[""] ?? {};
  for (const field of /** @type {const} */ (["dependencies", "devDependencies"])) {
    const wanted = manifest[field] ?? {};
    const locked = root[field] ?? {};
    if (JSON.stringify(wanted) !== JSON.stringify(locked)) {
      fail(`deploy/package-lock.json ${field} differ from deploy/package.json's`);
    }
    for (const [name, pin] of Object.entries(wanted)) {
      const resolved = lock.packages?.[`node_modules/${name}`]?.version;
      if (resolved !== pin) {
        fail(`deploy/package-lock.json resolves ${name} ${resolved}, deploy/package.json pins ${pin}`);
      }
    }
  }
}

/**
 * @param {string} dir
 * @param {string} script
 * @param {string} what
 */
function checkNoWasm(dir, script, what) {
  const modules = readdirSync(dir).filter((file) => file.endsWith(".wasm"));
  const imported = [...readFileSync(join(dir, script), "utf8").matchAll(/["']([^"'\n]*\.wasm)["']/g)].map(
    ([, file]) => file,
  );
  if (modules.length > 0 || imported.length > 0) {
    fail(`${what} must carry no wasm module`);
  }
}

/**
 * @param {string} script
 * @param {string} what
 */
function checkLatin1(script, what) {
  const text = readFileSync(script, "utf8");
  for (let i = 0; i < text.length; i++) {
    const code = /** @type {number} */ (text.codePointAt(i));
    if (code > 0xff) {
      fail(`${what} holds non-Latin1 character U+${code.toString(16).toUpperCase().padStart(4, "0")}`);
      return;
    }
  }
}

/**
 * @param {string} script
 * @param {string} what
 */
function checkSourceMap(script, what) {
  const name = `${script.split(/[\\/]/).at(-1)}.map`;
  if (!readFileSync(script, "utf8").trimEnd().endsWith(`//# sourceMappingURL=${name}`)) {
    fail(`${what} does not link ${name}`);
    return;
  }
  const map = /** @type {{ sources?: string[], sourcesContent?: unknown[] }} */ (
    JSON.parse(readFileSync(`${script}.map`, "utf8"))
  );
  const entry = map.sources?.findIndex((source) => source.endsWith("src/worker.ts")) ?? -1;
  if (entry === -1 || typeof map.sourcesContent?.[entry] !== "string" || map.sourcesContent[entry] === "") {
    fail(`${what}'s source map lacks src/worker.ts with its content`);
  }
}

/**
 * @param {string} app
 * @param {Record<string, string>} assets
 */
async function smoke(app, assets) {
  const cwd = process.cwd();
  process.chdir(app);
  const server = createTestHarness({ root: app, workers: [{ configPath: "./wrangler.jsonc" }] });
  try {
    await server.listen();
    const worker = server.getWorker();
    const env = await worker.getEnv();

    const store = env.STORE.getByName("store");
    const health = JSON.parse(JSON.stringify(await store.health()));
    const applied = health.schema?.applied ?? [];
    if (health.schema?.status !== "current" || !applied.includes("0001_init")) {
      fail(`CoreStore did not apply 0001_init: ${JSON.stringify(health.schema)}`);
    }
    const reported = JSON.parse(JSON.stringify(await store.version()));
    if (reported.version !== version) {
      fail(`CoreStore reports version ${reported.version}, expected ${version}`);
    }

    const instance = await server.fetch("/api/v1/instance");
    const body = await instance.text();
    if (instance.status !== 200 || typeof JSON.parse(body).title !== "string") {
      fail(`GET /api/v1/instance answered ${instance.status}: ${body.slice(0, 200)}`);
    }

    const [asset, digest] = Object.entries(assets).find(([path]) => path.endsWith(".css")) ?? [];
    const served = await server.fetch(`/${asset}`);
    const bytes = Buffer.from(await served.arrayBuffer());
    if (served.status !== 200 || sha256(bytes) !== digest) {
      fail(`GET /${asset} answered ${served.status} with unexpected bytes`);
    }

    const scheduled = await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: new Date() });
    if (scheduled.outcome !== "ok") {
      fail(`the scheduled handler ended ${scheduled.outcome}`);
    }

    await env.QUEUE.send({ kind: "kopje-package-smoke" });
    const deadline = Date.now() + 15_000;
    const consumed = () => server.getLogs().some((log) => JSON.stringify(log).includes("kopje.queue.unknown"));
    while (!consumed() && Date.now() < deadline) {
      await sleep(200);
    }
    if (!consumed()) {
      fail("the queue handler did not consume a message within 15 s");
    }
    console.log(`smoke: CoreStore migrated (${applied}), version ${reported.version}, fetch, asset, scheduled, queue`);
  } finally {
    await server.close();
    process.chdir(cwd);
  }
}

/**
 * @param {string} app
 * @param {string} bare
 */
function checkAdminScript(app, bare) {
  const help = run("npm", ["run", "--silent", "admin", "--", "--help"], app, { quiet: true });
  if (!help.includes("Usage: kopje-admin")) {
    fail("`npm run admin -- --help` in the template did not print the CLI usage");
  }
  mkdirSync(bare, { recursive: true });
  cpSync(join(template, "package.json"), join(bare, "package.json"));
  const impostor = join(bare, "impostor-bin");
  mkdirSync(impostor);
  writeFileSync(join(impostor, "kopje-admin"), "#!/bin/sh\necho IMPOSTOR\n", { mode: 0o755 });
  let output = "";
  try {
    output = execFileSync("npm", ["run", "--silent", "admin", "--", "--help"], {
      cwd: bare,
      env: { ...process.env, PATH: `${impostor}${delimiter}${process.env.PATH}` },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return;
  }
  fail(`\`npm run admin\` without the install did not fail; it printed: ${output.slice(0, 200)}`);
}

/**
 * @param {string} tarball
 * @param {string} dir
 */
function checkInstall(tarball, dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
  run("npm", ["install", "--no-audit", "--no-fund", "--offline", "--loglevel", "warn", tarball], dir, { quiet: true });
  const help = run(join(dir, "node_modules", ".bin", "kopje-admin"), ["--help"], dir, { quiet: true });
  if (!help.includes("Usage: kopje-admin")) {
    fail("installed kopje-admin did not print CLI usage");
  }
  writeFileSync(
    join(dir, "index.ts"),
    [
      "import worker, { CoreStore, UserStream, type KopjeWorker } from 'kopje'",
      "export { CoreStore, default, UserStream } from 'kopje'",
      "const handlers: KopjeWorker = worker",
      "export const store: CoreStore = new CoreStore({}, {})",
      "export const stream: UserStream = new UserStream({}, {})",
      "export const fetchHandler: (request: Request, env: unknown, ctx: unknown) => unknown = handlers.fetch",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "es2024",
        lib: ["es2024", "dom"],
        module: "es2022",
        moduleResolution: "bundler",
        types: [],
        strict: true,
        noEmit: true,
      },
      files: ["index.ts"],
    }),
  );
  run(join(pkg, "node_modules", ".bin", "tsc"), ["-p", dir], dir);
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

/**
 * @param {string} tarball
 * @param {string} dir
 */
function extract(tarball, dir) {
  mkdirSync(dir, { recursive: true });
  run("tar", ["-xzf", tarball, "-C", dir, "--strip-components", "1"], dir);
}

/**
 * @param {string} dir
 * @returns {Record<string, string>}
 */
function hashes(dir) {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  return Object.fromEntries(
    files
      .map(
        (file) =>
          /** @type {[string, string]} */ ([relative(dir, file).split("\\").join("/"), sha256(readFileSync(file))]),
      )
      .toSorted(([a], [b]) => a.localeCompare(b)),
  );
}

/** @param {Buffer} bytes */
function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {string} cwd
 * @param {{ env?: Record<string, string>, quiet?: boolean }} [options]
 */
function run(command, args, cwd, { env = {}, quiet = false } = {}) {
  const output = execFileSync(command, args, {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (!quiet) {
    process.stderr.write(output);
  }
  return output;
}

/** @param {string} output */
function gzipKiB(output) {
  const match = /gzip: ([0-9.]+) KiB/.exec(output);
  if (match === null) {
    throw new Error("no gzip size in the wrangler output");
  }
  return Number(match[1]);
}

function compareConfigs() {
  /** @param {string} dir */
  const read = (dir) => readRawConfig({ config: join(dir, "wrangler.jsonc") }).rawConfig;
  const source = read(pkg);
  const target = read(template);
  const queues = new Set(
    [...(target.queues?.producers ?? []), ...(target.queues?.consumers ?? [])].map((q) => q.queue),
  );
  if (queues.size !== 1) {
    fail(`deploy/wrangler.jsonc must produce to and consume one queue, not ${[...queues].join(",")}`);
  }
  if (!target.queues?.consumers?.every((consumer) => typeof consumer.dead_letter_queue === "string")) {
    fail("deploy/wrangler.jsonc must give its Queue consumer a dead_letter_queue");
  }
  if (target.keep_names !== false) {
    fail("deploy/wrangler.jsonc must set keep_names to false");
  }
  /** @param {ReturnType<typeof read>} config */
  const shape = (config) => ({
    compatibility_date: config.compatibility_date,
    compatibility_flags: config.compatibility_flags,
    minify: config.minify,
    upload_source_maps: config.upload_source_maps,
    observability: config.observability,
    keep_vars: config.keep_vars,
    limits: config.limits,
    version_metadata: config.version_metadata,
    durable_objects: config.durable_objects,
    migrations: config.migrations,
    queues: {
      producers: config.queues?.producers?.map(({ queue: _, ...rest }) => rest),
      consumers: config.queues?.consumers?.map(({ queue: _, dead_letter_queue: dlq, ...rest }) => ({
        ...rest,
        deadLetterQueue: dlq !== undefined,
      })),
    },
    ratelimits: config.ratelimits?.map(({ namespace_id: _, ...rest }) => rest),
    r2_buckets: config.r2_buckets?.map(({ bucket_name: _, ...rest }) => rest),
    images: config.images,
    assets: config.assets,
    triggers: config.triggers,
    rules: config.rules,
  });
  const expected = shape(source);
  const actual = shape(target);
  for (const key of /** @type {(keyof typeof expected)[]} */ (Object.keys(expected))) {
    if (JSON.stringify(expected[key]) !== JSON.stringify(actual[key])) {
      fail(`deploy/wrangler.jsonc ${key} differs from packages/kopje/wrangler.jsonc`);
    }
  }
}

// Builds what the npm package ships in dist/: the Worker bundled by wrangler (worker.js, worker.js.map, and *.sql
// migrations) and THIRD_PARTY_NOTICES.md for all bundled packages.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const dist = join(root, "dist");
const metafile = join(root, "node_modules", ".cache", "kopje-metafile.json");

rmSync(dist, { recursive: true, force: true });
mkdirSync(dirname(metafile), { recursive: true });
execFileSync("wrangler", ["deploy", "--dry-run", "--outdir", dist, "--metafile", metafile], {
  cwd: root,
  stdio: "inherit",
  shell: process.platform === "win32",
});
rmSync(join(dist, "README.md"), { force: true });

const meta = /** @type {{ inputs: Record<string, unknown> }} */ (JSON.parse(readFileSync(metafile, "utf8")));
const packages = new Map();
for (const input of Object.keys(meta.inputs)) {
  const at = input.lastIndexOf("node_modules/");
  if (at === -1) {
    continue;
  }
  const parts = input.slice(at + "node_modules/".length).split("/");
  const name = parts[0]?.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
  const dir = resolve(root, input.slice(0, at), "node_modules", name ?? "");
  if (name === undefined || packages.has(dir) || !existsSync(join(dir, "package.json"))) {
    continue;
  }
  packages.set(dir, name);
}

const LICENSE_FILE = /^(licen[cs]e|copying|notice)(\.(md|txt|markdown))?$/i;
const REVIEWED_WITHOUT_LICENSE_TEXT = new Map([
  [
    "blurhash",
    [
      "The npm package declares MIT and ships no license file (https://github.com/woltapp/blurhash):",
      "",
      "MIT License",
      "Copyright (c) 2018 Wolt Enterprises",
    ].join("\n"),
  ],
]);

const entries = [];
const missing = [];
for (const [dir, name] of packages) {
  const manifest = /** @type {{ name?: string, version: string, license?: string }} */ (
    JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))
  );
  const files = readdirSync(dir)
    .filter((file) => LICENSE_FILE.test(file))
    .toSorted();
  const texts = files.map((file) => readFileSync(join(dir, file), "utf8").trim()).filter((text) => text !== "");
  const id = `${manifest.name ?? name}@${manifest.version}`;
  const reviewed = REVIEWED_WITHOUT_LICENSE_TEXT.get(manifest.name ?? name);
  if (texts.length === 0 && reviewed === undefined) {
    missing.push(`${id} (license: ${manifest.license ?? "none"})`);
  }
  entries.push({ id, license: manifest.license ?? "see below", texts: reviewed === undefined ? texts : [reviewed] });
}
if (missing.length > 0) {
  throw new Error(`bundled packages without license text: ${missing.join(", ")}`);
}

const unique = [...new Map(entries.map((entry) => [entry.id, entry])).values()].toSorted((a, b) =>
  a.id.localeCompare(b.id),
);
const sections = unique.map(({ id, license, texts }) =>
  [
    `## ${id}`,
    "",
    `License: ${license}`,
    ...texts.map((text) => ["", "```", text.replaceAll("```", "'''"), "```"].join("\n")),
  ].join("\n"),
);
writeFileSync(
  join(dist, "THIRD_PARTY_NOTICES.md"),
  [
    "# Third-party notices",
    "",
    "dist/worker.js bundles the following packages:",
    "",
    ...sections.map((s) => `${s}\n`),
  ].join("\n"),
);
console.log(`build-package: dist/ written, ${unique.length} bundled packages in THIRD_PARTY_NOTICES.md`);

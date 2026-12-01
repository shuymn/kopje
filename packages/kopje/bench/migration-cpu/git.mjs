// What the release screen reads from git (#1761, `run.mjs`): a commit's migration catalog (names in order, each with the
// SHA-256 of its file, as StoreKernel checksums it), the release tags on main's history, and the previous tag of a ref.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

import { INPUTS } from "./inputs.mjs";

const MIGRATION = /^packages\/kopje\/migrations\/(\d{4}_[a-z0-9_]+)\.sql$/;

/**
 * @param {string} repo
 * @param {string[]} args
 * @param {string | Buffer} [input]
 */
export function git(repo, args, input) {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    ...(input === undefined ? {} : { input }),
  }).trim();
}

/** @type {Map<string, string>} */
const checksums = new Map();

/**
 * The SHA-256 of each blob, read in one `git cat-file --batch`.
 * @param {string} repo
 * @param {string[]} ids
 */
function blobChecksums(repo, ids) {
  const missing = [...new Set(ids.filter((id) => !checksums.has(id)))];
  if (missing.length > 0) {
    const out = execFileSync("git", ["-C", repo, "cat-file", "--batch"], {
      input: `${missing.join("\n")}\n`,
      maxBuffer: 256 * 1024 * 1024,
    });
    let at = 0;
    for (const id of missing) {
      const end = out.indexOf(10, at);
      const header = out.subarray(at, end).toString("utf8").split(" ");
      if (header[0] !== id || header[1] !== "blob") {
        throw new Error(`git cat-file: ${header.join(" ")}`);
      }
      const size = Number(header[2]);
      checksums.set(
        id,
        createHash("sha256")
          .update(out.subarray(end + 1, end + 1 + size))
          .digest("hex"),
      );
      at = end + 1 + size + 1;
    }
  }
  return ids.map((id) => /** @type {string} */ (checksums.get(id)));
}

/**
 * The migration catalog of `commit`: its files in name order, each name with its checksum.
 * @param {string} repo
 * @param {string} commit
 * @returns {{ name: string, checksum: string }[]}
 */
export function catalogAt(repo, commit) {
  const listing = git(repo, [
    "ls-tree",
    "-r",
    "--full-tree",
    "--format=%(objectname) %(path)",
    commit,
    "--",
    "packages/kopje/migrations/",
  ]);
  const files = listing
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const space = line.indexOf(" ");
      return { id: line.slice(0, space), name: MIGRATION.exec(line.slice(space + 1))?.[1] };
    })
    .filter((f) => f.name !== undefined)
    .toSorted((a, b) => (/** @type {string} */ (a.name) < /** @type {string} */ (b.name) ? -1 : 1));
  const sums = blobChecksums(
    repo,
    files.map((f) => f.id),
  );
  return files.map((f, i) => ({ name: /** @type {string} */ (f.name), checksum: /** @type {string} */ (sums[i]) }));
}

/**
 * The migration files a commit holds, by name, with their text.
 * @param {string} repo
 * @param {string} commit
 * @param {string[]} names
 */
export function migrationTexts(repo, commit, names) {
  return names.map((name) => git(repo, ["show", `${commit}:packages/kopje/migrations/${name}.sql`]));
}

/**
 * @param {{ name: string, checksum: string }[]} a
 * @param {{ name: string, checksum: string }[]} b
 */
export function sameCatalog(a, b) {
  return a.length === b.length && a.every((m, i) => m.name === b[i]?.name && m.checksum === b[i]?.checksum);
}

/**
 * Whether `a` is a prefix of `b` (equal included), by names and checksums.
 * @param {{ name: string, checksum: string }[]} a
 * @param {{ name: string, checksum: string }[]} b
 */
export function isPrefix(a, b) {
  return a.length <= b.length && a.every((m, i) => m.name === b[i]?.name && m.checksum === b[i]?.checksum);
}

/**
 * The release tags on `mainRef`'s history, newest first, each with its catalog.
 * @param {string} repo
 * @param {string} mainRef
 */
export function releaseTags(repo, mainRef) {
  return git(repo, ["tag", "--list", "kopje-v*", "--merged", mainRef, "--sort=-v:refname"])
    .split("\n")
    .filter((tag) => tag !== "")
    .map((tag) => ({ tag, catalog: catalogAt(repo, tag) }));
}

/**
 * The migration-bearing tag a catalog stands at: of the release tags (newest first) whose catalog equals it, the
 * oldest, the one that added its last file.
 * @param {{ tag: string, catalog: { name: string, checksum: string }[] }[]} tags newest first
 * @param {{ name: string, checksum: string }[]} catalog
 */
export function bearingTag(tags, catalog) {
  return tags.findLast((t) => sameCatalog(t.catalog, catalog))?.tag ?? null;
}

/**
 * The previous tag of a ref: of the release tags whose catalog is a strict prefix of the ref's, the newest catalog,
 * named by the migration-bearing tag; null when none is.
 * @param {{ tag: string, catalog: { name: string, checksum: string }[] }[]} tags newest first
 * @param {{ name: string, checksum: string }[]} refCatalog
 */
export function previousTag(tags, refCatalog) {
  const newest = tags.find((t) => t.catalog.length < refCatalog.length && isPrefix(t.catalog, refCatalog));
  if (newest === undefined) {
    return null;
  }
  return { tag: /** @type {string} */ (bearingTag(tags, newest.catalog)), catalog: newest.catalog };
}

/**
 * The input paths (inputs.mjs) that differ between two commits.
 * @param {string} repo
 * @param {string} a
 * @param {string} b
 */
export function differingInputs(repo, a, b) {
  return git(repo, ["diff", "--name-only", a, b, "--", ...INPUTS])
    .split("\n")
    .filter((path) => path !== "");
}

/**
 * The input paths changed in the working tree or the index, untracked files included.
 * @param {string} repo
 */
export function dirtyInputs(repo) {
  // Untrimmed: each entry is two status letters, a space and the path, the first letter often a space.
  const status = execFileSync(
    "git",
    ["-C", repo, "status", "--porcelain", "-z", "--untracked-files=all", "--", ...INPUTS.map((p) => `:(top)${p}`)],
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  /** @type {string[]} */
  const paths = [];
  const entries = status.split("\0");
  for (let i = 0; i < entries.length; i += 1) {
    const entry = /** @type {string} */ (entries[i]);
    if (entry.length <= 3) {
      continue;
    }
    paths.push(entry.slice(3));
    // A rename or a copy is followed by its source path, with no status letters.
    if (/^[RC]|^.[RC]/.test(entry)) {
      i += 1;
      paths.push(entries[i] ?? "");
    }
  }
  return paths.filter((path) => path !== "");
}

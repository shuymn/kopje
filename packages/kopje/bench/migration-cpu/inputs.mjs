// The inputs of a measure of the Store's upgrade steps (#1761): the files that decide what an upgrade runs and on what
// (the Store's code and its imports, the migrations, the package and lock files, both wrangler configs, the bench's
// seed and this directory). The input digest is the SHA-256 of `git ls-tree -r -z` of a commit over INPUTS, each entry
// a blob id and a path, so two commits with the same inputs have the same digest whatever else differs. The migration
// bench workflow prints it (scripts/kopje-bench-range.sh), so a release decision names the inputs it was measured on.
//
//   node packages/kopje/bench/migration-cpu/inputs.mjs [<commit>]    the digest of <commit> (HEAD) of the repository
//                                                                    the command runs in

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const INPUTS = [
  "packages/kopje/src",
  "packages/kopje/migrations",
  "packages/kopje/package.json",
  "packages/kopje/wrangler.jsonc",
  "deploy/wrangler.jsonc",
  "pnpm-lock.yaml",
  "packages/kopje/test/bench/seed.ts",
  "packages/kopje/bench/migration-cpu",
];

/**
 * The input digest of `commit` in the repository at `repo`.
 * @param {string} repo
 * @param {string} commit
 * @returns {string}
 */
export function inputDigest(repo, commit) {
  const listing = execFileSync(
    "git",
    ["-C", repo, "ls-tree", "-r", "-z", "--full-tree", "--format=%(objectname) %(path)", commit, "--", ...INPUTS],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  return createHash("sha256").update(listing).digest("hex");
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(inputDigest(process.cwd(), process.argv[2] ?? "HEAD"));
}

// The release screen's local state (#1761, `run.mjs`), in `$XDG_STATE_HOME/kopje/bench-migration-cpu` (`~/.local/state`
// without XDG_STATE_HOME), and in `qual/<name>/` under it for each qualification Worker:
//   lock           the command running now ({pid, children}), created exclusively; taken before any recovery. `children`
//                  are its wrangler processes while they run: one can outlive a killed command and still deploy.
//   journal.json   the operation in progress (op, phase, bookmark, runs, …), rewritten with fsync before each phase
//   baseline.json  the verified baseline: the Store's name, seed identity and ledger, kept apart from the journal
//   results/<input digest>.json   each measure's record
//   spend.json     the month's estimated rows written by the harness; approvals.log the owner's approvals
//   token          the bench's bearer token (mode 0600)
//   workers.json   where the deployed Workers answer
// Only one machine runs the harness (RELEASING.md): nothing here is shared, and the lock fences only this machine.

import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// The month's routine ceiling on the harness's estimated rows written (A6), and the estimate when a range's tables
// cannot be read.
export const MONTH_LIMIT_ROWS = 5_000_000;
export const UNKNOWN_ESTIMATE_ROWS = 2_000_000;

/** @param {NodeJS.ProcessEnv} env */
export function stateRoot(env) {
  return join(env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state"), "kopje", "bench-migration-cpu");
}

/** @param {string} dir */
function syncDirectory(dir) {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Not every platform syncs a directory; the file itself was synced.
  }
}

/**
 * Writes `value` as JSON durably: a new file, synced, renamed over the old one, the directory synced, read back.
 * @param {string} file
 * @param {unknown} value
 */
export function writeDurable(file, value) {
  const dir = join(file, "..");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
  const fd = openSync(`${file}.tmp`, "w", 0o600);
  try {
    let written = 0;
    while (written < bytes.length) {
      const took = writeSync(fd, bytes, written, bytes.length - written);
      if (took <= 0) {
        throw new Error(`${file}.tmp: a write took no bytes`);
      }
      written += took;
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(`${file}.tmp`, file);
  syncDirectory(dir);
  if (readFileSync(file, "utf8") !== bytes.toString("utf8")) {
    throw new Error(`${file}: what was read back is not what was written`);
  }
}

/**
 * @param {string} file
 * @returns {unknown}
 */
export function readJson(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (/** @type {{ code?: string }} */ (error).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  return JSON.parse(text);
}

/** @param {string} file */
export function removeDurable(file) {
  rmSync(file, { force: true });
  syncDirectory(join(file, ".."));
}

/** @param {number | null | undefined} pid */
export function alive(pid) {
  if (pid === null || pid === undefined) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {{ code?: string }} */ (error).code === "EPERM";
  }
}

/**
 * Creates `file` holding `{pid}`, only if it does not exist.
 * @param {string} file
 * @param {number} pid
 * @returns {boolean} whether it was created
 */
function createExclusive(file, pid) {
  try {
    const fd = openSync(file, "wx", 0o600);
    try {
      writeSync(fd, JSON.stringify({ pid }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return true;
  } catch (error) {
    if (/** @type {{ code?: string }} */ (error).code !== "EEXIST") {
      throw error;
    }
    return false;
  }
}

/**
 * The lock's holder, null when there is no lock; a lock being written, or unreadable, is taken as held.
 * @param {string} file
 * @returns {{ pid?: number, children?: number[] } | null}
 */
function holderOf(file) {
  try {
    return /** @type {{ pid?: number, children?: number[] } | null} */ (readJson(file));
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`${file}: another command holds the lock`, { cause: error });
    }
    throw error;
  }
}

// How long a takeover may take before its file is taken as left by a process that died during it.
export const TAKEOVER_STALE_MS = 60_000;

/**
 * Removes a takeover file a process left when it died during the takeover: its holder is dead, or, when no holder can be
 * read (the file is empty when it died before writing it), the file is older than TAKEOVER_STALE_MS. A live holder's is
 * never removed, however old: a takeover paused that long still finishes, and two would then hold the lock. Answers
 * whether it was removed.
 * @param {string} takeover
 * @param {(pid: number) => boolean} isAlive
 */
function clearStaleTakeover(takeover, isAlive) {
  let holder = null;
  let age = 0;
  try {
    age = Date.now() - statSync(takeover).mtimeMs;
    holder = /** @type {{ pid?: number } | null} */ (readJson(takeover));
  } catch {
    // Gone, or empty: judged by its age.
  }
  if (holder?.pid !== undefined ? isAlive(holder.pid) : age <= TAKEOVER_STALE_MS) {
    return false;
  }
  rmSync(takeover, { force: true });
  return true;
}

/**
 * Takes the state directory's lock for `pid`: refused while another live process holds it. A dead holder's lock is
 * taken over by one process at a time (`lock.takeover`, created exclusively), which reads the holder again under it and
 * replaces the lock with a rename, so two processes that both saw the dead holder cannot both take it.
 * @param {string} dir
 * @param {number} pid
 * @param {(pid: number) => boolean} isAlive
 */
export function takeLock(dir, pid, isAlive) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "lock");
  // The holder runs while its process or any wrangler it started does: a wrangler deploy that outlived a killed command
  // would reset the Store under the next one.
  const refuseLive = (/** @type {{ pid?: number, children?: number[] } | null} */ holder) => {
    const owner = holder?.pid !== undefined && holder.pid !== pid ? [holder.pid] : [];
    const running = [...owner, ...(holder?.children ?? [])].find((p) => isAlive(p));
    if (running !== undefined) {
      throw new Error(`another command runs (pid ${running}, ${file})`);
    }
  };
  if (createExclusive(file, pid)) {
    return;
  }
  refuseLive(holderOf(file));
  const takeover = join(dir, "lock.takeover");
  if (!createExclusive(takeover, pid) && !(clearStaleTakeover(takeover, isAlive) && createExclusive(takeover, pid))) {
    throw new Error(`${takeover}: another command is taking the lock over`);
  }
  try {
    const holder = holderOf(file);
    if (holder === null) {
      if (!createExclusive(file, pid)) {
        throw new Error(`${file}: the lock was taken meanwhile`);
      }
      return;
    }
    refuseLive(holder);
    writeDurable(file, { pid });
  } finally {
    rmSync(takeover, { force: true });
  }
}

/**
 * Records in the lock that `child`, a process the holder `pid` started, runs (`running`) or has ended; nothing when the
 * lock is not `pid`'s.
 * @param {string} dir
 * @param {number} pid
 * @param {number} child
 * @param {boolean} running
 */
export function noteChild(dir, pid, child, running) {
  const file = join(dir, "lock");
  const holder = /** @type {{ pid?: number, children?: number[] } | null} */ (readJson(file));
  if (holder?.pid !== pid) {
    return;
  }
  const others = (holder.children ?? []).filter((p) => p !== child);
  writeDurable(file, { pid, children: running ? [...others, child] : others });
}

/**
 * Releases `pid`'s lock, unless a wrangler it started still runs: the lock then stays, held by that process (takeLock).
 * @param {string} dir
 * @param {number} pid
 * @param {(pid: number) => boolean} isAlive
 */
export function releaseLock(dir, pid, isAlive) {
  const file = join(dir, "lock");
  try {
    const holder = /** @type {{ pid?: number, children?: number[] } | null} */ (readJson(file));
    if (holder?.pid === pid && !(holder.children ?? []).some((child) => isAlive(child))) {
      rmSync(file, { force: true });
    }
  } catch {
    // No lock, or another's.
  }
}

/** @param {string} dir */
export const journalFile = (dir) => join(dir, "journal.json");
/** @param {string} dir */
export const baselineFile = (dir) => join(dir, "baseline.json");
/** @param {string} dir @param {string} digest */
export const resultFile = (dir, digest) => join(dir, "results", `${digest}.json`);

/**
 * The bench's token, made on first use.
 * @param {string} dir
 */
export function benchToken(dir) {
  const file = join(dir, "token");
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    const token = randomBytes(32).toString("hex");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = openSync(file, "wx", 0o600);
    try {
      writeSync(fd, token);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return token;
  }
}

/**
 * The digest of a ledger (names and checksums), as baselines and records name it.
 * @param {{ name: string, checksum: string }[]} ledger
 */
export function ledgerDigest(ledger) {
  return createHash("sha256")
    .update(ledger.map(({ name, checksum }) => `${name} ${checksum}\n`).join(""))
    .digest("hex");
}

/** @param {number} now */
const monthOf = (now) => new Date(now).toISOString().slice(0, 7);

/**
 * The spending rule (A6): refuses an operation whose estimate, added to the month's recorded estimates, passes
 * MONTH_LIMIT_ROWS, unless the owner approved at least that estimate for it (`--approved-writes`), which is logged; then
 * records the estimate. An exempt operation (the qualification, the first seed) is recorded only.
 * @param {string} dir
 * @param {{ op: string, estimate: number, approved: number | null, exempt: boolean, now: number }} input
 * @returns {{ month: string, before: number, projected: number }}
 */
export function chargeSpend(dir, { op, estimate, approved, exempt, now }) {
  if (approved !== null && !(Number.isSafeInteger(approved) && approved >= 0)) {
    throw new Error(`${op}: the approved writes are not a whole number of rows (${String(approved)})`);
  }
  const file = join(dir, "spend.json");
  const spend = /** @type {Record<string, { rows: number, entries: unknown[] }>} */ (readJson(file) ?? {});
  const month = monthOf(now);
  const current = spend[month] ?? { rows: 0, entries: [] };
  const projected = current.rows + estimate;
  if (!exempt && projected > MONTH_LIMIT_ROWS) {
    if (approved === null || approved < estimate) {
      throw new Error(
        `${op}: the month's harness writes would reach ${projected} rows (${current.rows} recorded + ${estimate} ` +
          `estimated), past ${MONTH_LIMIT_ROWS}: ask the owner, then run again with --approved-writes ${estimate}`,
      );
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(
      join(dir, "approvals.log"),
      `${JSON.stringify({ at: new Date(now).toISOString(), op, approved, estimate, projected })}\n`,
    );
  }
  current.rows = projected;
  current.entries.push({ at: new Date(now).toISOString(), op, rows: estimate, exempt });
  spend[month] = current;
  writeDurable(file, spend);
  return { month, before: projected - estimate, projected };
}

/**
 * A monotonic clock in milliseconds, for deadlines: unlike the wall clock, it never steps back.
 * @returns {number}
 */
export const monotonicNow = () => performance.now();

// The release screen's local state (#1761, `run.mjs`), in `$XDG_STATE_HOME/kopje/bench-migration-cpu` (`~/.local/state`
// without XDG_STATE_HOME), and in `qual/<name>/` under it for each qualification Worker:
//   lock           the command running now ({pid, children}), published whole and exclusively; taken before any recovery,
//                  never taken over (a holder that exited leaves it for `unlock`). `children` are its wrangler processes
//                  while they run: one can outlive a killed command and still deploy.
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
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// The month's routine ceiling on the harness's estimated rows written (A6; its reason is in RELEASING.md), and the
// estimate when a range's tables cannot be read.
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
 * @typedef {{ pid: number, children?: number[] }} Holder the lock's holder and the wrangler processes it started that
 *   still run
 */

/**
 * Publishes `value` as `file` only if it does not exist, whole or not at all: it is written and synced to a temp file of
 * its own, then linked to `file` (EEXIST: it exists). So the lock is never seen empty or partial.
 * @param {string} file
 * @param {Holder} value
 * @returns {boolean} whether it was published
 */
function publishExclusive(file, value) {
  const tmp = `${file}.${value.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify(value));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, file);
  } catch (error) {
    if (/** @type {{ code?: string }} */ (error).code !== "EEXIST") {
      throw error;
    }
    return false;
  } finally {
    rmSync(tmp, { force: true });
  }
  syncDirectory(join(file, ".."));
  return true;
}

/**
 * The lock as it stands: none, a holder, or unreadable (empty or not a holder: damaged, or left by an older writer).
 * @param {string} file
 * @returns {{ kind: "none" } | { kind: "unreadable" } | { kind: "held", holder: Holder }}
 */
function lockOf(file) {
  try {
    const holder = /** @type {Partial<Holder> | null} */ (readJson(file));
    if (holder === null) {
      return { kind: "none" };
    }
    return typeof holder.pid === "number"
      ? { kind: "held", holder: /** @type {Holder} */ (holder) }
      : { kind: "unreadable" };
  } catch (error) {
    if (error instanceof SyntaxError) {
      return { kind: "unreadable" };
    }
    throw error;
  }
}

/**
 * The first live process of the holder's: its own or a wrangler it started.
 * @param {Holder} holder
 * @param {(pid: number) => boolean} isAlive
 */
const runningOf = (holder, isAlive) => [holder.pid, ...(holder.children ?? [])].find((p) => isAlive(p));

/**
 * Takes the state directory's lock for `pid`. A lock that exists is never taken over: while its holder or a wrangler
 * it started runs, the command is refused as another's; once all have exited (or the lock is unreadable), the owner
 * runs `unlock`, and the next command's recovery resolves the journal.
 * @param {string} dir
 * @param {number} pid
 * @param {(pid: number) => boolean} isAlive
 */
export function takeLock(dir, pid, isAlive) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "lock");
  if (publishExclusive(file, { pid })) {
    return;
  }
  const lock = lockOf(file);
  if (lock.kind === "held") {
    const running = runningOf(lock.holder, isAlive);
    if (running !== undefined) {
      throw new Error(`another command holds the lock (pid ${running}, ${file})`);
    }
  }
  const why =
    lock.kind === "held"
      ? `its holder (pid ${lock.holder.pid}) has exited`
      : lock.kind === "none"
        ? "the lock was released meanwhile"
        : "the lock is empty or unreadable";
  throw new Error(`${file}: ${why}; run \`bench:migration-cpu unlock\` alone, then the command again`);
}

/**
 * Removes the lock when every process it records has exited, or when it is empty or unreadable; refused while one
 * runs. Touches nothing else: the next command's recovery resolves a pending journal. Run alone: an unlock beside a
 * command that takes the lock meanwhile could remove that command's lock. Answers what it did.
 * @param {string} dir
 * @param {(pid: number) => boolean} isAlive
 * @returns {string}
 */
export function unlock(dir, isAlive) {
  const file = join(dir, "lock");
  const lock = lockOf(file);
  if (lock.kind === "none") {
    return `no lock (${file})`;
  }
  if (lock.kind === "held") {
    const running = runningOf(lock.holder, isAlive);
    if (running !== undefined) {
      throw new Error(`unlock: pid ${running} of the lock still runs; nothing was removed (${file})`);
    }
  }
  removeDurable(file);
  if (lock.kind === "unreadable") {
    return `removed an empty or unreadable lock (${file})`;
  }
  const children = lock.holder.children ?? [];
  return (
    `removed the lock of pid ${lock.holder.pid}` +
    (children.length > 0 ? ` and its wrangler ${children.join(", ")}` : "") +
    `, all exited (${file})`
  );
}

/**
 * Records in the lock that `child`, a process the holder `pid` started, runs (`running`) or has ended. A running child
 * that cannot be recorded (no lock, or another's) throws, and its caller stops it; an ended one is dropped only from
 * `pid`'s own lock.
 * @param {string} dir
 * @param {number} pid
 * @param {number} child
 * @param {boolean} running
 */
export function noteChild(dir, pid, child, running) {
  const file = join(dir, "lock");
  const lock = lockOf(file);
  if (lock.kind !== "held" || lock.holder.pid !== pid) {
    if (running) {
      throw new Error(`${file}: not pid ${pid}'s lock; wrangler ${child} cannot be recorded`);
    }
    return;
  }
  const others = (lock.holder.children ?? []).filter((p) => p !== child);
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
    const lock = lockOf(file);
    if (
      lock.kind === "held" &&
      lock.holder.pid === pid &&
      !(lock.holder.children ?? []).some((child) => isAlive(child))
    ) {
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
    let fd;
    try {
      fd = openSync(file, "wx", 0o600);
    } catch (error) {
      // Another command's first run made it meanwhile.
      if (/** @type {{ code?: string }} */ (error).code === "EEXIST") {
        return readFileSync(file, "utf8").trim();
      }
      throw error;
    }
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

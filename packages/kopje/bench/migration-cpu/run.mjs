// The release screen's driver (#1761): runs a release's upgrade steps through the real StoreKernel's alarm chain on
// Cloudflare, on the kept bench Store, and judges every step's Tail cpuTime against S = cpu_ms / 2 / 40
// (`evaluate.mjs`). Only the orchestrator's machine runs it (RELEASING.md); its state is local (`state.mjs`), and every
// operation that reaches Cloudflare goes through a cloud object (`cloud.mjs`).
//
//   pnpm --filter kopje bench:migration-cpu <command> [options]
//     seed --tag <tag> --scale <s>        prepare the empty kept Store to the tag's catalog and seed it (once; the kept
//                                         Store at 0.1 only)
//     reseed --tag <tag> --scale <s>      the same in a new Store, which becomes the kept one once verified
//     measure --ref <ref> [--accept-empty <table>]... [--dispatch-run <id>] [--synthetic q8 | <file.sql>]
//                                         both paths of the ref's range, restored to the bookmark whatever happens;
//                                         exits non-zero unless both passed
//     verify --ref <sha> --digest <d>     (git and the state directory only, under the lock) a passing release record
//                                         for these inputs, measured on the kept Store at 0.1
//     promote --tag <tag>                 replay a measured, pushed tag's range on the kept Store, keeping it
//     status                              the pending operation, the baseline, the month's writes (no recovery)
//     qualify create | restore-check | delete      a throwaway pair `kopje-bench-cpu-qual-<random>` (D8)
//     cleanup                             delete the qualification Workers whose state remains
//     retire --confirm kopje-bench-cpu    delete the kept Workers and their Store (the owner's word only)
//     selfcheck                           the local check of chain, oracle, ordinals and recovery (wrangler dev)
//     unlock                              remove the lock a command left when it and every wrangler it started have
//                                         exited (or the lock is empty or unreadable); run it alone, and nothing else
//                                         changes: the next command's recovery resolves the journal
//   --target <qualification Worker> runs a command on that Worker's Store and state (`qualify delete` needs it);
//   --fault prefault and --drop-unidentified (Q3b) only there. --approved-writes <rows> carries the owner's approval
//   past the month's limit (state.mjs chargeSpend); only a Worker `qualify create` made is exempt. A `--synthetic` or
//   fault measure writes no record; a qualification's records stay in its state directory, and verify never reads them.
//
// A lock is never taken over: a command finding one is refused, and once its holder has exited the owner runs `unlock`.
// Every command but `status`, `verify`, `unlock` and the deletions (`qualify delete`, `cleanup`, `retire`) first takes
// the lock and resolves a pending journal (recover), after fencing the Store with a new operation id (A8: every write carries
// its operation's id, and a dead operation's calls still in flight are refused):
//   seed, before a prepare was sent: a Store that is not empty stops for the owner, on every later command too;
//   seed, while preparing: abandoned, restarted in a fresh Store name from the journaled catalog;
//   seed, while seeding: resumed from the Store's progress index under the journaled plan digest;
//   measure, before its bookmark: closed; after: restored to the bookmark and the baseline verified, the operation's
//     own record after its bookmark gone;
//   promote: decided on the Store's state read at the moment of each decision (A1): a hold stops for the owner; the
//     target ledger clean finishes; the target ledger unfinished is waited for, then stops; the previous ledger clean
//     is retried; the previous ledger with a marker, an alarm or a latch is restored
//     to the bookmark (the harness refusing when it holds or its ledger moved) and retried; anything else stops for
//     the owner.
// A recovery that cannot verify leaves the journal pending, and every command but `status` refuses until it can.
//
// The deploys are of the checkout: a measure or a promote requires the checkout's inputs clean and equal to the ref's
// or the tag's (so the build is theirs), and a seed runs the kernel over the tag's catalog, a prefix of the checkout's
// (released files never change: check:migrations), whose checksums the harness checks before arming.

import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { exitedPid, harnessConfig, localCloud, packageRoot, shipped, tailConfig, wranglerCloud } from "./cloud.mjs";
import { emptyNamedTables, namedIdentifiers } from "./coverage.mjs";
import {
  bindTraces,
  evaluatePath,
  expectedInvocations,
  F,
  finalStateProblems,
  chainEndWitnessed,
  isAlarmOf,
  lastWitnessed,
  misplacedOf,
  ordinalsOf,
  overallVerdict,
  pathWindow,
  pathVerdict,
  screenThreshold,
  WINDOW_SLACK_MS,
} from "./evaluate.mjs";
import {
  bearingTag,
  catalogAt,
  differingInputs,
  dirtyInputs,
  git,
  isPrefix,
  migrationTexts,
  previousTag,
  releaseTags,
  sameCatalog,
} from "./git.mjs";
import { inputDigest } from "./inputs.mjs";
import {
  alive,
  baselineFile,
  benchToken,
  chargeSpend,
  journalFile,
  ledgerDigest,
  monotonicNow,
  readJson,
  releaseLock,
  unlock,
  removeDurable,
  resultFile,
  stateRoot,
  takeLock,
  UNKNOWN_ESTIMATE_ROWS,
  writeDurable,
} from "./state.mjs";
import { Q8_SQL } from "./synthetic.ts";

const KEPT_NAMES = { harness: "kopje-bench-cpu", tail: "kopje-bench-cpu-tail" };
const KEPT_STORE = "kept";

/**
 * The Workers' names: the kept Store's, or a qualification's (`target`, and its Tail collector).
 * @param {string | null} target
 */
const namesFor = (target) => (target === null ? KEPT_NAMES : { harness: target, tail: `${target}-tail` });
const QUALIFICATION = /^kopje-bench-cpu-qual-[0-9a-f]{8}$/;
// The write estimate of a seed at scale 0.1 (D9), scaled linearly for a smaller one.
const SEED_ESTIMATE_ROWS = 21_000_000;
// The kept Store's scale (the owner's approval): a release measure, and so a record verify accepts, is at it.
const RELEASE_SCALE = 0.1;

// The driver's waits (D4): the poll, a chain's deadline, how long a measured chain may show no new trace before the Store
// is read, one call's cap, the Tail's proof, how long a fresh deploy's Store may keep the previous version, the Tail's
// quiet time and deadline, a restore's deadline, how
// long a promote's recovery waits for a chain still running, and how long Q4 watches for late alarms.
const TIMINGS = {
  pollMs: 5_000,
  chainMs: 30 * 60_000,
  stallMs: 60_000,
  callMs: 30_000,
  tailProofMs: 2 * 60_000,
  versionMs: 2 * 60_000,
  quietMs: 60_000,
  tailMs: 10 * 60_000,
  restoreMs: 2 * 60_000,
  promoteWaitMs: 30 * 60_000,
  lateMs: 5 * 60_000,
};

/**
 * @typedef {import("./cloud.mjs").Cloud} Cloud
 * @typedef {import("./evaluate.mjs").TraceRow} TraceRow
 * @typedef {{ name: string, checksum: string }} Entry
 * @typedef {{ run: string, path: "normal" | "marker", count: number }} Latch
 * @typedef {{ id: string, tag: string, scale: number, plan: string, rowsWritten: number }} SeedIdentity
 * @typedef {{ ledgerCount: number, last: Entry | null, marker: string | null, hold: string | null,
 *   alarm: number | null, latch: Latch | null, n: number | null, rejected: number | null, stale: number | null,
 *   overlaps?: { count: number, methods: string[] } | null }} State
 * @typedef {State & { ledger: Entry[], catalog: (Entry & { declared: boolean })[], seed: SeedIdentity | null,
 *   seedNext: number | null, referencing: string[], tables: Record<string, { rows: number, indexes: number }>,
 *   empty: boolean, objectId: string, version?: string | null, afterBookmark: boolean | null }} Probe
 * @typedef {{ store: string, seed: SeedIdentity, ledger: Entry[], tag: string, verifiedAt: string }} Baseline
 * @typedef {{ store: string, seed: string, ledger: string }} BaselineKey
 * @typedef {{ pid: number, phase: string, startedAt: number, store: string, fence: string, bookmark?: string,
 *   bookmarkTime?: number, bookmarkFence?: string }} JournalBase
 * @typedef {JournalBase & { op: "measure", commit: string, digest: string,
 *   previous: { tag: string, catalog: Entry[] }, runs: Record<string, { run: string, n?: number }> }} MeasureJournal
 * @typedef {JournalBase & { op: "promote", tag: string, target: Entry[], previous: Entry[], run?: string }}
 *   PromoteJournal
 * @typedef {JournalBase & { op: "seed" | "reseed", tag: string, scale: number, catalog: Entry[], seedId: string,
 *   abandoned: string[], plan?: string, total?: number }} SeedJournal
 * @typedef {MeasureJournal | PromoteJournal | SeedJournal} Journal
 * @typedef {{
 *   repo: string, mainRef: string, root: string, target: string | null,
 *   names: { harness: string, tail: string }, cloud: Cloud, ship: import("./cloud.mjs").Shipped,
 *   log: (line: string) => void, now: () => number, sleep: (ms: number) => Promise<void>, pid: number,
 *   isAlive: (pid: number) => boolean, random: () => string, signal: { aborted: boolean },
 *   timings: typeof TIMINGS, crash?: (point: string) => void, owner: string, recovered?: Journal,
 *   clock: () => number, timer: (ms: number, signal: AbortSignal) => Promise<unknown>,
 * }} Ctx
 */

// A simulated end of the process (the self-check's and the tests' crashes): every cleanup is skipped.
export class Crash extends Error {}

/**
 * @param {Ctx} ctx
 * @param {string} point
 */
function crashPoint(ctx, point) {
  ctx.crash?.(point);
}

/** @param {Ctx} ctx */
function readBaseline(ctx) {
  return /** @type {Baseline | null} */ (readJson(baselineFile(ctx.root)));
}

/** @param {Ctx} ctx */
function readJournal(ctx) {
  return /** @type {Journal | null} */ (readJson(journalFile(ctx.root)));
}

/**
 * @param {Ctx} ctx
 * @param {Journal} journal
 */
function saveJournal(ctx, journal) {
  writeDurable(journalFile(ctx.root), journal);
}

/** @param {Ctx} ctx */
function closeJournal(ctx) {
  removeDurable(journalFile(ctx.root));
}

/**
 * @param {Baseline} baseline
 * @returns {BaselineKey}
 */
function baselineKey(baseline) {
  return { store: baseline.store, seed: baseline.seed.id, ledger: ledgerDigest(baseline.ledger) };
}

/**
 * @param {Ctx} ctx
 * @param {string} store
 * @param {string[]} [tables]
 * @param {string | null} [bookmarkedBy] the operation whose post-bookmark record to look for
 * @param {import("./cloud.mjs").CallOptions} [options]
 */
async function probeOf(ctx, store, tables = [], bookmarkedBy = null, options = {}) {
  return /** @type {Probe} */ (await ctx.cloud.call(store, "probe", [tables, bookmarkedBy], options));
}

// How far above the Store's generation the owner's recovery value goes after generation.json was lost: the Store only
// shows a lower bound of what was issued, and a fence still in flight may carry any generation this runner reserved.
const GENERATION_MARGIN = 1_000_000;

/**
 * A new operation id (A8): the state directory's next generation, reserved (written) before any call carries it, then a
 * random part. Generations only grow, whatever the clock does, and one whose fence was accepted but whose answer was
 * lost is never handed out again: a later id is always greater. The next generation is past every one recorded here
 * (the generation file and the pending journal's ids), so a lost or reset generation file never hands out an id older
 * than the journal's. Runs under the lock.
 * @param {Ctx} ctx
 * @param {Journal | null} [journal] the pending journal, the saved one by default
 */
function newFence(ctx, journal = readJournal(ctx)) {
  const file = join(ctx.root, "generation.json");
  const issued = [journal?.fence, journal?.bookmarkFence].map((id) => (id === undefined ? 0 : Number(id.slice(0, 15))));
  const generation = Math.max(/** @type {{ n?: number } | null} */ (readJson(file))?.n ?? 0, ...issued) + 1;
  writeDurable(file, { n: generation });
  return `${String(generation).padStart(15, "0")}-${ctx.random()}`;
}

/**
 * Makes the journal's operation the Store's current one (A8): from then on, every write of an older operation (a
 * call still in flight from a runner that died) is refused.
 * @param {Ctx} ctx
 * @param {Journal} journal
 */
async function fence(ctx, journal) {
  try {
    await ctx.cloud.call(journal.store, "fence", [journal.fence]);
  } catch (error) {
    const current = /is older than the current operation (\S+)/.exec(String(error))?.[1];
    if (current === undefined) {
      throw error;
    }
    // The Store has seen a later id than any recorded here: the state directory lost its generations. Retrying would
    // only creep up one generation at a time, and taking the Store's id is unsafe (a restore brings an older one back).
    // The Store's id is only a lower bound of what was issued: a fence still in flight may carry a later one, so the
    // owner's value leaves a wide margin above it.
    const floor = Number(current.slice(0, 15));
    throw new Error(
      `the Store's current operation ${current} is newer than ${journal.fence}, the latest this state directory ` +
        `records: its generation.json was lost or reset. Stop for the owner: the Store's generation ${floor} is ` +
        `only a lower bound of the generations issued. Confirm no runner is alive and no call is still in flight, ` +
        `then set ${join(ctx.root, "generation.json")} to {"n": ${floor + GENERATION_MARGIN}}`,
      { cause: error },
    );
  }
}

/**
 * A write to the Store under the journal's operation.
 * @param {Ctx} ctx
 * @param {Journal} journal
 * @param {string} method
 * @param {unknown[]} args
 * @param {import("./cloud.mjs").CallOptions} [options]
 */
function fenced(ctx, journal, method, args, options = {}) {
  return ctx.cloud.call(journal.store, method, [journal.fence, ...args], options);
}

/**
 * @param {Ctx} ctx
 * @param {string} store
 * @param {string | null} run
 * @param {import("./cloud.mjs").CallOptions} [options]
 */
async function stateOf(ctx, store, run, options = {}) {
  return /** @type {State} */ (await ctx.cloud.call(store, "state", [run], options));
}

/**
 * Takes the Store's bookmark into the journal, under the operation that took it (F_pre): the harness records it after
 * the bookmark (`after:<op>`), and a restore to the bookmark is proven when that record is gone. Then a new id (F_run)
 * is fenced in before anything is armed or restored: a restore to the bookmark brings back F_pre, under which nothing
 * but that bookmark ever ran, so no start, disarm or restore of the operation is accepted again after it.
 * @param {Ctx} ctx
 * @param {Journal} journal
 * @param {string} phase
 */
async function journalBookmark(ctx, journal, phase) {
  const { bookmark, at } = /** @type {{ bookmark: string, at: number }} */ (await fenced(ctx, journal, "bookmark", []));
  Object.assign(journal, { bookmark, bookmarkTime: at, bookmarkFence: journal.fence, phase });
  journal.fence = newFence(ctx, journal);
  await openJournal(ctx, journal);
}

/**
 * Starts a journal's operation: saved, then fenced in the Store.
 * @param {Ctx} ctx
 * @param {Journal} journal
 */
async function openJournal(ctx, journal) {
  saveJournal(ctx, journal);
  await fence(ctx, journal);
}

/**
 * The kind of record a measure in this context writes, and the only kind its verify accepts: the kept Store's release
 * records, or the local self-check's.
 * @param {Ctx} ctx
 */
const recordKind = (ctx) => (ctx.ship.local === true ? "local" : ctx.target === null ? "release" : "qualification");

/**
 * Whether the context's qualification Worker was made by `qualify create` here (A6: only those are exempt).
 * @param {Ctx} ctx
 */
function createdQualification(ctx) {
  const created = /** @type {{ target?: string } | null} */ (readJson(join(ctx.root, "created.json")));
  return ctx.target !== null && created?.target === ctx.target;
}

/**
 * Refuses a release operation on a kept Store seeded at another scale than RELEASE_SCALE (the local self-check's Store
 * excepted).
 * @param {Ctx} ctx
 * @param {number} scale
 */
function requireReleaseScale(ctx, scale) {
  if (recordKind(ctx) === "release" && scale !== RELEASE_SCALE) {
    throw new Error(`the kept Store is seeded at scale ${scale}, not ${RELEASE_SCALE}: a release measure needs it`);
  }
}

/**
 * The build string of the checkout's harness.
 * @param {Ctx} ctx
 * @param {string | undefined} synthetic
 */
function buildOf(ctx, synthetic) {
  return `kopje-bench-cpu@${inputDigest(ctx.repo, "HEAD").slice(0, 16)}${synthetic === undefined ? "" : "+synthetic"}`;
}

/**
 * The configs a deploy of the checkout sends, whatever the cloud.
 * @param {Ctx} ctx
 * @param {{ synthetic?: string | undefined, fault?: string | undefined }} variant
 */
export function configsOf(ctx, { synthetic, fault }) {
  const local = ctx.ship.local === true;
  return {
    harness: harnessConfig(ctx.names, ctx.ship, {
      build: buildOf(ctx, synthetic),
      owner: ctx.owner,
      synthetic,
      fault,
      fakePitr: local,
      tailProxy: local,
    }),
    tail: tailConfig(ctx.names, ctx.ship, ctx.owner),
  };
}

/**
 * Deploys both Workers from the checkout.
 * @param {Ctx} ctx
 * @param {{ synthetic?: string | undefined, fault?: string | undefined }} [variant]
 */
async function deploy(ctx, variant = {}) {
  ctx.log(`deploying ${ctx.names.harness} and ${ctx.names.tail}`);
  return ctx.cloud.deploy(configsOf(ctx, variant));
}

/**
 * Refuses unless the checkout's inputs are clean and equal those of `commit`, so that what is deployed from the
 * checkout is what `commit` holds.
 * @param {Ctx} ctx
 * @param {string} commit
 */
function requireCheckoutOf(ctx, commit) {
  const dirty = dirtyInputs(ctx.repo);
  if (dirty.length > 0) {
    throw new Error(`the checkout's inputs are not clean: ${dirty.join(", ")}`);
  }
  if (inputDigest(ctx.repo, "HEAD") !== inputDigest(ctx.repo, commit)) {
    const paths = differingInputs(ctx.repo, "HEAD", commit);
    throw new Error(`the checkout's inputs differ from ${commit}'s (${paths.join(", ")}): check it out`);
  }
}

/**
 * The deployed build's catalog must start with `catalog`.
 * @param {Probe} probe
 * @param {Entry[]} catalog
 */
function requireBuildCarries(probe, catalog) {
  if (!isPrefix(catalog, probe.catalog)) {
    throw new Error("the deployed build's migrations do not start with the catalog asked for");
  }
}

/**
 * Refuses a Store that is not the verified baseline at rest: a latch with no journal pending, a marker, a hold, an
 * alarm, or another seed.
 * @param {Probe} probe
 * @param {Baseline} baseline
 */
function requireAtRest(probe, baseline) {
  if (probe.latch !== null) {
    throw new Error("the Store has a latch and no journal is pending: stop for the owner");
  }
  if (probe.marker !== null || probe.hold !== null || probe.alarm !== null) {
    throw new Error("the Store has a marker, a hold or an alarm: stop for the owner");
  }
  if (JSON.stringify(probe.seed) !== JSON.stringify(baseline.seed)) {
    throw new Error("the Store's seed identity is not the verified baseline's (a reseed?): stop for the owner");
  }
}

/**
 * Refuses a ledger other than the catalog of `previous`: naming the promote it needs, or stopping for the owner when
 * it matches no tag.
 * @param {Entry[]} ledger
 * @param {{ tag: string, catalog: Entry[] }} previous
 * @param {{ tag: string, catalog: Entry[] }[]} tags newest first
 */
export function requireLedger(ledger, previous, tags) {
  if (sameCatalog(ledger, previous.catalog)) {
    return;
  }
  const at = bearingTag(tags, ledger);
  if (at === null) {
    throw new Error("the Store's ledger matches no tag's catalog: stop for the owner");
  }
  const next = tags.findLast((t) => t.catalog.length > ledger.length && isPrefix(ledger, t.catalog));
  const name = next === undefined ? previous.tag : bearingTag(tags, next.catalog);
  throw new Error(`the Store is at ${at}, not ${previous.tag}: promote ${String(name)} first`);
}

/**
 * The write estimate of an operation over a range (A6): 3 × Σ rows × (1 + indexes) over the tables the range names, or
 * UNKNOWN_ESTIMATE_ROWS when it names none that exists.
 * @param {Record<string, { rows: number, indexes: number }> | undefined} tables
 */
export function rangeEstimate(tables) {
  if (tables === undefined || Object.keys(tables).length === 0) {
    return UNKNOWN_ESTIMATE_ROWS;
  }
  return 3 * Object.values(tables).reduce((sum, t) => sum + t.rows * (1 + t.indexes), 0);
}

/**
 * Polls the Store until `ended` says the chain ended, the Store holds, a retry was rejected, or the deadline.
 * @param {Ctx} ctx
 * @param {string} store
 * @param {string | null} run
 * @param {(state: State) => boolean} ended
 * @param {number} deadlineMs
 * @returns {Promise<{ state: State, reason: "ended" | "hold" | "rejected" | "deadline" }>}
 */
export async function pollChain(ctx, store, run, ended, deadlineMs) {
  const until = ctx.now() + deadlineMs;
  for (;;) {
    if (ctx.signal.aborted) {
      throw new Error("interrupted");
    }
    const state = await stateOf(ctx, store, run);
    // A rejected retry ends the chain whatever ran before it: a last step that committed and was then retried leaves
    // the chain looking ended.
    if (state.rejected !== null) {
      return { state, reason: "rejected" };
    }
    if (ended(state)) {
      return { state, reason: "ended" };
    }
    if (state.hold !== null) {
      return { state, reason: "hold" };
    }
    if (ctx.now() >= until) {
      return { state, reason: "deadline" };
    }
    await ctx.sleep(ctx.timings.pollMs);
  }
}

/**
 * Whether the marker path's chain has ended: neither marker nor alarm.
 * @type {(state: State) => boolean}
 */
export const markerEnded = (state) => state.marker === null && state.alarm === null;

/**
 * Whether the normal path's chain has ended: the ledger at the target's last entry, and neither marker nor alarm.
 * @param {Entry[]} target
 * @returns {(state: State) => boolean}
 */
export const normalEnded = (target) => (state) =>
  state.ledgerCount === target.length &&
  state.last?.name === target.at(-1)?.name &&
  state.last?.checksum === target.at(-1)?.checksum &&
  markerEnded(state);

/**
 * Collects the run's traces: until ordinals 1..n have all arrived and `quietMs` passed with no new row in the window,
 * or the deadline. `confirmed` only when a read that answered before the deadline saw them all after the quiet period:
 * an earlier snapshot is never taken as complete.
 * @param {Ctx} ctx
 * @param {import("./evaluate.mjs").PathIds} ids
 * @param {number} n
 * @param {number} since
 * @param {TailCall[]} [calls] each Tail read noted here
 */
async function collectTraces(ctx, ids, n, since, calls = []) {
  const until = ctx.clock() + ctx.timings.tailMs;
  const left = () => until - ctx.clock();
  let seen = -1;
  let quietSince = ctx.clock();
  /** @type {TraceRow[]} */
  let rows = [];
  for (;;) {
    if (ctx.signal.aborted) {
      throw new Error("interrupted");
    }
    if (left() <= 0) {
      return { rows, end: ctx.now(), confirmed: false };
    }
    const answer = await readTail(ctx, left(), since, "collect", calls);
    if (ctx.signal.aborted) {
      throw new Error("interrupted");
    }
    if (left() <= 0) {
      // An answer that came after the deadline is not taken: the rows are those read in time.
      return { rows, end: ctx.now(), confirmed: false };
    }
    if (answer === CAPPED) {
      await ctx.sleep(Math.min(ctx.timings.pollMs, Math.max(0, left())));
      continue;
    }
    rows = answer;
    if (rows.length !== seen) {
      seen = rows.length;
      quietSince = ctx.clock();
    }
    const ordinals = new Set(ordinalsOf(rows, ids));
    const complete = Array.from({ length: n }, (_, i) => i + 1).every((k) => ordinals.has(k));
    if (complete && ctx.clock() - quietSince >= ctx.timings.quietMs) {
      return { rows, end: ctx.now(), confirmed: true };
    }
    await ctx.sleep(Math.min(ctx.timings.pollMs, Math.max(0, left())));
  }
}

/**
 * Writes the evidence behind a failed path under the state directory, and answers the file: the raw rows of every
 * ordinal a failure names (each trace claiming it, with all its entries and their log times, outcome, CPU and wall time,
 * scheduled time, truncation and retry fields, and the event the platform delivered), the run's stale deliveries, the
 * unidentified alarm traces in the path's window, the other events' traces carrying an entry of the run, and each alarm
 * trace naming the run in brief (ordinal, slot, start, wall time, outcome, version).
 * @param {Ctx} ctx
 * @param {{ path: string, run: string, failed: string[], rows: TraceRow[], windowStart: number, windowEnd: number,
 *   tailCalls: TailCall[], since: number }} input
 */
async function writeDiagnostic(ctx, { path, run, failed, rows, windowStart, windowEnd, tailCalls, since }) {
  const ordinals = new Set(failed.flatMap((line) => [...line.matchAll(/\bordinal (\d+)\b/g)].map((m) => Number(m[1]))));
  const named = rows.filter((row) => row.kind !== "other" && row.logs[0]?.["run"] === run);
  const failedRows = named.filter(
    (row) => row.logs[0]?.["event"] === "bench.stale" || ordinals.has(Number(row.logs[0]?.["n"])),
  );
  const { unidentified } = bindTraces(rows, { run, windowStart, windowEnd, versionId: null, objectId: null });
  const other = rows.filter((row) => row.kind === "other" && misplacedOf([row], run).length > 0);
  // Every alarm trace naming the run, in brief: which slot each ordinal ran, when, and under which version.
  const alarms = named.map((row) => ({
    n: row.logs[0]?.["n"] ?? null,
    event: row.logs[0]?.["event"],
    scheduledTime: row.scheduledTime,
    eventTimestamp: row.eventTimestamp,
    wallTime: row.wallTime,
    outcome: row.outcome,
    version: row.scriptVersionId,
  }));
  // Every row the collector answered, by version, kind and first entry: a run whose rows all carry another version
  // (an object that kept an older one), or none at all.
  /** @type {Record<string, number>} */
  const byVersion = {};
  for (const row of rows) {
    const event = row.logs[0]?.["event"];
    const key = `${String(row.scriptVersionId)} ${row.kind ?? "alarm"} ${typeof event === "string" ? event : "none"}`;
    byVersion[key] = (byVersion[key] ?? 0) + 1;
  }
  // What the collector itself received over the path: each Tail delivery, kept or not.
  /** @type {unknown} */
  let received;
  try {
    const answer = await capped(ctx, ctx.timings.callMs, (o) => ctx.cloud.stats(since, o));
    received = answer === CAPPED ? { capped: ctx.timings.callMs } : answer;
  } catch (error) {
    received = { error: String(error).slice(0, 200) };
  }
  const file = join(ctx.root, "diagnostics", `${run}-${path}.json`);
  writeDurable(file, {
    path,
    run,
    failed,
    ordinals: [...ordinals].toSorted((a, b) => a - b),
    rows: failedRows,
    unidentified,
    other,
    alarms,
    rowsAnswered: rows.length,
    byVersion,
    tailCalls,
    received,
  });
  return file;
}

// What a capped call answers when its cap passed first.
/** @type {unique symbol} */
const CAPPED = Symbol("capped");

/**
 * One Tail or Store call, capped at the time left or `callMs`, whichever is shorter: a call that hangs answers CAPPED
 * when the cap passes (its fetch aborted too), so the wait around it keeps its stall and deadline checks on time.
 * @template T
 * @param {Ctx} ctx
 * @param {number} left the wait's time left
 * @param {(options: import("./cloud.mjs").CallOptions) => Promise<T>} call
 * @returns {Promise<T | typeof CAPPED>}
 */
async function capped(ctx, left, call) {
  const cap = Math.max(1, Math.ceil(Math.min(left, ctx.timings.callMs)));
  const stop = new AbortController();
  const pending = call({ timeoutMs: cap });
  pending.catch(() => {});
  /** @type {Promise<typeof CAPPED>} */
  const expired = ctx.timer(cap, stop.signal).then(
    () => CAPPED,
    () => CAPPED,
  );
  try {
    return await Promise.race([pending, expired]);
  } catch (error) {
    if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
      return CAPPED;
    }
    throw error;
  } finally {
    stop.abort();
  }
}

/**
 * A Store call after the chain, capped at `callMs`: one that does not answer in time throws, and the recovery restores
 * the Store. An answer is checked against the monotonic clock too: a timer starved past the cap may let a late one win
 * the race.
 * @template T
 * @param {Ctx} ctx
 * @param {string} what
 * @param {(options: import("./cloud.mjs").CallOptions) => Promise<T>} call
 * @returns {Promise<T>}
 */
async function finalCall(ctx, what, call) {
  const until = ctx.clock() + ctx.timings.callMs;
  const answer = await capped(ctx, ctx.timings.callMs, call);
  if (answer === CAPPED || ctx.clock() > until) {
    throw new Error(`${what} did not answer within ${ctx.timings.callMs / 1000} s`);
  }
  return answer;
}

/**
 * @typedef {{ phase: string, at: number, ms: number, outcome: "rows" | "capped" | "error", rows?: number,
 *   error?: string }} TailCall
 */

/**
 * One capped read of the Tail's rows from `since` on, its outcome noted in `calls` (a failed path's diagnostic).
 * @param {Ctx} ctx
 * @param {number} left
 * @param {number} since
 * @param {string} phase
 * @param {TailCall[]} calls
 * @returns {Promise<TraceRow[] | typeof CAPPED>}
 */
async function readTail(ctx, left, since, phase, calls) {
  const at = ctx.now();
  const began = ctx.clock();
  try {
    const answer = await capped(ctx, left, (o) => ctx.cloud.events(since, o));
    calls.push(
      answer === CAPPED
        ? { phase, at, ms: ctx.clock() - began, outcome: "capped" }
        : { phase, at, ms: ctx.clock() - began, outcome: "rows", rows: answer.length },
    );
    return answer;
  } catch (error) {
    calls.push({ phase, at, ms: ctx.clock() - began, outcome: "error", error: String(error).slice(0, 200) });
    throw error;
  }
}

/**
 * Waits for a measured path's chain to end without calling the Store while it runs: workerd charges an object's logs and
 * CPU to its newest unfinished incoming request, so a call arriving during an alarm would take the alarm's later
 * entries and CPU into its own trace. The end is witnessed in the Tail, by the path's own alarm traces only
 * (chainEndWitnessed), and only then is the Store read. With no new alarm trace of the path for `stallMs`, or at the
 * deadline (`chainMs`, on the monotonic clock, each call capped: `capped`), the Store is read anyway, and the
 * path fails (`earlyRead`): that read may have started during an alarm. The reads go on while the chain has not ended.
 * @param {Ctx} ctx
 * @param {string} store
 * @param {import("./evaluate.mjs").PathIds} ids
 * @param {(state: State) => boolean} ended
 * @param {number} since the Tail rows read are those from `since` on
 * @param {TailCall[]} [calls] each Tail read noted here
 */
async function awaitChain(ctx, store, ids, ended, since, calls = []) {
  const until = ctx.clock() + ctx.timings.chainMs;
  const left = () => until - ctx.clock();
  let seen = -1;
  let quietSince = ctx.clock();
  let earlyRead = false;
  for (;;) {
    if (ctx.signal.aborted) {
      throw new Error("interrupted");
    }
    const answer = left() > 0 ? await readTail(ctx, left(), since, "chain", calls) : CAPPED;
    if (ctx.signal.aborted) {
      throw new Error("interrupted");
    }
    // A read that hit its cap brings no new rows.
    const rows = answer === CAPPED ? [] : answer;
    const ours = rows.filter((row) => isAlarmOf(row, ids)).length;
    if (answer !== CAPPED && ours !== seen) {
      seen = ours;
      quietSince = ctx.clock();
    }
    // An answer that came after the deadline witnesses nothing.
    const witnessed = left() > 0 && chainEndWitnessed(rows, ids);
    if (witnessed || ctx.clock() - quietSince >= ctx.timings.stallMs || left() <= 0) {
      // A read before the end is witnessed may start during an alarm still running and take its CPU: the path fails,
      // and the reads from then on only see the chain end.
      earlyRead ||= !witnessed;
      // Capped: an answer after the deadline decides nothing (the path fails by the deadline), and a read that hit its
      // cap failed.
      const state = await capped(ctx, left() > 0 ? left() : ctx.timings.pollMs, (o) => stateOf(ctx, store, ids.run, o));
      if (left() <= 0) {
        return { state: state === CAPPED ? null : state, reason: "deadline", earlyRead };
      }
      if (state === CAPPED) {
        quietSince = ctx.clock();
        await ctx.sleep(Math.min(ctx.timings.pollMs, Math.max(0, left())));
        continue;
      }
      // A rejected retry ends the chain whatever ran after it.
      if (state.rejected !== null) {
        return { state, reason: "rejected", earlyRead };
      }
      if (ended(state)) {
        return { state, reason: "ended", earlyRead };
      }
      if (state.hold !== null) {
        return { state, reason: "hold", earlyRead };
      }
      quietSince = ctx.clock();
    }
    await ctx.sleep(Math.min(ctx.timings.pollMs, Math.max(0, left())));
  }
}

/**
 * Proves, before anything is armed, that the Tail delivers this deploy's traces: the harness Worker logs a probe (no
 * call to the Store), and the collector must hold its trace, of the deployed version, within `tailProofMs`. A fresh
 * deploy's traces have been seen not to arrive at all (#1761, run 7): a measure armed then would lose every trace.
 * @param {Ctx} ctx
 * @param {string | null} versionId the deployed harness version (null locally)
 */
async function proveTail(ctx, versionId) {
  if (versionId === null && ctx.ship.local !== true) {
    throw new Error("the deploy gave no version id: the Tail's traces of this deploy cannot be told apart; not armed");
  }
  const id = ctx.random();
  const since = ctx.now() - WINDOW_SLACK_MS;
  const until = ctx.clock() + ctx.timings.tailProofMs;
  const left = () => until - ctx.clock();
  for (;;) {
    if (ctx.signal.aborted) {
      throw new Error("interrupted");
    }
    if (left() <= 0) {
      throw new Error(
        `the Tail delivered no trace of this deploy's probe within ${ctx.timings.tailProofMs / 1000} s: nothing ` +
          "was armed; deploy again later",
      );
    }
    await capped(ctx, left(), (o) => ctx.cloud.probe(id, o));
    const answer = left() > 0 ? await capped(ctx, left(), (o) => ctx.cloud.events(since, o)) : CAPPED;
    const rows = answer === CAPPED ? [] : answer;
    const delivered = rows.some(
      (row) =>
        row.kind === "other" &&
        (versionId === null || row.scriptVersionId === versionId) &&
        row.logs.some((e) => e.event === "bench.probe" && e.id === id),
    );
    if (delivered && left() > 0) {
      ctx.log("the Tail delivers this deploy's traces");
      return;
    }
    await ctx.sleep(Math.min(ctx.timings.pollMs, Math.max(0, left())));
  }
}

/**
 * The Store's probe once it runs this deploy, which it must before anything is armed: an object that kept an older
 * version would trace under that version's id. The harness is deployed for the Store to adopt it at once (cloud.mjs);
 * should it still answer the previous version, the driver probes it every `pollMs` for up to `versionMs`, and refuses
 * when it never does. A match counts only when it answered within its own cap and the wait's deadline, and no probe is
 * sent past the deadline. A probe that hit its cap may still reach the Store later, inside a chain's window: then
 * nothing is armed. Nothing is armed meanwhile, so no read falls in a chain's window.
 * @param {Ctx} ctx
 * @param {string} store
 * @param {string[]} names
 * @param {string | null} versionId
 * @returns {Promise<Probe>}
 */
async function probeOnVersion(ctx, store, names, versionId) {
  const until = ctx.clock() + ctx.timings.versionMs;
  const left = () => until - ctx.clock();
  /** @type {unknown} */
  let seen = "no answer";
  for (;;) {
    if (ctx.signal.aborted) {
      throw new Error("interrupted");
    }
    if (left() <= 0) {
      break;
    }
    const began = ctx.clock();
    const cap = Math.max(1, Math.ceil(Math.min(left(), ctx.timings.callMs)));
    const probe = await capped(ctx, cap, (o) => probeOf(ctx, store, names, null, o));
    if (ctx.signal.aborted) {
      throw new Error("interrupted");
    }
    if (probe === CAPPED || ctx.clock() - began > cap) {
      throw new Error(
        `a probe of the Store's version did not answer within ${cap / 1000} s, and may still reach it: nothing was ` +
          "armed; measure again",
      );
    }
    // A match that came at or after the deadline is not taken.
    if (left() <= 0) {
      break;
    }
    if (ctx.ship.local === true || probe.version === versionId) {
      return probe;
    }
    seen = probe.version;
    await ctx.sleep(Math.min(ctx.timings.pollMs, Math.max(0, left())));
  }
  throw new Error(
    `the Store runs version ${String(seen)}, not this deploy's ${String(versionId)}, after ` +
      `${ctx.timings.versionMs / 1000} s: nothing was armed; measure again`,
  );
}

/**
 * Arms one path, waits for its chain and its traces, and judges it.
 * @param {Ctx} ctx
 * @param {MeasureJournal} journal
 * @param {{ store: string, path: "normal" | "marker", target: Entry[], pending: string[], declared: boolean,
 *   versionId: string | null, objectId: string | null, dropUnidentified: boolean }} input
 */
async function runPath(
  ctx,
  journal,
  { store, path, target, pending, declared, versionId, objectId, dropUnidentified },
) {
  const run = ctx.random();
  journal.runs[path] = { run };
  journal.phase = `armed-${path}`;
  saveJournal(ctx, journal);
  const started = ctx.now();
  if (ctx.signal.aborted) {
    throw new Error("interrupted");
  }
  // The Store refuses to arm unless it runs this deploy's version.
  await fenced(ctx, journal, "start", [run, path, target.length, versionId]);
  crashPoint(ctx, `armed-${path}`);
  const ids = { run, versionId, objectId };
  /** @type {TailCall[]} */
  const tailCalls = [];
  const since = started - WINDOW_SLACK_MS;
  // A Tail or Store read that throws leaves its evidence before the recovery restores the Store.
  /** @type {<T>(phase: string, wait: () => Promise<T>) => Promise<T>} */
  const evidenced = async (phase, wait) => {
    try {
      return await wait();
    } catch (error) {
      if (!ctx.signal.aborted) {
        const { windowStart, windowEnd } = pathWindow(started, ctx.now());
        const file = await writeDiagnostic(ctx, {
          path,
          run,
          failed: [`the ${phase} threw: ${String(error).slice(0, 200)}`],
          rows: [],
          windowStart,
          windowEnd,
          tailCalls,
          since,
        });
        ctx.log(`${path}: the ${phase} threw; the evidence: ${file}`);
      }
      throw error;
    }
  };
  const polled = await evidenced("chain's wait", () =>
    awaitChain(ctx, store, ids, path === "normal" ? normalEnded(target) : markerEnded, since, tailCalls),
  );
  const elapsedMs = ctx.now() - started;
  await finalCall(ctx, "disarm", (o) => fenced(ctx, journal, "disarm", [], o));
  // No handler of this run starts once the latch is gone: its counters are final.
  const final = await finalCall(ctx, "the final state read", (o) => stateOf(ctx, store, run, o));
  const n = final.n ?? 0;
  journal.runs[path] = { run, n };
  saveJournal(ctx, journal);
  const traces = await evidenced("collection", () => collectTraces(ctx, ids, n, since, tailCalls));
  const { windowStart, windowEnd } = pathWindow(started, traces.end);
  const after = await finalCall(ctx, "the final probe", (o) => probeOf(ctx, store, [], null, o));
  const oracle = expectedInvocations({ path, pending, declared, referencing: after.referencing });
  let rows = traces.rows;
  if (dropUnidentified) {
    // Q3b only: as if the collector lost the trace of the faulted delivery.
    const { unidentified } = bindTraces(rows, { run, windowStart, windowEnd, versionId, objectId });
    rows = rows.filter((row) => !unidentified.includes(row));
  }
  const judged = evaluatePath({
    rows,
    run,
    oracle,
    n,
    windowStart,
    windowEnd,
    versionId,
    objectId,
    cpuMs: ctx.ship.cpuMs,
    finalProblems: finalStateProblems(after, target),
  });
  if (ctx.ship.local === true) {
    // The local self-check's traces are the harness's own, which carry no CPU time: it judges the rest.
    const noCpu = judged.failed.filter((line) => line.endsWith(": no numeric cpuTime"));
    judged.failed = judged.failed.filter((line) => !noCpu.includes(line));
    ctx.log(`${path}: ${noCpu.length} local traces carry no CPU time, as expected of the local stand-in`);
  }
  // The Store's own record, read before the restore: it does not depend on any trace arriving.
  const overlaps = final.overlaps ?? null;
  if (overlaps !== null && overlaps.count > 0) {
    judged.failed.push(
      `the Store took ${overlaps.count} calls while the run's chain was armed (${overlaps.methods.join(", ")}): ` +
        "each may have taken an alarm's CPU",
    );
  }
  if (polled.earlyRead) {
    judged.failed.push(
      "the Store was read before the chain's end was witnessed: the read may have taken an alarm's CPU",
    );
  }
  if (polled.reason !== "ended") {
    judged.failed.push(`the chain ended by ${polled.reason}`);
  }
  if (!traces.confirmed) {
    judged.incomplete.push(
      `no Tail read answered in time confirmed every ordinal after ${ctx.timings.quietMs / 1000} s quiet by the ` +
        "collection's deadline",
    );
  }
  // What the Store counted itself, whether or not the Tail delivered the traces.
  if ((final.stale ?? 0) > 0) {
    judged.failed.push(`the Store counted ${String(final.stale)} stale deliveries of the run`);
  }
  if (final.rejected !== null) {
    judged.failed.push(`the Store rejected a platform retry at ordinal ${final.rejected}`);
  }
  const verdict = pathVerdict(judged.failed, judged.incomplete);
  const diagnostic =
    verdict === "pass"
      ? null
      : await writeDiagnostic(ctx, {
          path,
          run,
          failed: judged.failed,
          rows: traces.rows,
          windowStart,
          windowEnd,
          tailCalls,
          since,
        });
  const largest = judged.largest;
  ctx.log(
    `${path}: ${verdict}; ${n} invocations, chain ${Math.round(elapsedMs / 1000)} s` +
      (judged.other > 0 ? `; ${judged.other} traces of another run or version` : "") +
      (judged.afterChain > 0 ? `; ${judged.afterChain} alarm deliveries canceled after the chain's end` : "") +
      (largest === null
        ? ""
        : `; largest ${largest.phase} ${largest.name}: ${largest.cpuTime} ms CPU, ${JSON.stringify(largest.wallTime)} ms wall`),
  );
  for (const line of [...judged.failed, ...judged.incomplete]) {
    ctx.log(`  ${line}`);
  }
  if (diagnostic !== null) {
    ctx.log(`  the raw traces: ${diagnostic}`);
  }
  // Per step, for Q8's pairing by (path, phase, name) with the runner's steps.
  for (const step of judged.steps) {
    ctx.log(
      `  step ${path} ${step.phase} ${step.name}: ${step.cpuTime} ms CPU, ${JSON.stringify(step.wallTime)} ms wall`,
    );
  }
  return { ...judged, verdict, run, n, elapsedMs, lastWitnessed: lastWitnessed(rows, ids, oracle) };
}

// A guarded restore the harness refused (a promote's rollback, A1), with the state it saw.
class RestoreRefused extends Error {
  /** @param {State} state */
  constructor(state) {
    super("the Store refused the rollback: it holds, or its ledger moved");
    this.state = state;
  }
}

/**
 * Restores the Store to the journaled bookmark and verifies the baseline: the ledger at `ledger`, no marker, hold,
 * alarm or latch, the seed identity unchanged, and the record its operation wrote after the bookmark gone (so the
 * restore to that bookmark happened).
 * Throws, leaving the journal pending, when it cannot verify. With `guard`, the harness refuses the restore when the
 * Store holds or its ledger is no longer `guard.ledgerCount` long (RestoreRefused).
 * @param {Ctx} ctx
 * @param {Journal} journal
 * @param {Entry[]} ledger the catalog the bookmark holds
 * @param {{ ledgerCount: number }} [guard]
 */
async function restoreVerified(ctx, journal, ledger, guard) {
  const baseline = readBaseline(ctx);
  if (journal.bookmark === undefined) {
    throw new Error("no bookmark is journaled; the journal stays pending");
  }
  ctx.log(`restoring ${journal.store} to its bookmark`);
  /** @type {unknown} */
  let answer;
  let answered = false;
  try {
    answer = await fenced(
      ctx,
      journal,
      "restore",
      guard === undefined ? [journal.bookmark] : [journal.bookmark, guard],
    );
    answered = true;
  } catch {
    // Expected: the object ends itself once the restore is scheduled (or the call never arrived: the proof tells).
  }
  if (answered) {
    const refused = /** @type {{ refused?: boolean, state?: State } | null} */ (answer);
    if (guard !== undefined && refused?.refused === true && refused.state !== undefined) {
      throw new RestoreRefused(refused.state);
    }
    throw new Error("the restore was answered, so the object did not restart; the journal stays pending");
  }
  const until = ctx.clock() + ctx.timings.restoreMs;
  for (;;) {
    try {
      const read = await capped(ctx, until - ctx.clock(), (o) => probeOf(ctx, journal.store, [], null, o));
      if (read !== CAPPED && sameCatalog(read.ledger, ledger)) {
        break;
      }
    } catch {
      // The object restarting.
    }
    if (ctx.clock() >= until) {
      throw new Error("the restored Store did not come back at its catalog in time; the journal stays pending");
    }
    await ctx.sleep(ctx.timings.pollMs);
  }
  // The restore brought back the id of the bookmark's time (F_pre): a fresh closing id is fenced in before the proof is
  // read and the journal closed, so no call of this operation is accepted from here on.
  journal.fence = newFence(ctx, journal);
  await openJournal(ctx, journal);
  const proven = await probeOf(ctx, journal.store, [], journal.bookmarkFence ?? null);
  const problems = finalStateProblems(proven, ledger);
  if (baseline !== null && JSON.stringify(proven.seed) !== JSON.stringify(baseline.seed)) {
    problems.push("the seed identity changed");
  }
  if (journal.bookmarkFence === undefined || proven.afterBookmark !== false) {
    problems.push("the operation's record after its bookmark is still there (no restore to it happened)");
  }
  if (problems.length > 0) {
    throw new Error(`the restore left ${problems.join("; ")}; the journal stays pending`);
  }
  if (baseline !== null) {
    writeDurable(baselineFile(ctx.root), { ...baseline, verifiedAt: new Date(ctx.now()).toISOString() });
  }
  ctx.log("restored and verified");
}

/**
 * @param {Ctx} ctx
 * @param {{ ref: string, acceptEmpty?: string[], synthetic?: string | undefined, fault?: string | undefined,
 *   dispatchRun?: string | undefined, approved?: number | null, dropUnidentified?: boolean }} options
 */
export async function measure(ctx, options) {
  const qualificationOnly = options.fault !== undefined || options.dropUnidentified === true;
  if (qualificationOnly && ctx.target === null) {
    throw new Error("--fault and --drop-unidentified are for a qualification Worker only");
  }
  const commit = git(ctx.repo, ["rev-parse", `${options.ref}^{commit}`]);
  requireCheckoutOf(ctx, commit);
  const digest = inputDigest(ctx.repo, commit);
  const baseline = readBaseline(ctx);
  if (baseline === null) {
    throw new Error("no verified baseline: seed the Store first");
  }
  requireReleaseScale(ctx, baseline.seed.scale);
  const tags = releaseTags(ctx.repo, ctx.mainRef);
  const refCatalog = catalogAt(ctx.repo, commit);
  const previous = previousTag(tags, refCatalog);
  if (previous === null) {
    throw new Error(`no release tag's catalog is a strict prefix of ${options.ref}'s: nothing to measure`);
  }
  const range = refCatalog.slice(previous.catalog.length);
  const texts = migrationTexts(
    ctx.repo,
    commit,
    range.map((m) => m.name),
  );
  const synthetic = options.synthetic;
  const store = baseline.store;

  const { versionId } = await deploy(ctx, { synthetic, fault: options.fault });
  await proveTail(ctx, versionId);
  const names = [...namedIdentifiers(synthetic === undefined ? texts : [...texts, synthetic])];
  const probe = await probeOnVersion(ctx, store, names, versionId);
  requireLedger(probe.ledger, previous, tags);
  requireAtRest(probe, baseline);
  requireBuildCarries(probe, refCatalog);
  const candidate = probe.catalog.map(({ name, checksum }) => ({ name, checksum }));
  if (candidate.length !== refCatalog.length + (synthetic === undefined ? 0 : 1)) {
    throw new Error("the deployed build's migrations are not the ref's (and the synthetic one, if asked for)");
  }
  const pending = candidate.slice(previous.catalog.length).map((m) => m.name);
  const declared = probe.catalog.slice(previous.catalog.length).every((m) => m.declared);
  const coverage = emptyNamedTables(new Set(names), probe.tables, options.acceptEmpty ?? []);
  if (coverage.refused.length > 0) {
    throw new Error(
      `${coverage.refused.map((t) => `the range names ${t}, empty on the kept Store`).join("; ")} ` +
        "(--accept-empty <table> accepts one)",
    );
  }
  const estimate = rangeEstimate(probe.tables);
  const spend = chargeSpend(ctx.root, {
    op: `measure ${options.ref}`,
    estimate,
    approved: options.approved ?? null,
    exempt: createdQualification(ctx),
    now: ctx.now(),
  });
  ctx.log(
    `range ${String(range[0]?.name)}..${String(range.at(-1)?.name)} after ${previous.tag}; estimate ${estimate} ` +
      `rows written, ${spend.projected} this month`,
  );

  /** @type {MeasureJournal} */
  const journal = {
    op: "measure",
    pid: ctx.pid,
    phase: "started",
    startedAt: ctx.now(),
    store,
    fence: newFence(ctx),
    commit,
    digest,
    previous,
    runs: {},
  };
  await openJournal(ctx, journal);
  await journalBookmark(ctx, journal, "bookmarked");
  crashPoint(ctx, "bookmarked");

  /** @type {Awaited<ReturnType<typeof runPath>> | null} */
  let normal = null;
  /** @type {Awaited<ReturnType<typeof runPath>> | null} */
  let marker = null;
  /** @type {string | null} */
  let markerSkipped = null;
  /** @type {Error | null} */
  let failure = null;
  try {
    const common = {
      store,
      target: candidate,
      versionId,
      objectId: probe.objectId,
      dropUnidentified: options.dropUnidentified ?? false,
    };
    normal = await runPath(ctx, journal, { ...common, path: "normal", pending, declared });
    if (ctx.signal.aborted) {
      throw new Error("interrupted");
    }
    if (normal.verdict === "pass" && normal.lastWitnessed) {
      marker = await runPath(ctx, journal, { ...common, path: "marker", pending: [], declared: false });
    } else {
      markerSkipped = normal.lastWitnessed
        ? "the normal path did not pass"
        : "the normal path's last step was not witnessed";
      ctx.log(`marker: not armed (${markerSkipped})`);
    }
  } catch (error) {
    if (error instanceof Crash) {
      throw error;
    }
    failure = error instanceof Error ? error : new Error(String(error));
  }
  // Always: whatever the verdict, a deadline, an error or a signal.
  await restoreVerified(ctx, journal, previous.catalog);
  closeJournal(ctx);
  if (failure === null && ctx.signal.aborted) {
    failure = new Error("interrupted");
  }
  if (failure !== null) {
    throw failure;
  }
  const verdict = overallVerdict({ normal, marker });
  const summary = (/** @type {typeof normal} */ path) =>
    path === null
      ? null
      : {
          run: path.run,
          verdict: path.verdict,
          failed: path.failed,
          incomplete: path.incomplete,
          invocations: path.n,
          largest: path.largest,
          steps: path.steps.map(({ ordinal, phase, name, cpuTime, wallTime }) => ({
            ordinal,
            phase,
            name,
            cpuTime,
            wallTime,
          })),
          elapsedMs: path.elapsedMs,
        };
  const record = {
    kind: recordKind(ctx),
    scale: baseline.seed.scale,
    commit,
    digest,
    range: range.map((m) => m.name),
    previousTag: previous.tag,
    baseline: baselineKey(baseline),
    deployedVersion: versionId,
    cpu_ms: ctx.ship.cpuMs,
    F,
    S: screenThreshold(ctx.ship.cpuMs),
    verdict,
    paths: { normal: summary(normal), marker: summary(marker) },
    markerSkipped,
    foreignKeyCheck: declared ? "skipped" : "store",
    acceptedEmpty: coverage.accepted,
    dispatchRun: options.dispatchRun ?? null,
    measuredAt: new Date(ctx.now()).toISOString(),
  };
  if (synthetic === undefined && !qualificationOnly) {
    writeDurable(resultFile(ctx.root, digest), record);
  }
  ctx.log(`verdict ${verdict}; inputs ${digest}`);
  return record;
}

/**
 * Whether a passing record for these inputs exists, from git and the state directory only (D5), read under the lock:
 * the kept Store's release records at RELEASE_SCALE only (a qualification's never).
 * @param {Ctx} ctx
 * @param {{ ref: string, digest: string }} options
 * @returns {{ ok: true, previousTag: string } | { ok: false, why: string }}
 */
export function verify(ctx, { ref, digest }) {
  if (ctx.target !== null) {
    return { ok: false, why: "verify reads the kept Store's release records, never a qualification's" };
  }
  try {
    takeLock(ctx.root, ctx.pid, ctx.isAlive);
  } catch (error) {
    return {
      ok: false,
      why: `the state directory is in use: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  try {
    return verifyLocked(ctx, { ref, digest });
  } finally {
    releaseLock(ctx.root, ctx.pid, ctx.isAlive);
  }
}

/**
 * @param {Ctx} ctx
 * @param {{ ref: string, digest: string }} options
 * @returns {{ ok: true, previousTag: string } | { ok: false, why: string }}
 */
function verifyLocked(ctx, { ref, digest }) {
  if (readJournal(ctx) !== null) {
    return { ok: false, why: "a journal is pending: run any command but status to recover it" };
  }
  const commit = git(ctx.repo, ["rev-parse", `${ref}^{commit}`]);
  const record = /** @type {{ kind?: string, scale?: number, commit: string, digest: string, verdict: string,
    previousTag: string, baseline: BaselineKey,
    paths: { normal: { verdict: string } | null, marker: { verdict: string } | null } } | null} */ (
    readJson(resultFile(ctx.root, digest))
  );
  const actual = inputDigest(ctx.repo, commit);
  if (actual !== digest) {
    /** @type {string[]} */
    let paths = [];
    try {
      paths = record === null ? [] : differingInputs(ctx.repo, record.commit, commit);
    } catch {
      paths = [`the record's commit ${record?.commit ?? ""} is not in this repository`];
    }
    return {
      ok: false,
      why: `the inputs of ${ref} (${actual}) are not ${digest}${paths.length > 0 ? `: ${paths.join(", ")}` : ""}`,
    };
  }
  if (record === null) {
    return { ok: false, why: `no record of a measure of ${digest}` };
  }
  if (record.digest !== digest) {
    return { ok: false, why: `the record filed under ${digest} is of ${record.digest}` };
  }
  const kind = recordKind(ctx);
  if (record.kind !== kind || (kind === "release" && record.scale !== RELEASE_SCALE)) {
    return {
      ok: false,
      why:
        `the record is a ${String(record.kind)} measure at scale ${String(record.scale)}, not a ${kind} one` +
        (kind === "release" ? ` at ${RELEASE_SCALE}` : ""),
    };
  }
  if (record.verdict !== "pass" || record.paths.normal?.verdict !== "pass" || record.paths.marker?.verdict !== "pass") {
    return { ok: false, why: `the measure of ${digest} did not pass both paths (${record.verdict})` };
  }
  const previous = previousTag(releaseTags(ctx.repo, ctx.mainRef), catalogAt(ctx.repo, commit));
  if (previous?.tag !== record.previousTag) {
    return {
      ok: false,
      why: `the record was measured after ${record.previousTag}, ${ref} comes after ${String(previous?.tag)}`,
    };
  }
  const baseline = readBaseline(ctx);
  if (baseline === null || JSON.stringify(baselineKey(baseline)) !== JSON.stringify(record.baseline)) {
    return { ok: false, why: "the record was measured on another baseline (a reseed or a promote since)" };
  }
  return { ok: true, previousTag: record.previousTag };
}

/**
 * Prepares and seeds a Store (seed and reseed) from its journal, resuming where it stopped (A3). Its phases:
 *   checking   the Store has not been sent a prepare: one that is not empty stops for the owner (`stopped`), and stays
 *              stopped on every later command until the owner resolves it;
 *   preparing  a prepare may have been sent: a Store that is not empty is a prepare cut short, abandoned for a fresh,
 *              unpublished name that is checked in turn;
 *   seeding    the plan is pinned: the seed resumes on the same Store from its progress index.
 * @param {Ctx} ctx
 * @param {SeedJournal} journal
 */
async function seedStore(ctx, journal) {
  for (;;) {
    if (journal.phase === "stopped") {
      throw new Error(`the Store ${journal.store} was not empty before its first prepare: stop for the owner`);
    }
    if (journal.phase === "seeding") {
      break;
    }
    const probe = await probeOf(ctx, journal.store);
    if (!probe.empty && journal.phase === "checking") {
      journal.phase = "stopped";
      saveJournal(ctx, journal);
      continue;
    }
    if (!probe.empty) {
      // A prepare cut short: abandoned, and restarted in a fresh name, so that prepare's precondition holds (A3).
      journal.abandoned.push(journal.store);
      journal.store = `kept-${ctx.random().slice(0, 12)}`;
      journal.phase = "checking";
      await openJournal(ctx, journal);
      ctx.log(`an interrupted prepare is abandoned; preparing ${journal.store}`);
      continue;
    }
    requireBuildCarries(probe, journal.catalog);
    journal.phase = "preparing";
    saveJournal(ctx, journal);
    await fenced(ctx, journal, "prepare", [journal.catalog.length, journal.catalog]);
    crashPoint(ctx, "prepared");
    const plan = /** @type {{ digest: string, total: number }} */ (
      await fenced(ctx, journal, "seedPlan", [journal.scale])
    );
    journal.plan = plan.digest;
    journal.total = plan.total;
    journal.phase = "seeding";
    saveJournal(ctx, journal);
  }
  const plan = /** @type {{ digest: string, total: number }} */ (
    await fenced(ctx, journal, "seedPlan", [journal.scale])
  );
  if (plan.digest !== journal.plan || journal.total === undefined) {
    throw new Error(
      `the Store's seed plan ${plan.digest} is not the journaled ${String(journal.plan)}: stop for the owner`,
    );
  }
  const from = (await probeOf(ctx, journal.store)).seedNext ?? 0;
  for (let i = from; i < journal.total; i += 1) {
    const done = /** @type {{ rowsWritten: number, skipped: boolean }} */ (
      await fenced(ctx, journal, "seed", [i, journal.plan])
    );
    ctx.log(`seed ${i + 1}/${journal.total}: ${done.rowsWritten} rows${done.skipped ? " (done already)" : ""}`);
    crashPoint(ctx, `seeded-${i}`);
  }
  const identity = /** @type {SeedIdentity} */ (
    await fenced(ctx, journal, "seedFinish", [journal.seedId, journal.tag])
  );
  const after = await probeOf(ctx, journal.store);
  const problems = finalStateProblems(after, journal.catalog);
  if (JSON.stringify(after.seed) !== JSON.stringify(identity) || identity.id !== journal.seedId) {
    problems.push("the seed identity was not read back");
  }
  if (problems.length > 0) {
    throw new Error(`the seeded Store has ${problems.join("; ")}; the journal stays pending`);
  }
  /** @type {Baseline} */
  const baseline = {
    store: journal.store,
    seed: identity,
    ledger: journal.catalog,
    tag: journal.tag,
    verifiedAt: new Date(ctx.now()).toISOString(),
  };
  writeDurable(baselineFile(ctx.root), baseline);
  closeJournal(ctx);
  ctx.log(
    `seeded ${journal.store} at ${journal.tag}, scale ${journal.scale}: ${identity.rowsWritten} rows, seed ` +
      `${identity.id}${journal.abandoned.length > 0 ? `; abandoned Stores: ${journal.abandoned.join(", ")}` : ""}`,
  );
  return baseline;
}

/**
 * @param {Ctx} ctx
 * @param {{ tag: string, scale: number, reseed: boolean, approved?: number | null }} options
 */
export async function seed(ctx, { tag, scale, reseed, approved }) {
  const existing = readBaseline(ctx);
  const finished = ctx.recovered;
  if (
    existing !== null &&
    finished !== undefined &&
    finished.op === (reseed ? "reseed" : "seed") &&
    finished.tag === tag &&
    finished.scale === scale
  ) {
    const now = catalogAt(ctx.repo, tag);
    if (!sameCatalog(now, finished.catalog)) {
      throw new Error(
        `recovery finished the interrupted ${finished.op} at ${tag} with its journaled catalog (` +
          `${finished.catalog.length} files), but ${tag} now names another (${now.length} files): the Store holds ` +
          "the journaled one",
      );
    }
    ctx.log(`the interrupted ${finished.op} at ${tag}, scale ${scale}, was finished by recovery`);
    return existing;
  }
  if (!reseed && existing !== null) {
    throw new Error("the Store is seeded already: a reseed is the owner's decision (reseed)");
  }
  if (reseed && existing === null) {
    throw new Error("nothing to reseed: seed first");
  }
  if (!(scale > 0 && scale <= RELEASE_SCALE)) {
    throw new Error(`the scale is not in (0, ${RELEASE_SCALE}]: the owner refused a larger Store`);
  }
  requireReleaseScale(ctx, scale);
  const catalog = catalogAt(ctx.repo, tag);
  chargeSpend(ctx.root, {
    op: `${reseed ? "reseed" : "seed"} ${tag}`,
    estimate: Math.round(SEED_ESTIMATE_ROWS * (scale / 0.1)),
    approved: approved ?? null,
    // The first seed of the kept Store is the owner's approval; a qualification's only when `qualify create` made it.
    exempt: ctx.target === null ? !reseed : createdQualification(ctx),
    now: ctx.now(),
  });
  await deploy(ctx);
  /** @type {SeedJournal} */
  const journal = {
    op: reseed ? "reseed" : "seed",
    pid: ctx.pid,
    phase: "checking",
    startedAt: ctx.now(),
    store: reseed ? `kept-${ctx.random().slice(0, 12)}` : KEPT_STORE,
    fence: newFence(ctx),
    tag,
    scale,
    catalog,
    seedId: ctx.random(),
    abandoned: [],
  };
  await openJournal(ctx, journal);
  return seedStore(ctx, journal);
}

/**
 * Finishes a promote whose Store is at the target and clean: a latch left is removed, the baseline moves on.
 * @param {Ctx} ctx
 * @param {PromoteJournal} journal
 */
async function finalizePromote(ctx, journal) {
  const probe = await probeOf(ctx, journal.store);
  if (probe.latch !== null && probe.marker === null && probe.alarm === null && probe.hold === null) {
    await fenced(ctx, journal, "disarm", []);
  }
  const after = await probeOf(ctx, journal.store);
  const problems = finalStateProblems(after, journal.target);
  const baseline = readBaseline(ctx);
  if (baseline === null || JSON.stringify(after.seed) !== JSON.stringify(baseline.seed)) {
    problems.push("the seed identity is not the baseline's");
  }
  if (baseline === null || problems.length > 0) {
    throw new Error(`incident: the promoted Store has ${problems.join("; ")}; the journal stays pending`);
  }
  writeDurable(baselineFile(ctx.root), {
    ...baseline,
    ledger: journal.target,
    tag: journal.tag,
    verifiedAt: new Date(ctx.now()).toISOString(),
  });
  closeJournal(ctx);
  ctx.log(`promoted ${journal.store} to ${journal.tag}`);
}

/**
 * A promote's recovery (A1), each decision on the state read when it is made. "retry" closes the journal with the Store
 * at the previous catalog, clean: the promote can run again.
 * @param {Ctx} ctx
 * @param {PromoteJournal} journal
 * @returns {Promise<"done" | "retry">}
 */
async function recoverPromote(ctx, journal) {
  const incident = (/** @type {string} */ why) =>
    new Error(
      `incident: ${why}; the journal stays pending (${journalFile(ctx.root)}); the owner decides (a restore to ` +
        "the journaled bookmark, or a fix release)",
    );
  let state = await probeOf(ctx, journal.store);
  if (state.hold !== null) {
    throw incident(`the Store holds (${state.hold})`);
  }
  if (sameCatalog(state.ledger, journal.target)) {
    const until = ctx.now() + ctx.timings.promoteWaitMs;
    while (!markerEnded(state)) {
      if (ctx.now() >= until) {
        throw incident("the promoted chain did not finish in time");
      }
      await ctx.sleep(ctx.timings.pollMs);
      state = await probeOf(ctx, journal.store);
      if (state.hold !== null) {
        throw incident(`the Store holds (${state.hold})`);
      }
    }
    await finalizePromote(ctx, journal);
    return "done";
  }
  if (!sameCatalog(state.ledger, journal.previous)) {
    throw incident("the ledger is neither the previous tag's catalog nor the target's");
  }
  if (markerEnded(state) && state.latch === null) {
    // Fenced already (recover): a `start` still in flight is refused, and one that arrived before shows as a latch.
    closeJournal(ctx);
    return "retry";
  }
  // Read again right before rolling back: the chain may have finished, or held, since.
  state = await probeOf(ctx, journal.store);
  if (state.hold !== null) {
    throw incident(`the Store holds (${state.hold})`);
  }
  if (!sameCatalog(state.ledger, journal.previous)) {
    return recoverPromote(ctx, journal);
  }
  if (journal.bookmark === undefined) {
    throw incident("the Store is armed but no bookmark was journaled");
  }
  try {
    // The harness decides again as it restores: it refuses when the Store holds or the ledger moved meanwhile.
    await restoreVerified(ctx, journal, journal.previous, { ledgerCount: journal.previous.length });
  } catch (error) {
    if (error instanceof RestoreRefused) {
      ctx.log(`the rollback was refused (${JSON.stringify(error.state)}): deciding again`);
      return recoverPromote(ctx, journal);
    }
    throw error;
  }
  closeJournal(ctx);
  return "retry";
}

/**
 * @param {Ctx} ctx
 * @param {{ tag: string, approved?: number | null }} options
 */
export async function promote(ctx, { tag, approved }) {
  const baseline = readBaseline(ctx);
  if (baseline === null) {
    throw new Error("no verified baseline: seed the Store first");
  }
  const tags = releaseTags(ctx.repo, ctx.mainRef);
  const index = tags.findIndex((t) => t.tag === tag);
  const entry = tags[index];
  if (entry === undefined) {
    throw new Error(`${tag} is not a release tag on ${ctx.mainRef}'s history`);
  }
  const before = tags[index + 1];
  if (before !== undefined && sameCatalog(before.catalog, entry.catalog)) {
    ctx.log(`${tag} adds no migration: nothing to promote`);
    return null;
  }
  if (sameCatalog(baseline.ledger, entry.catalog)) {
    ctx.log(`the Store is at ${tag} already`);
    return null;
  }
  const previous = previousTag(tags, entry.catalog);
  if (previous === null) {
    throw new Error(`no release tag before ${tag} has a catalog it extends`);
  }
  // What is deployed is the checkout: its inputs must be the tag's, as for a measure.
  requireCheckoutOf(ctx, git(ctx.repo, ["rev-parse", `${tag}^{commit}`]));
  const digest = inputDigest(ctx.repo, tag);
  const record = /** @type {{ verdict: string, baseline: BaselineKey, digest: string, kind?: string } | null} */ (
    readJson(resultFile(ctx.root, digest))
  );
  if (record === null || record.verdict !== "pass" || record.digest !== digest || record.kind !== recordKind(ctx)) {
    throw new Error(`no passing measure of ${tag}'s inputs (${digest}): measure --ref ${tag} first`);
  }
  if (JSON.stringify(record.baseline) !== JSON.stringify(baselineKey(baseline))) {
    throw new Error(`the measure of ${tag} ran on another baseline: measure it again`);
  }
  const range = entry.catalog.slice(previous.catalog.length);
  await deploy(ctx);
  const names = [
    ...namedIdentifiers(
      migrationTexts(
        ctx.repo,
        tag,
        range.map((m) => m.name),
      ),
    ),
  ];
  const probe = await probeOf(ctx, baseline.store, names);
  requireLedger(probe.ledger, previous, tags);
  requireAtRest(probe, baseline);
  requireBuildCarries(probe, entry.catalog);
  chargeSpend(ctx.root, {
    op: `promote ${tag}`,
    estimate: rangeEstimate(probe.tables),
    approved: approved ?? null,
    exempt: createdQualification(ctx),
    now: ctx.now(),
  });
  /** @type {PromoteJournal} */
  const journal = {
    op: "promote",
    pid: ctx.pid,
    phase: "started",
    startedAt: ctx.now(),
    store: baseline.store,
    fence: newFence(ctx),
    tag,
    target: entry.catalog,
    previous: previous.catalog,
  };
  await openJournal(ctx, journal);
  journal.run = ctx.random();
  await journalBookmark(ctx, journal, "armed");
  const started = ctx.now();
  await fenced(ctx, journal, "start", [journal.run, "normal", entry.catalog.length]);
  crashPoint(ctx, "promote-armed");
  const polled = await pollChain(ctx, baseline.store, journal.run, normalEnded(entry.catalog), ctx.timings.chainMs);
  crashPoint(ctx, "promote-ended");
  if (polled.reason === "rejected") {
    throw new Error(
      `incident: the promote's chain ended by rejected (a platform retry at ordinal ${polled.state.rejected}); the ` +
        `journal stays pending (${journalFile(ctx.root)}); the next command's recovery decides on the Store's state`,
    );
  }
  if (polled.reason !== "ended") {
    throw new Error(
      `incident: the promote's chain ended by ${polled.reason}; the journal stays pending ` +
        `(${journalFile(ctx.root)}); the owner decides (a restore to the journaled bookmark, or a fix release)`,
    );
  }
  await fenced(ctx, journal, "disarm", []);
  const after = await stateOf(ctx, baseline.store, journal.run);
  // A retry the harness rejected between the last poll and the disarm.
  if (after.rejected !== null) {
    throw new Error(
      `incident: the promote's chain ended by rejected (a platform retry at ordinal ${after.rejected}); the journal ` +
        `stays pending (${journalFile(ctx.root)}); the next command's recovery decides on the Store's state`,
    );
  }
  const n = after.n ?? 0;
  const rows = await ctx.cloud.events(started - WINDOW_SLACK_MS);
  const window = { run: journal.run, ...pathWindow(started, ctx.now()), versionId: null, objectId: null };
  const ours = bindTraces(rows, window).ours;
  for (const row of ours) {
    ctx.log(
      `  ${JSON.stringify(row.logs.slice(1).map((e) => e["step"] ?? e["event"]))}: ${JSON.stringify(row.cpuTime)} ms CPU`,
    );
  }
  ctx.log(`${n} invocations; ${ours.length} traces collected (printed, not judged)`);
  await finalizePromote(ctx, journal);
  return { tag, invocations: n };
}

/**
 * Resolves a pending journal before the command runs (D4, A1, A3).
 * @param {Ctx} ctx
 * @returns {Promise<"none" | "closed" | "retry" | "done">}
 */
async function recover(ctx) {
  const journal = readJournal(ctx);
  if (journal === null) {
    return "none";
  }
  if (journal.pid !== ctx.pid && ctx.isAlive(journal.pid)) {
    throw new Error(`the journal's operation still runs (pid ${journal.pid})`);
  }
  ctx.log(
    `recovering a pending ${journal.op} (phase ${journal.phase}, started ${new Date(journal.startedAt).toISOString()})`,
  );
  journal.pid = ctx.pid;
  // A new operation id, fenced in the Store before anything is read or restored (A8): every call still in flight from
  // the dead operation is refused from here on. A seed stopped for the owner is left as it is.
  journal.fence = newFence(ctx, journal);
  saveJournal(ctx, journal);
  if (journal.phase !== "stopped") {
    await fence(ctx, journal);
  }
  switch (journal.op) {
    case "seed":
    case "reseed":
      await seedStore(ctx, journal);
      return "done";
    case "measure":
      if (journal.bookmark !== undefined) {
        await restoreVerified(ctx, journal, journal.previous.catalog);
      }
      closeJournal(ctx);
      return "closed";
    case "promote":
      return recoverPromote(ctx, journal);
  }
}

/**
 * The state directory, without recovering anything.
 * @param {Ctx} ctx
 */
export function status(ctx) {
  const journal = readJournal(ctx);
  const baseline = readBaseline(ctx);
  const spend = /** @type {Record<string, { rows: number }>} */ (readJson(join(ctx.root, "spend.json")) ?? {});
  const monthRows = spend[new Date(ctx.now()).toISOString().slice(0, 7)]?.rows ?? 0;
  if (journal === null) {
    ctx.log("no operation pending");
  } else {
    const days = (ctx.now() - journal.startedAt) / 86_400_000;
    ctx.log(
      `pending: ${journal.op}, phase ${journal.phase}, pid ${journal.pid}, ${days.toFixed(1)} days old` +
        (days > 25 ? " (point-in-time recovery keeps 30 days: recover it now)" : ""),
    );
  }
  ctx.log(
    baseline === null
      ? "no verified baseline"
      : `baseline: ${baseline.store} at ${baseline.tag}, seed ${baseline.seed.id} (scale ${baseline.seed.scale}), ` +
          `verified ${baseline.verifiedAt}`,
  );
  ctx.log(`harness writes this month (estimated): ${monthRows} rows`);
  return { journal, baseline, monthRows };
}

/**
 * Q4: charge the range (A6), arm, let the chain apply a file (the build carries at least one past the Store's ledger),
 * restore; it passes only when a file was seen applied before the restore and the restore verified. Then no alarm trace
 * for TIMINGS.lateMs, and one bookmark by time.
 * @param {Ctx} ctx
 * @param {number | null} approved
 */
async function restoreCheck(ctx, approved) {
  const baseline = readBaseline(ctx);
  if (baseline === null || ctx.target === null) {
    throw new Error("restore-check runs on a seeded qualification Worker");
  }
  await deploy(ctx);
  const catalog = (await probeOf(ctx, baseline.store)).catalog;
  const pending = catalog.slice(baseline.ledger.length).map((m) => m.name);
  if (pending.length === 0) {
    throw new Error("the build carries no file past the Store's ledger");
  }
  const names = [...namedIdentifiers(migrationTexts(ctx.repo, "HEAD", pending))];
  const probe = await probeOf(ctx, baseline.store, names);
  requireAtRest(probe, baseline);
  chargeSpend(ctx.root, {
    op: "restore-check",
    estimate: rangeEstimate(probe.tables),
    approved: approved ?? null,
    exempt: createdQualification(ctx),
    now: ctx.now(),
  });
  /** @type {MeasureJournal} */
  const journal = {
    op: "measure",
    pid: ctx.pid,
    phase: "started",
    startedAt: ctx.now(),
    store: baseline.store,
    fence: newFence(ctx),
    commit: "",
    digest: "",
    previous: { tag: baseline.tag, catalog: baseline.ledger },
    runs: {},
  };
  await openJournal(ctx, journal);
  await journalBookmark(ctx, journal, "bookmarked");
  const at = /** @type {number} */ (journal.bookmarkTime);
  const bookmark = /** @type {string} */ (journal.bookmark);
  const run = ctx.random();
  await fenced(ctx, journal, "start", [run, "normal", probe.catalog.length]);
  const applied = (/** @type {State} */ s) => s.ledgerCount > baseline.ledger.length;
  const polled = await pollChain(ctx, baseline.store, run, applied, ctx.timings.chainMs);
  const restoredAt = ctx.now();
  await restoreVerified(ctx, journal, baseline.ledger);
  closeJournal(ctx);
  // Whether a file was applied is the Store's own state: a poll may report a rejected retry after an apply.
  if (!applied(polled.state)) {
    throw new Error(`restore-check: no file was seen applied before the restore (the chain ended by ${polled.reason})`);
  }
  ctx.log(`watching for alarm traces for ${ctx.timings.lateMs / 1000} s`);
  await ctx.sleep(ctx.timings.lateMs);
  const late = (await ctx.cloud.events(restoredAt + 1)).filter((row) => (row.eventTimestamp ?? 0) > restoredAt);
  ctx.log(`${late.length} alarm traces after the restore${late.length > 0 ? `: ${JSON.stringify(late)}` : ""}`);
  const byTime = /** @type {{ bookmark: string }} */ (await ctx.cloud.call(baseline.store, "bookmarkAt", [at]));
  ctx.log(`getBookmarkForTime(${at}) answered ${byTime.bookmark}; the exact bookmark was ${bookmark}`);
  return { late: late.length };
}

/**
 * The context of a command.
 * @param {{ repo: string, root: string, target: string | null, cloud: Cloud, ship: import("./cloud.mjs").Shipped,
 *   log?: (line: string) => void, mainRef?: string }} options
 * @returns {Ctx}
 */
export function makeContext({ repo, root, target, cloud, ship, log, mainRef }) {
  const dir = target === null ? root : join(root, "qual", target);
  const token = benchToken(dir);
  return {
    repo,
    mainRef: mainRef ?? "origin/main",
    root: dir,
    target,
    names: namesFor(target),
    cloud,
    ship,
    log: log ?? ((line) => console.log(`bench-cpu: ${line}`)),
    now: () => Date.now(),
    clock: monotonicNow,
    timer: (ms, signal) => delay(ms, undefined, { signal }),
    sleep: (ms) => delay(ms),
    pid: process.pid,
    isAlive: alive,
    random: () => randomBytes(16).toString("hex"),
    signal: { aborted: false },
    timings: { ...TIMINGS },
    owner: ownerOfToken(token),
  };
}

/**
 * The owner value a state directory's Workers carry (BENCH_OWNER): from its token.
 * @param {string} token
 */
const ownerOfToken = (token) => createHash("sha256").update(token).digest("hex").slice(0, 32);

/**
 * Runs one command under the lock, without recovering a pending journal: the deletions, which must not be blocked by
 * (or replay) the operation they end.
 * @template T
 * @param {Ctx} ctx
 * @param {(ctx: Ctx) => Promise<T>} body
 * @returns {Promise<T>}
 */
async function lockedOnly(ctx, body) {
  takeLock(ctx.root, ctx.pid, ctx.isAlive);
  try {
    return await body(ctx);
  } finally {
    releaseLock(ctx.root, ctx.pid, ctx.isAlive);
  }
}

/**
 * `--approved-writes`: a whole number of rows, or none.
 * @param {string | undefined} value
 * @returns {number | null}
 */
export function approvedWrites(value) {
  if (value === undefined) {
    return null;
  }
  const rows = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(rows)) {
    throw new Error(`--approved-writes is a whole number of rows, not ${JSON.stringify(value)}`);
  }
  return rows;
}

/**
 * Runs one command under the lock, after recovery. A crash leaves the lock as a killed process would.
 * @template T
 * @param {Ctx} ctx
 * @param {(ctx: Ctx) => Promise<T>} body
 * @returns {Promise<T>}
 */
export async function locked(ctx, body) {
  takeLock(ctx.root, ctx.pid, ctx.isAlive);
  let crashed = false;
  try {
    const pending = readJournal(ctx);
    const recovered = await recover(ctx);
    if (recovered === "retry") {
      ctx.log("the interrupted promote can be run again");
    }
    // The command learns which operation recovery finished: it may be the very one asked for.
    return await body(recovered === "done" && pending !== null ? { ...ctx, recovered: pending } : ctx);
  } catch (error) {
    crashed = error instanceof Crash;
    throw error;
  } finally {
    if (!crashed) {
      releaseLock(ctx.root, ctx.pid, ctx.isAlive);
    }
  }
}

/**
 * Deletes the context's Workers and, once both are confirmed gone, a qualification's state directory.
 * @param {Ctx} ctx
 */
async function removeWorkers(ctx) {
  /** @type {string[]} */
  const gone = [];
  for (const name of [ctx.names.harness, ctx.names.tail]) {
    if (await ctx.cloud.remove(name, ctx.owner)) {
      gone.push(name);
      ctx.log(`${name}: deleted`);
    } else {
      ctx.log(`${name}: not confirmed gone; run cleanup again`);
    }
  }
  if (gone.length === 2 && ctx.target !== null) {
    rmSync(ctx.root, { recursive: true, force: true });
  }
  return { gone };
}

/**
 * @param {string | undefined} value
 * @param {string} flag
 */
function required(value, flag) {
  if (value === undefined || value === "") {
    throw new Error(`${flag} is required`);
  }
  return value;
}

const OPTIONS = /** @type {const} */ ({
  tag: { type: "string" },
  scale: { type: "string" },
  ref: { type: "string" },
  digest: { type: "string" },
  target: { type: "string" },
  "accept-empty": { type: "string", multiple: true },
  "dispatch-run": { type: "string" },
  synthetic: { type: "string" },
  fault: { type: "string" },
  "drop-unidentified": { type: "boolean" },
  "approved-writes": { type: "string" },
  confirm: { type: "string" },
});

/**
 * The command line. `deps` replaces the cloud, the state directory, the repository and the shipped config (tests).
 * @param {string[]} argv
 * @param {{ cloud?: (dir: string) => Cloud, root?: string, repo?: string, mainRef?: string,
 *   ship?: import("./cloud.mjs").Shipped, log?: (line: string) => void, context?: Partial<Ctx> }} [deps]
 */
export async function main(argv, deps = {}) {
  const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true });
  const [command, sub] = positionals;
  const repo = deps.repo ?? git(packageRoot, ["rev-parse", "--show-toplevel"]);
  if (command === "selfcheck") {
    return selfcheck(repo);
  }
  const root = deps.root ?? stateRoot(process.env);
  const ship = deps.ship ?? (await shipped());
  const tmp = join(packageRoot, ".wrangler", "tmp");
  const cloudFor =
    deps.cloud ??
    ((/** @type {string} */ dir) => {
      const token = benchToken(dir);
      // A qualification's state directory is qual/<its Worker's name>.
      const names = namesFor(dir === root ? null : basename(dir));
      return wranglerCloud({ state: dir, token, tmp, owner: ownerOfToken(token), names });
    });
  const contextFor = (/** @type {string | null} */ target) => ({
    ...makeContext({
      repo,
      root,
      target,
      ship,
      cloud: cloudFor(target === null ? root : join(root, "qual", target)),
      ...(deps.log === undefined ? {} : { log: deps.log }),
      ...(deps.mainRef === undefined ? {} : { mainRef: deps.mainRef }),
    }),
    ...deps.context,
  });
  let target = values.target ?? null;
  if (command === "qualify" && sub === "create") {
    target = `kopje-bench-cpu-qual-${randomBytes(4).toString("hex")}`;
  }
  if (target !== null && !QUALIFICATION.test(target)) {
    throw new Error(`${target} is not a qualification Worker's name`);
  }
  const ctx = contextFor(target);
  const approved = approvedWrites(values["approved-writes"]);
  const onSignal = () => {
    ctx.signal.aborted = true;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    switch (command) {
      case "status":
        return status(ctx);
      case "unlock": {
        const done = unlock(ctx.root, ctx.isAlive);
        ctx.log(`unlock: ${done}`);
        return done;
      }
      case "verify": {
        const result = verify(ctx, { ref: required(values.ref, "--ref"), digest: required(values.digest, "--digest") });
        if (!result.ok) {
          throw new Error(`verify: ${result.why}`);
        }
        ctx.log(`verify: ${String(values.digest)} passed both paths after ${result.previousTag}`);
        return result;
      }
      case "seed":
      case "reseed": {
        const options = {
          tag: required(values.tag, "--tag"),
          scale: Number(required(values.scale, "--scale")),
          reseed: command === "reseed",
          approved,
        };
        return await locked(ctx, (c) => seed(c, options));
      }
      case "measure": {
        const synthetic =
          values.synthetic === undefined
            ? undefined
            : values.synthetic === "q8"
              ? Q8_SQL
              : readFileSync(resolve(values.synthetic), "utf8");
        const options = {
          ref: required(values.ref, "--ref"),
          acceptEmpty: values["accept-empty"] ?? [],
          synthetic,
          fault: values.fault,
          dispatchRun: values["dispatch-run"],
          approved,
          dropUnidentified: values["drop-unidentified"] ?? false,
        };
        const record = await locked(ctx, (c) => measure(c, options));
        // Restored and recorded already: the exit status carries the verdict.
        if (record.verdict !== "pass") {
          throw new Error(`measure: the verdict is ${record.verdict}`);
        }
        return record;
      }
      case "promote": {
        const tag = required(values.tag, "--tag");
        return await locked(ctx, (c) => promote(c, { tag, approved }));
      }
      case "qualify":
        if (sub === "create") {
          writeDurable(join(ctx.root, "created.json"), { target, createdAt: new Date(ctx.now()).toISOString() });
          ctx.log(
            `qualification Worker ${String(target)}: run seed, measure and promote with --target ${String(target)}`,
          );
          return { target };
        }
        if (sub === "restore-check") {
          return await locked(ctx, (c) => restoreCheck(c, approved));
        }
        if (sub === "delete") {
          if (ctx.target === null) {
            throw new Error("qualify delete needs --target <a qualification Worker>");
          }
          return await lockedOnly(ctx, removeWorkers);
        }
        throw new Error("qualify create | restore-check | delete");
      case "cleanup": {
        /** @type {string[]} */
        let left = [];
        try {
          left = readdirSync(join(root, "qual")).filter((name) => QUALIFICATION.test(name));
        } catch {
          // None.
        }
        for (const name of left) {
          await lockedOnly(contextFor(name), removeWorkers);
        }
        return { removed: left };
      }
      case "retire":
        if (target !== null || values.confirm !== KEPT_NAMES.harness) {
          throw new Error(`retire deletes the kept Workers and their Store: --confirm ${KEPT_NAMES.harness}`);
        }
        return await lockedOnly(ctx, async (c) => {
          // The records of a Store about to go no longer verify, whatever the deletion's outcome.
          removeDurable(baselineFile(c.root));
          const removed = await removeWorkers(c);
          if (removed.gone.length === 2) {
            // Nothing is left to recover or to call: an operation cut short goes with its Store, and seed starts anew.
            removeDurable(journalFile(c.root));
            removeDurable(join(c.root, "workers.json"));
          }
          return removed;
        });
      default:
        throw new Error(
          "a command: seed, reseed, measure, verify, promote, status, qualify, cleanup, retire, selfcheck",
        );
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await ctx.cloud.close?.();
  }
}

/**
 * The local self-check (D11 PR2): under `wrangler dev`, a seed at 0.001 at main's newest tag; a measure of HEAD's
 * range (chain, oracle, ordinals); a measure cut after arming its normal path, with its lock and journal left as a
 * killed process leaves them, `status` and a refused `verify`; then the next measure, which recovers first; `verify`.
 * @param {string} repo
 */
async function selfcheck(repo) {
  const base = join(packageRoot, ".wrangler", "tmp", "bench-cpu-selfcheck");
  rmSync(base, { recursive: true, force: true });
  const root = join(base, "state");
  const log = (/** @type {string} */ line) => console.log(`selfcheck: ${line}`);
  const ship = { ...(await shipped()), local: true };
  const cloud = localCloud({ dir: join(base, "dev"), token: benchToken(root), log });
  const ctx = makeContext({ repo, root, target: null, cloud, ship, log });
  const seedTag = git(repo, ["describe", "--tags", "--abbrev=0", "--match", "kopje-v*", ctx.mainRef]);
  const started = Date.now();
  try {
    await locked(ctx, (c) => seed(c, { tag: seedTag, scale: 0.001, reseed: false }));
    log(`seeded at ${seedTag} in ${Math.round((Date.now() - started) / 1000)} s`);
    const first = await locked(ctx, (c) => measure(c, { ref: "HEAD" }));
    log(`first measure: ${first.verdict}`);
    const dead = exitedPid();
    const crashing = {
      ...ctx,
      crash: (/** @type {string} */ point) => {
        if (point === "armed-normal") {
          throw new Crash(point);
        }
      },
    };
    try {
      await locked(crashing, (c) => measure(c, { ref: "HEAD" }));
      throw new Error("the crash point was not reached");
    } catch (error) {
      if (!(error instanceof Crash)) {
        throw error;
      }
    }
    for (const file of ["lock", "journal.json"]) {
      writeDurable(join(root, file), { .../** @type {object} */ (readJson(join(root, file))), pid: dead });
    }
    log("crashed after arming the normal path; the lock and the journal name an exited process");
    status(ctx);
    // The lock is never taken over: the next command is refused until the owner runs unlock.
    let refused = "";
    try {
      await locked(ctx, (c) => measure(c, { ref: "HEAD" }));
    } catch (error) {
      refused = String(error);
    }
    log(`a measure while the lock is left: ${refused === "" ? "ran (wrong)" : `refused (${refused})`}`);
    log(`unlock: ${unlock(root, alive)}`);
    const blocked = verify(ctx, { ref: "HEAD", digest: first.digest });
    log(`verify while the journal is pending: ${blocked.ok ? "passed (wrong)" : `refused (${blocked.why})`}`);
    const second = await locked(ctx, (c) => measure(c, { ref: "HEAD" }));
    log(`after the recovery, the second measure: ${second.verdict}`);
    const verified = verify(ctx, { ref: "HEAD", digest: second.digest });
    log(`verify: ${verified.ok ? "passed" : `refused (${verified.why})`}`);
    log(`done in ${Math.round((Date.now() - started) / 1000)} s`);
    const result = {
      first: first.verdict,
      second: second.verdict,
      verified: verified.ok,
      blocked: !blocked.ok,
      lockLeft: refused.includes("has exited"),
    };
    const expected = { first: "pass", second: "pass", verified: true, blocked: true, lockLeft: true };
    if (JSON.stringify(result) !== JSON.stringify(expected)) {
      throw new Error(`the self-check expected ${JSON.stringify(expected)}, got ${JSON.stringify(result)}`);
    }
    return result;
  } finally {
    await cloud.close?.();
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    () => process.exit(0),
    (/** @type {unknown} */ error) => {
      console.error(`bench-cpu: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    },
  );
}

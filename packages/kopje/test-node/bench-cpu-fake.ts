import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { Cloud, Configs } from "../bench/migration-cpu/cloud.mjs";
import { expectedInvocations, type Invocation, type TraceRow } from "../bench/migration-cpu/evaluate.mjs";
import { catalogAt } from "../bench/migration-cpu/git.mjs";

// A stand-in for the release screen's Workers (test-node/bench-cpu-run.test.ts): a Store that answers the harness's
// RPCs and runs an armed chain one invocation per `state` poll, as the oracle says the kernel does, leaving a trace of
// each; a bookmark snapshots it, and a restore brings the snapshot back on the next call, as the object's restart
// would. Hooks change a step (a hold, a lost trace, a CPU time) to give the driver every outcome. Nothing here reaches
// the network.

export type Entry = { name: string; checksum: string };
type Latch = { run: string; path: "normal" | "marker"; count: number };

export type FakeState = {
  ledger: Entry[];
  marker: string | null;
  hold: string | null;
  alarm: number | null;
  latch: Latch | null;
  counters: Record<string, number>;
  rejected: Record<string, number>;
  stale: Record<string, number>;
  overlaps: Record<string, { count: number; methods: string[] }>;
  op: string | null;
  after: Record<string, string>;
  seed: { id: string; tag: string; scale: number; plan: string; rowsWritten: number } | null;
  seedPlan: { digest: string; total: number; scale: number } | null;
  seedNext: number | null;
  prepared: boolean;
};

type Chain = { run: string; path: "normal" | "marker"; oracle: Invocation[]; i: number; stopped: boolean };

// What a hook may do to a step: drop its trace, change its trace, log the kernel's entries in another event's trace
// (a fetch or JS RPC the platform attributed them to), change their stamp, hold the Store instead, or stop the chain.
type StepEffect = {
  drop?: boolean;
  row?: Partial<TraceRow>;
  misplace?: boolean;
  stamp?: Record<string, unknown>;
  hold?: boolean;
  stop?: boolean;
  // The platform retries the invocation (after it exceeded a limit), and the harness rejects the retry; the kernel's
  // recovery alarm is then delivered too: "rejected" as the harness does (a stale delivery, no kernel work), and
  // "recovered" as one that let it reach the kernel would (the chain runs on to its end).
  retry?: "rejected" | "recovered";
};

// The writes that carry an operation id (harness.ts).
const FENCED = new Set(["prepare", "seedPlan", "seed", "seedFinish", "start", "disarm", "bookmark", "restore"]);

const fresh = (): FakeState => ({
  ledger: [],
  marker: null,
  hold: null,
  alarm: null,
  latch: null,
  counters: {},
  rejected: {},
  stale: {},
  overlaps: {},
  op: null,
  after: {},
  seed: null,
  seedPlan: null,
  seedNext: null,
  prepared: false,
});

class FakeStore {
  state: FakeState = fresh();
  chain: Chain | null = null;
  snapshots = new Map<string, FakeState>();
  pendingRestore: string | null = null;
  // A restore that answers instead of ending the object, or one that brings back another seed.
  restoreAnswers = false;
  restoreChanges: ((state: FakeState) => void) | null = null;
  onStep: ((path: "normal" | "marker", invocation: Invocation, ordinal: number) => StepEffect | undefined) | null =
    null;
  // Called on each probe before it answers (a state changing under the driver).
  onProbe: ((store: FakeStore) => void) | null = null;
  statesWhileArmed = 0;

  noteOverlap(run: string, method: string) {
    const seen = this.state.overlaps[run] ?? { count: 0, methods: [] };
    this.state.overlaps[run] = { count: seen.count + 1, methods: [...seen.methods, method].slice(0, 5) };
  }
  // Called when a restore arrives, before the harness decides on it.
  beforeRestore: ((store: FakeStore) => void) | null = null;

  constructor(
    readonly cloud: FakeCloud,
    readonly name: string,
  ) {}

  #restart() {
    if (this.pendingRestore !== null) {
      const snapshot = this.snapshots.get(this.pendingRestore);
      if (snapshot === undefined) {
        throw new Error("no such bookmark");
      }
      this.state = structuredClone(snapshot);
      this.restoreChanges?.(this.state);
      this.chain = null;
      this.pendingRestore = null;
    }
  }

  // One invocation of the armed chain (each read of the Store or of the traces lets one run).
  advance() {
    const chain = this.chain;
    const latch = this.state.latch;
    if (chain === null || latch === null || chain.stopped || this.state.hold !== null) {
      return;
    }
    const invocation = chain.oracle[chain.i];
    if (invocation === undefined) {
      return;
    }
    const n = (this.state.counters[chain.run] ?? 0) + 1;
    this.state.counters[chain.run] = n;
    const effect = this.onStep?.(chain.path, invocation, n) ?? {};
    if (effect.stop === true) {
      chain.stopped = true;
      this.state.counters[chain.run] = n - 1;
      return;
    }
    const kernel: Record<string, unknown>[] = [];
    if (effect.hold === true) {
      this.state.hold = JSON.stringify({ reason: "upgrade-failed" });
      this.state.alarm = null;
      kernel.push({ event: "kopje.store.upgrade.failed" });
    } else if (invocation.phase === "bookmark") {
      this.state.marker = JSON.stringify({ build: "fake" });
      kernel.push({
        event: "kopje.store.upgrade.start",
        pending: invocation.pending,
        foreignKeyCheck: invocation.foreignKeyCheck,
      });
    } else if (invocation.phase !== "finish") {
      if (invocation.phase === "apply") {
        this.state.ledger.push(this.cloud.deployed[this.state.ledger.length]!);
      }
      kernel.push({ event: "kopje.store.upgrade.step", step: invocation.name, phase: invocation.phase, attempt: 1 });
    }
    if (invocation.done && effect.hold !== true) {
      this.state.marker = null;
      this.state.alarm = null;
      kernel.push({ event: "kopje.store.upgrade.done" });
    }
    chain.i += 1;
    const row = (logs: Record<string, unknown>[]): TraceRow => ({
      eventTimestamp: this.cloud.now(),
      scheduledTime: this.cloud.now(),
      cpuTime: 10,
      wallTime: 12,
      outcome: "ok",
      truncated: false,
      scriptVersionId: this.cloud.versionId,
      durableObjectId: null,
      logs,
    });
    const alarm = { event: "bench.alarm", run: chain.run, path: chain.path, n, isRetry: false, retryCount: 0 };
    // The harness stamps each kernel entry with its invocation.
    const stamped = kernel.map((entry) => ({ ...entry, invocation: { run: chain.run, n }, ...effect.stamp }));
    if (effect.drop !== true) {
      this.cloud.rows.push({ ...row(effect.misplace === true ? [alarm] : [alarm, ...stamped]), ...effect.row });
    }
    if (effect.misplace === true) {
      this.cloud.rows.push({ ...row(stamped), scheduledTime: null, kind: "other" });
    }
    if (effect.retry !== undefined) {
      this.state.counters[chain.run] = n + 1;
      this.state.rejected[chain.run] = n + 1;
      this.cloud.rows.push(row([{ ...alarm, n: n + 1, isRetry: true, retryCount: 1 }]));
      if (effect.retry === "rejected") {
        chain.stopped = true;
        this.state.stale[chain.run] = (this.state.stale[chain.run] ?? 0) + 1;
        this.cloud.rows.push(row([{ event: "bench.stale", run: chain.run, isRetry: false, retryCount: 0 }]));
      } else {
        // The recovery alarm and its successors run the chain to its end before the driver reads the Store.
        while (chain.i < chain.oracle.length && this.state.hold === null) {
          this.advance();
        }
      }
    }
  }

  #stateAnswer(run: string | null) {
    const s = this.state;
    const last = s.ledger.at(-1) ?? null;
    return {
      ledgerCount: s.ledger.length,
      last,
      marker: s.marker,
      hold: s.hold,
      alarm: s.alarm,
      latch: s.latch,
      n: run === null ? null : (s.counters[run] ?? 0),
      rejected: run === null ? null : (s.rejected[run] ?? null),
      stale: run === null ? null : (s.stale[run] ?? 0),
      overlaps: run === null ? null : (s.overlaps[run] ?? null),
    };
  }

  handle(method: string, call: unknown[]): unknown {
    this.#restart();
    // A write carries its operation's id first, refused unless it is the Store's current one (A8).
    let args = call;
    if (FENCED.has(method)) {
      if (call[0] !== this.state.op) {
        throw new Error(`fenced: operation ${String(call[0])} is not the current one (${String(this.state.op)})`);
      }
      args = call.slice(1);
    }
    switch (method) {
      case "fence": {
        const op = args[0] as string;
        if (this.state.op !== null && op < this.state.op) {
          throw new Error(`fence: ${op} is older than the current operation ${this.state.op}`);
        }
        this.state.op = op;
        return { op };
      }
      case "probe": {
        this.onProbe?.(this);
        const tables = args[0] as string[];
        const known = this.cloud.tables;
        const named: Record<string, { rows: number; indexes: number }> = {};
        for (const t of tables) {
          const hit = Object.keys(known).find((k) => k.toLowerCase() === t.toLowerCase());
          if (hit !== undefined && this.state.prepared) {
            named[hit] = known[hit]!;
          }
        }
        return {
          ...this.#stateAnswer(null),
          ledger: structuredClone(this.state.ledger),
          catalog: this.cloud.deployed.map((m) => ({ ...m, declared: false })),
          seed: this.state.seed,
          seedPlan: this.state.seedPlan,
          seedNext: this.state.seedNext,
          referencing: this.cloud.referencing,
          tables: named,
          empty: !this.state.prepared,
          objectId: `object-${this.name}`,
          version: this.cloud.versionId,
          afterBookmark: typeof args[1] === "string" ? this.state.after[args[1]] !== undefined : null,
        };
      }
      case "state": {
        // A read of the Store while its chain runs (the driver of a measure makes none: awaitChain).
        const running = this.chain !== null && !this.chain.stopped && this.chain.i < this.chain.oracle.length;
        if (running && this.state.latch !== null) {
          // As the harness notes a call entering during an alarm (the fake's chain runs between calls).
          this.statesWhileArmed += 1;
          this.noteOverlap(this.state.latch.run, "state");
        }
        this.advance();
        return this.#stateAnswer(args[0] as string | null);
      }
      case "start": {
        const [run, path, count, version] = args as [string, "normal" | "marker", number, string | null | undefined];
        if (version != null && version !== this.cloud.versionId) {
          throw new Error(`start: the Store runs version ${this.cloud.versionId}, not ${version}`);
        }
        const s = this.state;
        if (s.latch !== null || s.marker !== null || s.hold !== null || s.alarm !== null) {
          throw new Error("start: the Store is not at rest");
        }
        s.latch = { run, path, count };
        if (path === "marker") {
          s.marker = JSON.stringify({ plan: null });
        }
        s.alarm = this.cloud.now();
        const pending = this.cloud.deployed.slice(s.ledger.length, count).map((m) => m.name);
        this.chain = {
          run,
          path,
          oracle: expectedInvocations({ path, pending, declared: false, referencing: this.cloud.referencing }),
          i: 0,
          stopped: false,
        };
        return { armedAt: this.cloud.now() };
      }
      case "disarm":
        this.state.latch = null;
        if (this.state.marker === null) {
          this.state.alarm = null;
        }
        this.chain = null;
        return { latch: null };
      case "bookmark": {
        const id = `bookmark-${this.snapshots.size + 1}`;
        this.snapshots.set(id, structuredClone(this.state));
        this.state.after[call[0] as string] = id;
        return { bookmark: id, at: this.cloud.now() };
      }
      case "restore": {
        const guard = args[1] as { ledgerCount: number } | undefined;
        this.beforeRestore?.(this);
        if (guard !== undefined && (this.state.hold !== null || this.state.ledger.length !== guard.ledgerCount)) {
          return { refused: true, state: this.#stateAnswer(null) };
        }
        if (this.restoreAnswers) {
          return null;
        }
        this.pendingRestore = args[0] as string;
        throw new Error("500: the object was reset");
      }
      case "bookmarkAt":
        return { bookmark: `bookmark-at-${String(args[0])}` };
      case "prepare": {
        if (this.state.prepared) {
          throw new Error("prepare: the Store is not empty");
        }
        const [count, catalog] = args as [number, Entry[]];
        this.state.ledger = catalog.slice(0, count);
        this.state.prepared = true;
        return { steps: count };
      }
      case "seedPlan":
        this.state.seedPlan ??= { digest: "plan-digest", total: 3, scale: args[0] as number };
        this.state.seedNext ??= 0;
        return this.state.seedPlan;
      case "seed": {
        const [i] = args as [number, string];
        const next = this.state.seedNext ?? 0;
        if (i < next) {
          return { next, rowsWritten: 0, skipped: true };
        }
        if (i !== next) {
          throw new Error(`seed: statement ${i} asked for, ${next} is next`);
        }
        this.state.seedNext = i + 1;
        return { next: i + 1, rowsWritten: 10, skipped: false };
      }
      case "seedFinish": {
        const [id, tag] = args as [string, string];
        this.state.seed ??= { id, tag, scale: this.state.seedPlan?.scale ?? 0, plan: "plan-digest", rowsWritten: 30 };
        return this.state.seed;
      }
      default:
        throw new Error(`the fake has no ${method}`);
    }
  }
}

export class FakeCloud implements Cloud {
  clock = 1_000_000;
  calls: { store: string; method: string; args: unknown[] }[] = [];
  deploys: Configs[] = [];
  rows: TraceRow[] = [];
  eventsCalls: { at: number; rows: number }[] = [];
  stores = new Map<string, FakeStore>();
  removed: string[] = [];
  // The deployed build's catalog: the checkout's, and the synthetic file when one is deployed.
  deployed: Entry[];
  // Whether a Store first named now already holds tables.
  newStoresUsed = false;
  // Called before each RPC (a signal, a crash).
  beforeCall: ((store: string, method: string) => void) | null = null;

  constructor(
    readonly build: Entry[],
    readonly referencing: string[],
    readonly tables: Record<string, { rows: number; indexes: number }>,
  ) {
    this.deployed = build;
  }

  now = () => this.clock;

  store(name: string): FakeStore {
    let store = this.stores.get(name);
    if (store === undefined) {
      store = new FakeStore(this, name);
      store.state.prepared = this.newStoresUsed;
      this.stores.set(name, store);
    }
    return store;
  }

  deploy(configs: Configs) {
    this.deploys.push(configs);
    const vars = configs.harness["vars"] as Record<string, string>;
    this.deployed =
      vars["SYNTHETIC_SQL"] === undefined
        ? this.build
        : [...this.build, { name: "9999_bench_synthetic", checksum: "s" }];
    return Promise.resolve({ versionId: this.versionId });
  }

  call(store: string, method: string, args: unknown[]) {
    this.calls.push({ store, method, args });
    try {
      this.beforeCall?.(store, method);
      return Promise.resolve(this.store(store).handle(method, args));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  events(since: number) {
    for (const store of this.stores.values()) {
      store.advance();
    }
    const rows = this.rows.filter((row) => (row.eventTimestamp ?? since) >= since);
    this.eventsCalls.push({ at: this.calls.length, rows: rows.length });
    return Promise.resolve(structuredClone(rows));
  }

  // The deployed harness version, which the Tail probe's trace carries (`probeVersion` when another's does).
  versionId = "fake-version";
  probeVersion: string | null = null;
  // What the collector received (a measure's diagnostic).
  stats() {
    return Promise.resolve([
      { received: this.now(), batch: { events: this.rows.length, kept: this.rows.length, by: {} } },
    ]);
  }

  // The Tail probe: the harness Worker's trace of it, unless the Tail delivers nothing (`tailDown`).
  tailDown = false;
  probes: string[] = [];
  probe(id: string) {
    this.probes.push(id);
    if (!this.tailDown) {
      this.rows.push({
        eventTimestamp: this.now(),
        scheduledTime: null,
        cpuTime: 1,
        wallTime: 1,
        outcome: "ok",
        truncated: false,
        scriptVersionId: this.probeVersion ?? this.versionId,
        durableObjectId: null,
        logs: [{ event: "bench.probe", id }],
        kind: "other",
      });
    }
    return Promise.resolve();
  }

  remove(name: string) {
    this.removed.push(name);
    // The harness Worker goes with its Stores.
    if (!name.endsWith("-tail")) {
      this.stores.clear();
    }
    return Promise.resolve(true);
  }

  methods(store?: string) {
    return this.calls.filter((c) => store === undefined || c.store === store).map((c) => c.method);
  }
}

const GIT = [
  "-c",
  "user.name=t",
  "-c",
  "user.email=t@example.com",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "tag.gpgsign=false",
];

// A repository with release tags: v0.1.0 (two files), v0.2.0 (a third), v0.2.1 (no migration), and main's head with two
// more files, the candidate's range.
export function fixtureRepo(dir: string) {
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...GIT, ...args], { encoding: "utf8" }).trim();
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const commit = (message: string) => {
    git("add", "--all");
    git("commit", "-q", "-m", message);
    return git("rev-parse", "HEAD");
  };
  mkdirSync(dir, { recursive: true });
  git("init", "-q", "-b", "main");
  for (const path of [
    "packages/kopje/src/store.ts",
    "packages/kopje/src/worker.ts",
    "packages/kopje/package.json",
    "packages/kopje/wrangler.jsonc",
    "deploy/wrangler.jsonc",
    "pnpm-lock.yaml",
    "packages/kopje/test/bench/seed.ts",
    "packages/kopje/bench/migration-cpu/run.mjs",
    "packages/kopje/docs/upgrade.md",
  ]) {
    write(path, `${path}\n`);
  }
  const migration = (name: string, sql: string) => write(`packages/kopje/migrations/${name}.sql`, sql);
  migration("0000_a", "CREATE TABLE p (k TEXT PRIMARY KEY);\n");
  migration("0001_b", "CREATE TABLE c1 (k TEXT REFERENCES p (k));\n");
  commit("v0.1.0");
  git("tag", "kopje-v0.1.0");
  migration("0002_c", "UPDATE p SET k = k;\n");
  commit("v0.2.0");
  git("tag", "kopje-v0.2.0");
  write("packages/kopje/docs/upgrade.md", "changed\n");
  commit("v0.2.1");
  git("tag", "kopje-v0.2.1");
  migration("0003_d", "UPDATE c1 SET k = k;\n");
  migration("0004_e", "-- empty_t\nCREATE INDEX c1_k ON c1 (k);\n");
  commit("candidate");
  return { git, write, catalog: (ref: string) => catalogAt(dir, ref) };
}

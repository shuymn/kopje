import {
  LANE0_CLAIMS,
  LANE1_CLAIMS,
  REMOTE_MEDIA_HOLD_MS,
  type RemoteMediaClaim,
  type RemoteMediaClaims,
  type RemoteMediaFence,
  type RemoteMediaMaintenance,
  type RemoteMediaOutcome,
  type StillsActivation,
  type ValidationHead,
  type ValidationResult,
} from "../domain/remote-media";
import { envInMaintenance, MEDIA_CACHE_RETENTION_DEFAULT_DAYS, readConfig } from "../platform/config";
import { admitted, DeadlinePassed, inTime, releaseUnstarted, withinKept } from "../platform/deadline";
import { errorFields } from "../platform/error-message";
import { remoteFileKey } from "../platform/media-files";
import { type StoreStub, storeRpc } from "../platform/store-client";
import { randomToken } from "../security/tokens";
import type { InboxDeps } from "./inbox";
import { dnsCheckHost } from "./loader";
import { fetchRemoteFile, type RemoteFile, type RemoteFileFailure } from "./remote-file";
import { WEB_MEDIA_TIMEOUT_MS, WEB_PAGE_MAX_STORE_CALLS, WEB_PAGE_MAX_SUBREQUESTS } from "./web-page";

// The cache of remote media, the Worker's part (domain/remote-media.ts; MEDIA-7, NET-3). A round's deadline is split
// into maintenance, fetches and the finish; every external operation starts only when its own budget fits what is
// left of its allocation, and is given up at its end. A file's deadline is Mastodon's read_deadline. What is given up
// may still land, so:
//   - a put lands under a token the Store reserved, doomed only LATE_PUT_MS after its claim;
//   - a late R2 delete is idempotent: a doomed object leaves the ledger only once a delete returned in time;
//   - a late head or list is discarded; a late Store call is fenced by claim and generation;
//   - a put given up still holds its buffer, so no claim starts while one runs (`running`).

const ROUND_MS = 240_000;
export const MAINTENANCE_MS = 45_000;
const FETCH_END_MS = 220_000;
export const STORE_CALL_MS = 5_000;
export const R2_DELETE_MS = 10_000;
const R2_HEAD_MS = 5_000;
export const PUT_MS = 15_000;
export const LANE0_CONCURRENCY = 3;
export const LANE1_CONCURRENCY = 1;
const CLAIMS = LANE0_CLAIMS + LANE1_CLAIMS;
const SWEEP_MS = R2_DELETE_MS + STORE_CALL_MS + R2_DELETE_MS + STORE_CALL_MS;
if (REMOTE_MEDIA_HOLD_MS < 2 * ROUND_MS) {
  throw new Error("REMOTE_MEDIA_HOLD_MS must be at least twice a remote media round");
}
const REMOTE_MEDIA_SUBREQUESTS = CLAIMS * WEB_PAGE_MAX_SUBREQUESTS;
const REMOTE_MEDIA_POLICY_CALLS = CLAIMS * WEB_PAGE_MAX_STORE_CALLS;
// Every Store call the round makes: 6 fixed, and per claim two admissions and one record or release.
export const REMOTE_MEDIA_OWN_STORE_CALLS = 6 + CLAIMS * 3;
export const REMOTE_MEDIA_PUTS = CLAIMS * 2;

export type RemoteMediaDeps = InboxDeps & {
  // Tests only.
  bucket?: (env: Env) => R2Bucket;
  randomToken?: () => string;
  fetchRemoteFile?: typeof fetchRemoteFile;
};

export type RemoteMediaRound = {
  status: RemoteMediaMaintenance["status"] | "failed";
  deleted: number;
  validated: number;
  orphans: number;
  claimed: number;
  stored: number;
  failed: number;
  unattempted: number;
  released: number;
  lost: number;
  stopped: boolean;
};

// One isolate's.
const running = new Set<Promise<unknown>>();

export function outstandingRemoteMediaCalls(): number {
  return running.size;
}

function bounded<T>(work: () => Promise<T>, end: number, now: () => number): Promise<T> {
  return withinKept(running, work, end, now);
}

type ClaimResult = { outcome: RemoteMediaOutcome; step: string; host: string | null };

// A policy RPC error, the shared budget or a timeout at the window's end leaves the attempt uncounted.
function failedOutcome(failure: RemoteFileFailure, windowEnd: number, now: number): RemoteMediaOutcome {
  if (failure.policyFailed || failure.kind === "budget" || (failure.kind === "timeout" && now >= windowEnd)) {
    return { kind: "unattempted" };
  }
  return { kind: "failed", permanent: !failure.transient };
}

export async function remoteMediaRound(env: Env, deps: RemoteMediaDeps): Promise<RemoteMediaRound> {
  const round: RemoteMediaRound = {
    status: "unset",
    deleted: 0,
    validated: 0,
    orphans: 0,
    claimed: 0,
    stored: 0,
    failed: 0,
    unattempted: 0,
    released: 0,
    lost: 0,
    stopped: running.size > 0,
  };
  if (envInMaintenance(env)) {
    return round;
  }
  const config = readConfig(env);
  const cap = config.ok ? config.config.REMOTE_MEDIA_CACHE_BYTES : 0;
  const retentionDays = config.ok ? config.config.MEDIA_CACHE_RETENTION_DAYS : MEDIA_CACHE_RETENTION_DEFAULT_DAYS;
  const build = deps.build(env);
  const rpc = storeRpc(deps.store, env);
  const bucket = deps.bucket?.(env) ?? env.MEDIA;
  const start = deps.now();
  const maintenanceEnd = start + MAINTENANCE_MS;
  const fetchEnd = start + FETCH_END_MS;
  const end = start + ROUND_MS;
  const store = async <T>(call: (s: StoreStub) => Promise<T>, until: number): Promise<T> => {
    const by = admitted(STORE_CALL_MS, until, deps.now);
    if (by === null || envInMaintenance(env)) {
      throw new DeadlinePassed();
    }
    return inTime(() => rpc(call), by, deps.now);
  };

  const maintained = await store(
    (s) => s.maintainRemoteMedia(build, { cap, retentionDays }) as Promise<RemoteMediaMaintenance>,
    maintenanceEnd,
  );
  round.status = maintained.status;
  if (maintained.status !== "ready") {
    if (maintained.status === "settling") {
      console.log({ event: "kopje.remote_media.settling" });
    }
    return round;
  }
  const { counts } = maintained;
  if (Object.values(counts).some((n) => n > 0)) {
    console.log({ event: "kopje.remote_media.maintained", ...counts });
  }
  if (maintained.drift !== null) {
    console.warn({ event: "kopje.remote_media.drift_found", ...maintained.drift });
  }
  console.log({ event: "kopje.remote_media.usage", ...maintained.usage });
  const sweepCursor = maintained.sweep;
  const workEnd = sweepCursor === null ? maintenanceEnd : maintenanceEnd - SWEEP_MS;
  for (const step of [
    () => deleteDoomed(maintained.deletions, workEnd),
    () => validate(maintained.validation, maintained.validationRestore, workEnd),
    () => (sweepCursor === null ? Promise.resolve() : sweep(sweepCursor)),
  ]) {
    try {
      await step();
    } catch (error) {
      if (!(error instanceof DeadlinePassed)) {
        console.error({ event: "kopje.remote_media.maintenance_failed", ...errorFields(error) });
      }
    }
  }

  async function deleteDoomed(groups: RemoteMediaMaintenance["deletions"], end: number): Promise<void> {
    const results: { token: string; deleted: boolean }[] = [];
    for (const group of groups) {
      const by = admitted(R2_DELETE_MS, end - STORE_CALL_MS, deps.now);
      if (by === null) {
        break;
      }
      let deleted = false;
      try {
        await bounded(() => bucket.delete(group.flatMap((deletion) => deletion.keys)), by, deps.now);
        deleted = true;
      } catch (error) {
        if (!(error instanceof DeadlinePassed)) {
          console.warn({ event: "kopje.remote_media.delete_failed", ...errorFields(error) });
        }
      }
      results.push(...group.map((deletion) => ({ token: deletion.token, deleted })));
    }
    if (results.length > 0) {
      const confirmed = await store((s) => s.confirmRemoteMediaDeleted(build, { results }), end);
      round.deleted = confirmed.confirmed;
    }
  }

  // The completed prefix is recorded with the batch's restore (the Store applies nothing for another restore's batch),
  // so the next round resumes after it.
  async function validate(
    objects: RemoteMediaMaintenance["validation"],
    restore: number | null,
    end: number,
  ): Promise<void> {
    const results: ValidationResult[] = [];
    const headsEnd = end - STORE_CALL_MS;
    for (const object of objects) {
      if (admitted(R2_HEAD_MS * object.keys.length, headsEnd, deps.now) === null) {
        break;
      }
      const heads: { variant: string; head: ValidationHead }[] = [];
      let stopped = false;
      for (const key of object.keys) {
        const by = admitted(R2_HEAD_MS, headsEnd, deps.now);
        if (by === null) {
          stopped = true;
          break;
        }
        const variant = key.slice(key.lastIndexOf("/") + 1);
        try {
          heads.push({
            variant,
            head: (await bounded(() => bucket.head(key), by, deps.now)) === null ? "missing" : "present",
          });
        } catch (error) {
          if (!(error instanceof DeadlinePassed)) {
            console.warn({ event: "kopje.remote_media.head_failed", ...errorFields(error) });
          }
          heads.push({ variant, head: "unknown" });
          break;
        }
      }
      if (stopped) {
        break;
      }
      results.push({ token: object.token, heads });
      if (heads.some((entry) => entry.head === "unknown")) {
        break;
      }
    }
    if (results.length > 0 && restore !== null) {
      const recorded = await store(
        (s) =>
          s.recordRemoteMediaValidation(build, { restore, results }) as Promise<
            { status: "recorded"; reset: number; stills: number } | { status: "stale" }
          >,
        end,
      );
      if (recorded.status === "recorded") {
        round.validated = results.filter((result) => result.heads.every((entry) => entry.head !== "unknown")).length;
      }
    }
  }

  async function sweep(cursor: string): Promise<void> {
    if (admitted(SWEEP_MS, maintenanceEnd, deps.now) === null) {
      return;
    }
    const by = admitted(R2_DELETE_MS, maintenanceEnd, deps.now)!;
    const listed = await bounded(
      () => bucket.list({ prefix: "remote/", limit: 1000, ...(cursor === "" ? {} : { cursor }) }),
      by,
      deps.now,
    );
    const keys = listed.objects.map((object) => ({ key: object.key, uploaded: object.uploaded.getTime() }));
    const next = listed.truncated ? listed.cursor : null;
    const { orphans } = await store((s) => s.remoteMediaOrphans(build, { keys, cursor: next }), maintenanceEnd);
    if (orphans.length === 0) {
      return;
    }
    const deleteBy = admitted(R2_DELETE_MS, maintenanceEnd - STORE_CALL_MS, deps.now);
    if (deleteBy === null) {
      return;
    }
    await bounded(() => bucket.delete(orphans), deleteBy, deps.now);
    await store((s) => s.remoteMediaSwept(build, { cursor: next }), maintenanceEnd);
    round.orphans = orphans.length;
  }

  if (running.size > 0) {
    round.stopped = true;
    return round;
  }
  const token = deps.randomToken ?? randomToken;
  const tokens = Array.from({ length: CLAIMS }, token);
  let claimed: RemoteMediaClaims;
  try {
    claimed = await store((s) => s.claimRemoteMedia(build, { tokens, cap }) as Promise<RemoteMediaClaims>, fetchEnd);
  } catch (error) {
    if (!(error instanceof DeadlinePassed)) {
      console.error({ event: "kopje.remote_media.claim_failed", ...errorFields(error) });
    }
    return round;
  }
  if (claimed.expired > 0 || claimed.dropped > 0 || claimed.deferred > 0) {
    console.log({
      event: "kopje.remote_media.claimed",
      expired: claimed.expired,
      dropped: claimed.dropped,
      deferred: claimed.deferred,
    });
  }
  if (claimed.domain === null || claimed.claims.length === 0) {
    return round;
  }
  round.claimed = claimed.claims.length;
  const domain = claimed.domain;
  const fetchFile = deps.fetchRemoteFile ?? fetchRemoteFile;
  const dns = deps.loader.checkHost ?? dnsCheckHost;
  const budget = { subrequests: REMOTE_MEDIA_SUBREQUESTS, storeCalls: REMOTE_MEDIA_POLICY_CALLS, deadline: fetchEnd };
  const fence = (claim: RemoteMediaClaim): RemoteMediaFence => ({
    slot: claim.slot,
    claim: claim.claim,
    generation: claim.generation,
    token: claim.token,
  });
  const admit = async (claim: RemoteMediaClaim, hosts: string[], until: number): Promise<boolean> => {
    try {
      return (await store((s) => s.admitRemoteMedia(build, { ...fence(claim), hosts }), until)).held;
    } catch {
      return false;
    }
  };

  const runClaim = async (claim: RemoteMediaClaim): Promise<ClaimResult> => {
    const deadline = Math.min(fetchEnd, deps.now() + WEB_MEDIA_TIMEOUT_MS);
    const file: RemoteFile | RemoteFileFailure = await fetchFile(
      claim.url,
      {
        fetch: deps.loader.fetch,
        checkHost: dns,
        admit: (host) => rpc((s) => s.webHopRefused(build, { host })),
        domain,
        now: deps.now,
      },
      { kind: claim.kind, category: claim.category, deadline, budget },
    );
    if (!file.ok) {
      return { outcome: failedOutcome(file, deadline, deps.now()), step: file.kind, host: file.host };
    }
    const host = file.hosts.at(-1) ?? null;
    if (file.mode === "streamed") {
      return storeStream(claim, file, host, deadline);
    }
    const put = async (key: string, bytes: Uint8Array, contentType: string): Promise<boolean> => {
      const by = Math.min(deadline, deps.now() + PUT_MS);
      if (by <= deps.now() || envInMaintenance(env)) {
        return false;
      }
      try {
        await bounded(() => bucket.put(key, bytes, { httpMetadata: { contentType } }), by, deps.now);
        return true;
      } catch (error) {
        if (!(error instanceof DeadlinePassed)) {
          console.warn({ event: "kopje.remote_media.put_failed", ...errorFields(error) });
        }
        return false;
      }
    };
    if (!(await admit(claim, file.hosts, deadline))) {
      return { outcome: { kind: "unattempted" }, step: "admission", host };
    }
    if (!(await put(remoteFileKey(claim.token, "full"), file.bytes, file.type))) {
      return { outcome: { kind: "failed", permanent: false }, step: "put", host };
    }
    if (file.still !== null) {
      if (!(await admit(claim, file.hosts, deadline))) {
        return { outcome: { kind: "partial" }, step: "admission", host };
      }
      if (!(await put(remoteFileKey(claim.token, "still"), file.still.bytes, file.still.type))) {
        return { outcome: { kind: "partial" }, step: "put", host };
      }
    }
    return {
      outcome: {
        kind: "stored",
        contentType: file.type,
        stillType: file.still?.type ?? null,
        bytes: file.bytes.byteLength + (file.still?.bytes.byteLength ?? 0),
        hosts: file.hosts,
        category: file.category,
      },
      step: "stored",
      host,
    };
  };

  const storeStream = async (
    claim: RemoteMediaClaim,
    file: Extract<RemoteFile, { mode: "streamed" }>,
    host: string | null,
    deadline: number,
  ): Promise<ClaimResult> => {
    if (deadline <= deps.now() || envInMaintenance(env) || !(await admit(claim, file.hosts, deadline))) {
      await file.body.cancel().catch(() => {});
      return { outcome: { kind: "unattempted" }, step: "admission", host };
    }
    try {
      await bounded(
        () => bucket.put(remoteFileKey(claim.token, "full"), file.body, { httpMetadata: { contentType: file.type } }),
        deadline,
        deps.now,
      );
    } catch (error) {
      if (!(error instanceof DeadlinePassed)) {
        console.warn({ event: "kopje.remote_media.put_failed", ...errorFields(error) });
      }
      return { outcome: { kind: "failed", permanent: false }, step: "put", host };
    }
    return {
      outcome: {
        kind: "stored",
        contentType: file.type,
        stillType: null,
        bytes: file.length,
        hosts: file.hosts,
        category: file.category,
      },
      step: "stored",
      host,
    };
  };

  const stills: StillsActivation = {
    binding: (env as Env & { MEDIA_PROCESSOR?: unknown }).MEDIA_PROCESSOR !== undefined,
    budget: config.ok ? config.config.MEDIA_STILL_MONTHLY_JOBS : 0,
    build,
  };
  const record = (claim: RemoteMediaClaim, outcome: RemoteMediaOutcome) =>
    store((s) => s.recordRemoteMedia(build, { ...fence(claim), outcome, stills }), end);

  const queues = [
    claimed.claims.filter((claim) => claim.kind !== "attachment"),
    claimed.claims.filter((claim) => claim.kind === "attachment"),
  ];
  const worker = async (queue: RemoteMediaClaim[]) => {
    for (let claim = queue.shift(); claim !== undefined; claim = queue.shift()) {
      if (round.stopped || running.size > 0 || deps.now() >= fetchEnd) {
        round.stopped = true;
        queue.unshift(claim);
        return;
      }
      let result: ClaimResult;
      try {
        result = await runClaim(claim);
      } catch (error) {
        // The claim stays open and is claimed again after its hold.
        round.lost++;
        if (!(error instanceof DeadlinePassed)) {
          console.error({ event: "kopje.remote_media.claim_failed", ...errorFields(error) });
        }
        continue;
      }
      if (result.step !== "stored") {
        console.log({ event: "kopje.remote_media.no_file", kind: claim.kind, step: result.step, host: result.host });
      }
      try {
        if ((await record(claim, result.outcome)).held) {
          const kind = result.outcome.kind;
          if (kind === "stored") {
            round.stored++;
          } else if (kind === "unattempted") {
            round.unattempted++;
          } else {
            round.failed++;
          }
        } else {
          round.lost++;
        }
      } catch (error) {
        round.lost++;
        if (!(error instanceof DeadlinePassed)) {
          console.error({ event: "kopje.remote_media.record_failed", ...errorFields(error) });
        }
      }
    }
  };
  await Promise.all([
    ...Array.from({ length: LANE0_CONCURRENCY }, () => worker(queues[0]!)),
    ...Array.from({ length: LANE1_CONCURRENCY }, () => worker(queues[1]!)),
  ]);
  round.released += await releaseUnstarted(
    queues.flat(),
    (claim) => record(claim, { kind: "unattempted" }),
    "kopje.remote_media.release_failed",
  );
  return round;
}

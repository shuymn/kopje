import {
  REBUILD_LEASE_MS,
  type RebuildCharge,
  type RebuildLeaseResult,
  type RebuildFinish,
  type RebuildRecord,
  type RebuildRow,
} from "../domain/media-rebuild";
import { DeadlinePassed, within } from "../platform/deadline";
import {
  EMOJI_EDGE_LIMIT,
  EMOJI_IMAGE_LIMIT,
  emojiFilesProblem,
  emojiInputProblem,
  emojiInputSizeProblem,
  emojiOutputProblem,
} from "../platform/emoji-image";
import { sniffImageType } from "../platform/image-bytes";
import { type ImageCodec, IMAGE_SIZE_LIMIT, inspectImage, processImage, servedTypeOf } from "../platform/images";
import { fileKey, MEDIA_VARIANTS, originalKey } from "../platform/media-files";
import type { StillMaker } from "../platform/media-transcoder";
import type { ImportAuthority } from "../platform/store-admin";
import type { StoreStub } from "../platform/store-client";
import { storedBlurhash } from "../platform/stored-bounds";
import { avComplete, MAX_AV_BUILDS_PER_CALL, metadataOf, rebuildAv } from "./media-rebuild-av";

// Rebuilds the served files of local media from their originals, one bounded call at a time from /admin/media/rebuild
// (`kopje-admin media-rebuild` follows the cursor). Its fences, its lease and the lease's accepted overlap are
// MEDIA-2's (docs/threat-model.md); video and audio rows are media-rebuild-av.ts's. A call answers within
// REBUILD_CALL_BUDGET_MS and one row, inside the 300 seconds Node's fetch waits for response headers by default
// (undici's headersTimeout).

export const MAX_BUILDS_PER_CALL = 10;
export const REBUILD_CALL_BUDGET_MS = 120_000;

// Against clock differences between the Worker and the Store.
const LEASE_MARGIN_MS = 60_000;
const REBUILD_HEARTBEAT_MS = 60_000;
const REBUILD_HEARTBEAT_STALL_MS = 30_000;

type RebuildOutcome =
  | "built"
  | "would-build"
  | "skipped-existing"
  | "original-missing"
  | "type-mismatch"
  | "failed"
  | "fallback"
  | "gone";

type RebuildProblem = { id: string; outcome: "original-missing" | "type-mismatch" | "failed"; detail?: string };

export type RebuildStep =
  | {
      ok: true;
      counts: RebuildCounts;
      problems: RebuildProblem[];
      done: boolean;
      next: string | null;
      stopped: "quota" | "budget" | "retry" | "deadline" | "lease-overrun" | null;
    }
  | {
      ok: false;
      code: "wrong-authority" | "rebuild-needs-readonly" | "rebuild-settling" | "rebuild-busy" | "rebuild-lease-lost";
      message: string;
      readyAt?: number;
    };

export type RebuildDeps = {
  build: string;
  store: StoreStub;
  bucket: R2Bucket;
  images: ImageCodec;
  now: () => number;
  authority: ImportAuthority;
  monthlyTransforms: number;
  monthlyUploads?: number;
  stills?: Omit<StillMaker, "remote"> | null;
  holder?: string;
  heartbeatMs?: number;
  heartbeatStallMs?: number;
};

class Overrun extends Error {}

class Refused extends Error {
  constructor(
    readonly code: "wrong-authority" | "rebuild-lease-lost",
    message: string,
  ) {
    super(message);
  }
}

type RebuildCounts = Record<Exclude<RebuildOutcome, "fallback">, number> & { fallback?: number };

function emptyCounts(): RebuildCounts {
  return {
    built: 0,
    "would-build": 0,
    "skipped-existing": 0,
    "original-missing": 0,
    "type-mismatch": 0,
    failed: 0,
    gone: 0,
  };
}

// A change of this format makes an older version build every tagged row once (readPreview's "invalid").
export function smallMetadata(
  preview: { width: number; height: number },
  measured: string | null,
): Record<string, string> {
  return metadataOf({ width: preview.width, height: preview.height, blurhash: storedBlurhash(measured) });
}

type PreviewFacts = { width: number; height: number; blurhash: string | null };

const EDGE = /^[1-9][0-9]{0,5}$/;

function readPreview(object: R2Object): "none" | "invalid" | PreviewFacts {
  const { width, height, blurhash } = object.customMetadata ?? {};
  if (width === undefined && height === undefined && blurhash === undefined) {
    return "none";
  }
  if (
    width === undefined ||
    height === undefined ||
    blurhash === undefined ||
    !EDGE.test(width) ||
    !EDGE.test(height) ||
    (blurhash !== "" && storedBlurhash(blurhash) !== blurhash)
  ) {
    return "invalid";
  }
  return { width: Number(width), height: Number(height), blurhash: blurhash === "" ? null : blurhash };
}

function agrees(row: RebuildRow["preview"], served: PreviewFacts): boolean {
  return (
    row.small !== null &&
    row.small.width === served.width &&
    row.small.height === served.height &&
    (served.blurhash === null || served.blurhash === row.blurhash)
  );
}

const SIGNATURE_BYTES = 16;

export async function rebuildMedia(
  deps: RebuildDeps,
  input: { after: string | null; dryRun: boolean; stills?: boolean },
): Promise<RebuildStep> {
  const { build, store, now } = deps;
  if (input.dryRun) {
    return pass(deps, input, null);
  }
  const holder = deps.holder ?? crypto.randomUUID();
  const taken = await within<RebuildLeaseResult>(
    async () => await store.mediaRebuildLease(build, { authority: deps.authority, holder }),
    now() + REBUILD_LEASE_MS - LEASE_MARGIN_MS,
    now,
  );
  switch (taken.status) {
    case "denied":
      return { ok: false, code: "wrong-authority", message: taken.reason };
    case "needs-readonly":
      return {
        ok: false,
        code: "rebuild-needs-readonly",
        message:
          "media-rebuild writes only before publication or in the Store maintenance (kopje-admin maintenance on, then wait 20 minutes)",
      };
    case "settling":
      return {
        ok: false,
        code: "rebuild-settling",
        message: `maintenance began too recently; media-rebuild writes from ${new Date(taken.readyAt).toISOString()}`,
        readyAt: taken.readyAt,
      };
    case "busy":
    case "lost":
      return { ok: false, code: "rebuild-busy", message: "another media-rebuild call holds the lease; try again" };
    case "restoring":
      return { ok: false, code: "rebuild-busy", message: "a PITR restore is being scheduled; try again" };
    case "released":
      return { ok: false, code: "rebuild-busy", message: "the rebuild lease was not taken; try again" };
    case "ok":
      break;
  }
  const { generation } = taken;
  const lease = async (release: boolean): Promise<RebuildLeaseResult> =>
    await store.mediaRebuildLease(build, { authority: deps.authority, holder, generation, release });
  const control: Lease = { holder, lease, lost: false, renewals: new Set() };
  let result: RebuildStep | undefined;
  try {
    result = await pass(deps, input, control);
    return result;
  } finally {
    const keep = result?.ok === true && (result.stopped === "deadline" || result.stopped === "lease-overrun");
    if (!keep && !control.lost) {
      await within(() => lease(true), now() + LEASE_MARGIN_MS, now).catch(() => {});
    }
  }
}

type Lease = {
  holder: string;
  lease: (release: boolean) => Promise<RebuildLeaseResult>;
  lost: boolean;
  renewals: Set<Promise<void>>;
};

// The trigger of 0055 holds only the recorded edges, which an import may misstate.
async function existingEmoji(
  deps: RebuildDeps,
  row: RebuildRow,
  sizes: { full: number; small: number },
  dryRun: boolean,
): Promise<"emoji-too-large" | "emoji-actual" | "quota" | null> {
  if (emojiFilesProblem(sizes) !== null) {
    return "emoji-too-large";
  }
  if (dryRun) {
    return null;
  }
  const object = await deps.bucket.get(fileKey(row.token, "full"), { range: { offset: 0, length: EMOJI_IMAGE_LIMIT } });
  if (object === null) {
    return "emoji-actual";
  }
  if (object.size >= EMOJI_IMAGE_LIMIT) {
    await object.body.cancel();
    return "emoji-too-large";
  }
  const bytes = new Uint8Array(await object.arrayBuffer());
  const inspected = await inspectImage(deps.images, bytes);
  if (!inspected.ok) {
    return inspected.reason === "quota" ? "quota" : "emoji-actual";
  }
  const { info } = inspected;
  const edges = [info.width, info.height];
  return sniffImageType(bytes) === row.contentType &&
    info.format === row.contentType &&
    edges.every((edge) => edge !== undefined && edge >= 1 && edge <= EMOJI_EDGE_LIMIT)
    ? null
    : "emoji-actual";
}

async function pass(
  deps: RebuildDeps,
  input: { after: string | null; dryRun: boolean; stills?: boolean },
  control: Lease | null,
): Promise<RebuildStep> {
  const { build, store, bucket, now } = deps;
  const started = now();
  let deadline = started + REBUILD_LEASE_MS - LEASE_MARGIN_MS;
  const bounded = <T>(work: () => Promise<T>) => within(work, deadline, now);
  const renew = async (): Promise<number> => {
    const asked = now();
    const renewed = await within(() => control!.lease(false), deadline, now);
    if (renewed.status !== "ok") {
      throw new Refused("rebuild-lease-lost", "the rebuild lease could not be renewed");
    }
    deadline = asked + renewed.remainingMs - LEASE_MARGIN_MS;
    return renewed.remainingMs;
  };
  const settled = async <T>(start: () => Promise<T>): Promise<T> => {
    if (control === null) {
      return start();
    }
    if (control.renewals.size > 0) {
      await within(() => Promise.all(control.renewals), deadline, now);
    }
    if (control.lost) {
      throw new Overrun();
    }
    const asked = now();
    const owned = await within(() => control.lease(false), deadline, now);
    // The grant ran from no earlier than `asked`, so less than LEASE_MARGIN_MS left of it may be of a lease that has
    // ended.
    if (owned.status !== "ok" || asked + owned.remainingMs - now() < LEASE_MARGIN_MS) {
      control.lost = true;
    }
    if (control.lost) {
      throw new Overrun();
    }
    const work = start();
    const stall = deps.heartbeatStallMs ?? REBUILD_HEARTBEAT_STALL_MS;
    // One given up says nothing of the lease; one refused or failed marks it lost.
    const timer = setInterval(() => {
      const renewal: Promise<void> = within(() => control.lease(false), now() + stall, now)
        .then(
          (renewed) => {
            if (renewed.status !== "ok") {
              control.lost = true;
            }
          },
          (error: unknown) => {
            if (!(error instanceof DeadlinePassed)) {
              control.lost = true;
            }
          },
        )
        .finally(() => {
          control.renewals.delete(renewal);
        });
      control.renewals.add(renewal);
    }, deps.heartbeatMs ?? REBUILD_HEARTBEAT_MS);
    try {
      return await work;
    } finally {
      clearInterval(timer);
    }
  };
  const counts = emptyCounts();
  const problems: RebuildProblem[] = [];
  let builds = 0;
  let avBuilds = 0;
  let quota = false;
  let handled = input.after;
  const step = (
    stopped: "quota" | "budget" | "retry" | "deadline" | "lease-overrun" | null,
    done: boolean,
  ): RebuildStep => ({
    ok: true,
    counts,
    problems,
    done,
    next: handled,
    stopped,
  });
  const report = (problem: RebuildProblem) => {
    counts[problem.outcome]++;
    problems.push(problem);
  };
  try {
    const page = await bounded(() => store.mediaRebuildCandidates(build, { after: input.after }));
    for (const row of page.rows) {
      if (quota) {
        return step("quota", false);
      }
      if (control !== null) {
        if (handled !== input.after && now() - started >= REBUILD_CALL_BUDGET_MS) {
          return step(null, false);
        }
        await renew();
      }
      const [full, small] = await bounded(() =>
        Promise.all(MEDIA_VARIANTS.map((variant) => bucket.head(fileKey(row.token, variant)))),
      );
      if (row.av !== null) {
        const av = row.av;
        if (avComplete(av, full ?? null, small ?? null, input.stills === true)) {
          counts["skipped-existing"]++;
          handled = row.id;
          continue;
        }
        if (control === null) {
          const original = await bounded(() => bucket.head(originalKey(row.id)));
          if (original === null) {
            report({ id: row.id, outcome: "original-missing" });
          } else {
            counts["would-build"]++;
          }
          handled = row.id;
          continue;
        }
        if (builds >= MAX_BUILDS_PER_CALL || avBuilds >= MAX_AV_BUILDS_PER_CALL) {
          return step(null, false);
        }
        builds++;
        avBuilds++;
        const outcome = await rebuildAv(
          {
            build,
            store,
            bucket,
            images: deps.images,
            now,
            authority: deps.authority,
            holder: control.holder,
            monthlyTransforms: deps.monthlyTransforms,
            monthlyUploads: deps.monthlyUploads ?? 0,
            stills: deps.stills ?? null,
            publish: input.stills === true,
            bounded: (work, end) => within(work, Math.min(end ?? deadline, deadline), now),
            settled,
          },
          row,
          av,
          full ?? null,
          small ?? null,
        );
        switch (outcome.kind) {
          case "refused":
            throw new Refused(outcome.code, outcome.message);
          case "budget":
            return step("budget", false);
          case "stop":
            return step(outcome.stopped, false);
          case "problem":
            report({
              id: row.id,
              outcome: outcome.outcome,
              ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
            });
            break;
          default:
            counts[outcome.kind] = (counts[outcome.kind] ?? 0) + 1;
        }
        handled = row.id;
        if (control.lost) {
          return step("lease-overrun", false);
        }
        continue;
      }
      if (full !== null && full !== undefined && small !== null && small !== undefined) {
        if (row.emoji) {
          const sizes = { full: full.size, small: small.size };
          const kept = await bounded(() => existingEmoji(deps, row, sizes, control === null));
          if (kept === "quota") {
            return step("quota", false);
          }
          if (kept !== null) {
            report({ id: row.id, outcome: "failed", detail: kept });
            handled = row.id;
            continue;
          }
        }
        const tagged = readPreview(small);
        if (tagged === "none" || (tagged !== "invalid" && agrees(row.preview, tagged))) {
          counts["skipped-existing"]++;
          handled = row.id;
          continue;
        }
        if (tagged !== "invalid") {
          if (control === null) {
            counts["would-build"]++;
            handled = row.id;
            continue;
          }
          if (builds >= MAX_BUILDS_PER_CALL) {
            return step(null, false);
          }
          const recorded = await bounded<RebuildRecord>(
            async () =>
              await store.recordMediaRebuildSmall(build, {
                authority: deps.authority,
                holder: control.holder,
                id: row.id,
                token: row.token,
                small: { width: tagged.width, height: tagged.height },
                blurhash: tagged.blurhash,
              }),
          );
          if (recorded.status === "denied") {
            throw new Refused("wrong-authority", recorded.reason);
          }
          if (recorded.status === "lease-lost") {
            throw new Refused("rebuild-lease-lost", "the rebuild lease expired during the call");
          }
          if (recorded.status !== "meta") {
            builds++;
            counts[recorded.status === "ok" ? "built" : "gone"]++;
            handled = row.id;
            continue;
          }
        }
      }
      if (control !== null && builds >= MAX_BUILDS_PER_CALL) {
        return step(null, false);
      }
      const original = await bounded(() =>
        bucket.get(
          originalKey(row.id),
          control === null ? { range: { offset: 0, length: SIGNATURE_BYTES } } : undefined,
        ),
      );
      if (original === null) {
        report({ id: row.id, outcome: "original-missing" });
        handled = row.id;
        continue;
      }
      if (original.size > IMAGE_SIZE_LIMIT) {
        await original.body.cancel();
        report({ id: row.id, outcome: "failed", detail: "too_large" });
        handled = row.id;
        continue;
      }
      const bytes = new Uint8Array(await bounded(() => original.arrayBuffer()));
      const type = sniffImageType(bytes);
      if (type === null) {
        report({ id: row.id, outcome: "failed", detail: "unsupported" });
        handled = row.id;
        continue;
      }
      if (row.emoji && emojiInputSizeProblem(original.size, type) !== null) {
        report({ id: row.id, outcome: "failed", detail: "emoji-input" });
        handled = row.id;
        continue;
      }
      if (servedTypeOf(type) !== row.contentType) {
        report({ id: row.id, outcome: "type-mismatch", detail: `${type} is served as ${servedTypeOf(type)}` });
        handled = row.id;
        continue;
      }
      if (control === null) {
        counts["would-build"]++;
        handled = row.id;
        continue;
      }
      builds++;
      if (row.emoji) {
        const inspected = await bounded(() => inspectImage(deps.images, bytes));
        if (!inspected.ok && inspected.reason === "quota") {
          return step("quota", false);
        }
        if (!inspected.ok || emojiInputProblem(bytes, inspected.info) !== null) {
          report({ id: row.id, outcome: "failed", detail: "emoji-input" });
          handled = row.id;
          continue;
        }
      }
      const charged = await bounded<RebuildCharge>(
        async () =>
          await store.chargeMediaRebuild(build, {
            authority: deps.authority,
            holder: control.holder,
            id: row.id,
            limit: deps.monthlyTransforms,
          }),
      );
      if (charged.status === "denied") {
        throw new Refused("wrong-authority", charged.reason);
      }
      if (charged.status === "lease-lost") {
        throw new Refused("rebuild-lease-lost", "the rebuild lease expired during the call");
      }
      if (charged.status === "budget_exhausted") {
        return step("budget", false);
      }
      const processed = await bounded(() =>
        processImage(
          deps.images,
          bytes,
          row.emoji ? {} : { blurhash: { end: deadline, now }, ...(row.role === null ? {} : { role: row.role }) },
        ),
      );
      if (!processed.ok) {
        if (processed.reason === "quota") {
          return step("quota", false);
        }
        report({ id: row.id, outcome: "failed", detail: processed.detail ?? processed.reason });
        handled = row.id;
        continue;
      }
      if (processed.blurhashStop === "deadline") {
        throw new DeadlinePassed();
      }
      quota = processed.blurhashStop === "quota";
      const { full: built, small: preview } = processed.image;
      if (built.contentType !== row.contentType || preview.contentType !== row.contentType) {
        report({ id: row.id, outcome: "type-mismatch", detail: `re-encoded as ${built.contentType}` });
        handled = row.id;
        continue;
      }
      if (row.emoji && emojiOutputProblem(processed.image) !== null) {
        report({ id: row.id, outcome: "failed", detail: "emoji-output" });
        handled = row.id;
        continue;
      }
      const recorded = await bounded<RebuildRecord>(
        async () =>
          await store.recordMediaRebuild(build, {
            authority: deps.authority,
            holder: control.holder,
            id: row.id,
            token: row.token,
            contentType: built.contentType,
            original: { width: built.width, height: built.height },
            small: { width: preview.width, height: preview.height },
            animated: built.animated,
            blurhash: processed.image.blurhash,
          }),
      );
      if (recorded.status === "denied") {
        throw new Refused("wrong-authority", recorded.reason);
      }
      if (recorded.status === "lease-lost") {
        throw new Refused("rebuild-lease-lost", "the rebuild lease expired during the call");
      }
      if (recorded.status === "gone") {
        counts.gone++;
        handled = row.id;
        continue;
      }
      const keys = [fileKey(row.token, "full"), fileKey(row.token, "small")] as const;
      await settled(() => bucket.put(keys[0], built.bytes, { httpMetadata: { contentType: built.contentType } }));
      await settled(() =>
        bucket.put(keys[1], preview.bytes, {
          httpMetadata: { contentType: preview.contentType },
          customMetadata: smallMetadata(preview, processed.image.blurhash),
        }),
      );
      const finished = await bounded<RebuildFinish>(
        async () =>
          await store.finishMediaRebuild(build, {
            authority: deps.authority,
            holder: control.holder,
            id: row.id,
            token: row.token,
          }),
      );
      if (finished.status === "denied") {
        throw new Refused("wrong-authority", finished.reason);
      }
      if (finished.status === "lease-lost") {
        throw new Refused("rebuild-lease-lost", "the rebuild lease expired during the call");
      }
      if (finished.status === "gone") {
        await settled(() => bucket.delete([...keys]));
        counts.gone++;
      } else {
        counts.built++;
      }
      handled = row.id;
      if (control.lost) {
        return step("lease-overrun", false);
      }
    }
    if (quota) {
      return step("quota", false);
    }
    handled = page.next;
    return step(null, page.done);
  } catch (error) {
    if (error instanceof Overrun || (error instanceof DeadlinePassed && control?.lost === true)) {
      return step("lease-overrun", false);
    }
    if (error instanceof DeadlinePassed) {
      return step("deadline", false);
    }
    if (error instanceof Refused) {
      return { ok: false, code: error.code, message: error.message };
    }
    throw error;
  }
}

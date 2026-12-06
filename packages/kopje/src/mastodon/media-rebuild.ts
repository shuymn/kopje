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

// Rebuilds the served files of local media from their originals (domain/media-rebuild.ts), one bounded call at a time
// from /admin/media/rebuild; the CLI (`kopje-admin media-rebuild`) follows the cursor to the end. A row whose two files
// exist is skipped, so running it again resumes; except an image row whose `small` carries smallMetadata facts that
// disagree with the row (RebuildRow.preview): the row takes them in the Store (recordRebuildSmall, counted `built`),
// with no Images call, charge or R2 write. A `small` whose metadata is not a valid set (readPreview), or a row whose
// meta cannot take the facts in place (recordRebuildSmall's `meta`), is built as a missing file is, charged. Each
// counts once toward MAX_BUILDS_PER_CALL.
//
// A call that writes runs only while nothing can delete media (the Store unpublished after a verified import, or in
// readonly maintenance that began at least REBUILD_SETTLE_MS ago; otherwise `rebuild-needs-readonly` or
// `rebuild-settling`), and holds the Store's rebuild lease, so one call runs at a time (`rebuild-busy`) and, while it
// runs, the Store refuses every media-deleting write, leaving maintenance, imports, resets and publication. The env
// MAINTENANCE is not seen by the Store: the operator must not change it during a rebuild. A dry run writes nothing and
// takes no lease.
//
// The lease (REBUILD_LEASE_MS, at the Store's clock) is renewed before each row. Within a row, steps without a lasting
// effect (R2 reads, Images, Store calls, whose writes check the lease again) are given up LEASE_MARGIN_MS before the
// renewed lease would end; R2 writes and deletes are never given up: each is awaited to completion while a heartbeat
// renews the lease every REBUILD_HEARTBEAT_MS, so the lease does not end under a write the call started. Every renewal,
// confirmation and the release name the generation of the call's take, and succeed only while that generation is the
// live lease, so a late renewal changes nothing. Each heartbeat is given up after REBUILD_HEARTBEAT_STALL_MS, which
// says nothing of the lease, and the next one is sent on time. Each write or delete starts only after the heartbeats in
// flight have settled and the Store confirms the lease is still this call's with at least LEASE_MARGIN_MS of its grant
// left as this call's clock reads it after the reply; once a renewal or that check fails, the call starts no further
// write, reports `lease-overrun` and does not release the lease. A call that gave up a step keeps the lease until it
// expires.
//
// Accepted limit (docs/threat-model.md MEDIA-2): R2 cannot check a generation, so a write already pending when its
// call's lease ended can land after a newer holder's write of the same key; what an overlap leaves per file is stated
// there. An image's `small` carries its own facts (smallMetadata) so the next call can converge the row on the one
// stored last; a blurhash is recorded only where one was measured from that `small`.
//
// Per row: at most two R2 reads, seven Images calls (an emoji's: the preflight info() and processImage's five; any
// other row's: processImage's six, its preview's RGBA included, or seven for a header made again as a still) and five
// Store calls, each given up within the lease, then at most three R2 writes, each awaited; for a row whose preview
// facts are recorded from its `small`, two R2 heads, an emoji's ranged read and info() (existingEmoji), and two Store
// calls, then the build's when its meta cannot take them.
//
// A row that lacks a file: its original is read from originals/<id>; its type must be the row's content_type (its URLs
// name that type, so a mismatch is reported, never rewritten); the instance's transformation budget is charged
// (domain/media-rebuild.ts chargeRebuild); processImage re-encodes it as an upload does (MEDIA-3), in its avatar or
// header shape where its own account names it (RebuildRow.role), with a blurhash for a non-emoji row (its RGBA output
// given up with the row's other steps or after RGBA_CALL_MS); the Store records the real sizes and the blurhash,
// keeping the stored one when there is none; only then are files/<token>/{full,small} written; and once both writes
// have completed finishRebuild sets the account's statics if the row is still live, or the files are deleted again
// (defence in depth: nothing deletes rows while the rebuild may run). Images refusing for quota (9422) or the monthly
// budget being spent stops the call; a 9422 from the RGBA output stops it after the row is built without a new
// blurhash.
//
// A custom emoji's image (RebuildRow.emoji) is held to the limits of platform/emoji-image.ts, each a per-row `failed`
// problem that retains the row and writes nothing: existing files past their byte limits (emoji-too-large) or, in a
// real run, a served image whose actual edges or type are not an emoji's (emoji-actual); an original past the input
// size or not an input type (emoji-input, before any charge, a dry run included); its edges by the free info()
// (emoji-input, before the charge); and the re-encoded files (emoji-output, after the charge, which stays spent). A dry
// run is a size and signature preflight only.
//
// A video or audio row is rebuilt by mastodon/media-rebuild-av.ts within this call's lease and fences. `stills`
// (`kopje-admin media-rebuild --stills`) also gives a still to video rows that have none.
//
// Bounds per call: one listing (at most SCAN_WINDOW rows scanned, REBUILD_PAGE candidates) and at most
// MAX_BUILDS_PER_CALL build attempts, one at a time (an image original is at most 16 MB), of which at most
// MAX_AV_BUILDS_PER_CALL are video or audio rows (each within REBUILD_AV_MS), so a call stays within a request's
// subrequests and memory. Once the call has moved its cursor past a row, no further row is looked at after
// REBUILD_CALL_BUDGET_MS; the check comes first in each row's turn, and the call answers with `next` at the last row
// handled. A row already started runs to its end, so a call answers within the budget and one row, inside the 300
// seconds Node's fetch waits for response headers by default (undici's headersTimeout), which kopje-admin uses.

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
      // `next` null: from the start.
      done: boolean;
      next: string | null;
      // deadline: the lease is kept until it expires; lease-overrun: it is not released. retry: a failure a later call
      // may not see (busy, unavailable, transient); the row it stopped at is the next call's first.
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
  // `stills` is null without the media processor's binding.
  monthlyUploads?: number;
  stills?: Omit<StillMaker, "remote"> | null;
  holder?: string;
  heartbeatMs?: number;
  heartbeatStallMs?: number;
};

// This call no longer holds the lease: it starts no further R2 write.
class Overrun extends Error {}

class Refused extends Error {
  constructor(
    readonly code: "wrong-authority" | "rebuild-lease-lost",
    message: string,
  ) {
    super(message);
  }
}

// Counted only once a video falls back, so an answer with no video or audio row is the image-only one.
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

// Its own edges and the blurhash measured from it, "" when none was (an emoji's, a failed or 9422 RGBA output): never
// the row's stored hash, which nothing measured from these bytes. A change of this format makes an older version build
// every tagged row once (readPreview's "invalid").
export function smallMetadata(
  preview: { width: number; height: number },
  measured: string | null,
): Record<string, string> {
  return metadataOf({ width: preview.width, height: preview.height, blurhash: storedBlurhash(measured) });
}

type PreviewFacts = { width: number; height: number; blurhash: string | null };

const EDGE = /^[1-9][0-9]{0,5}$/;

// "none" when it has none of smallMetadata's keys (an upload's, a thumbnail's, an emoji upload's); the facts when all
// three are valid (edges decimal integers from 1, blurhash "" or one storedBlurhash keeps as it is); else "invalid".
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
    // Kept when a step was given up (it may still land) or when the lease could not be renewed under a write.
    const keep = result?.ok === true && (result.stopped === "deadline" || result.stopped === "lease-overrun");
    if (!keep && !control.lost) {
      await within(() => lease(true), now() + LEASE_MARGIN_MS, now).catch(() => {});
    }
  }
}

// `renewals`: the heartbeats in flight; the next write's confirmation waits for them, so a renewal that fails is seen
// before any further write starts.
type Lease = {
  holder: string;
  lease: (release: boolean) => Promise<RebuildLeaseResult>;
  lost: boolean;
  renewals: Set<Promise<void>>;
};

// Why an emoji whose two files exist may not stay published, or null. In a real run its served image is read within
// EMOJI_IMAGE_LIMIT bytes and judged by the free info(): the trigger of 0055 holds only the recorded edges
// (meta.original), which an import may misstate. Nothing is charged, rewritten or deleted; quota stops the call. A dry
// run checks sizes only.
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
  // The deadline follows the time the Store grants.
  const renew = async (): Promise<number> => {
    const asked = now();
    const renewed = await within(() => control!.lease(false), deadline, now);
    if (renewed.status !== "ok") {
      throw new Refused("rebuild-lease-lost", "the rebuild lease could not be renewed");
    }
    deadline = asked + renewed.remainingMs - LEASE_MARGIN_MS;
    return renewed.remainingMs;
  };
  // Started only while the Store confirms this call holds the lease, then never given up; a failed renewal meanwhile
  // marks it lost.
  const settled = async <T>(start: () => Promise<T>): Promise<T> => {
    if (control === null) {
      return start();
    }
    // Heartbeats of an earlier write may still be in flight: their answers count before this write's confirmation.
    if (control.renewals.size > 0) {
      await within(() => Promise.all(control.renewals), deadline, now);
    }
    if (control.lost) {
      throw new Overrun();
    }
    const asked = now();
    const owned = await within(() => control.lease(false), deadline, now);
    // The grant ran from no earlier than `asked`: a reply with less than LEASE_MARGIN_MS of it left, as this call's
    // clock reads it after the await, may be of a lease that has ended since.
    if (owned.status !== "ok" || asked + owned.remainingMs - now() < LEASE_MARGIN_MS) {
      control.lost = true;
    }
    // A renewal that failed during the confirmation stops the write too.
    if (control.lost) {
      throw new Overrun();
    }
    const work = start();
    const stall = deps.heartbeatStallMs ?? REBUILD_HEARTBEAT_STALL_MS;
    // One given up (DeadlinePassed) says nothing of the lease; one the Store refuses, or that fails, marks it lost.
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
  // Images answered 9422 to a row's RGBA output: the call stops once that row is handled.
  let quota = false;
  // A stop leaves the row it stopped at for the next call.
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
        // A valid tag that disagrees with the row: Store only. An invalid one is built as a row missing a file.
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
          // `meta`: the row's meta cannot take the facts in place, so the row is built below, counted there once.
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
      // Also for a ranged read: a dry run reports what the real run would.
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
      // Before anything is charged; a dry run stops here.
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
      // Before anything is charged (its codec errors classified as processImage classifies them).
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
      // The call stops after this row, so no further row is charged.
      quota = processed.blurhashStop === "quota";
      const { full: built, small: preview } = processed.image;
      if (built.contentType !== row.contentType || preview.contentType !== row.contentType) {
        report({ id: row.id, outcome: "type-mismatch", detail: `re-encoded as ${built.contentType}` });
        handled = row.id;
        continue;
      }
      // Judged before any write; the charge is spent.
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
      // If the row went while the files were written, they are deleted again so nothing serves them.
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

import { probeImageTag, PROBE_RETRY_MS } from "../domain/media-probes";
import {
  avMetaFits,
  type RebuildProbeClaim,
  type RebuildAv,
  type RebuildCharge,
  type RebuildRecord,
  type RebuildRow,
} from "../domain/media-rebuild";
import {
  AV_OUTPUT_LIMIT,
  AvRefusal,
  type AvType,
  avVerifier,
  STILL_OUTPUT_LIMIT,
  verifyStill,
} from "../platform/av-bytes";
import { DeadlinePassed, within } from "../platform/deadline";
import { toHex } from "../platform/hex";
import {
  type ImageCodec,
  type Size,
  stillBlurhash,
  stillEncodes,
  stillPreview,
  stillWebpSize,
} from "../platform/images";
import { fileKey, originalKey, probeInputKey } from "../platform/media-files";
import type { ProbeVerdict, StillMaker, StillOutcome } from "../platform/media-transcoder";
import type { ImportAuthority } from "../platform/store-admin";
import type { StoreStub } from "../platform/store-client";
import { storedBlurhash } from "../platform/stored-bounds";
import { imagesVerdict, NOT_STARTED, pngSize, stillProbeVerdict } from "./media-activation";

// The media rebuild of a video or audio row, within media-rebuild.ts's call, lease and fences (MEDIA-2, MEDIA-3;
// docs/threat-model.md): `full` is the original streamed through the output verifier, and a video's `small` is a still
// the media processor makes or an existing one adopted. A row whose still cannot be made for good falls back to the
// poster; any other failure stops the call at the row.

export const REBUILD_AV_MS = 120_000;
const AV_COPY_MS = 60_000;
const AV_PROBE_MS = 60_000;
const AV_STILL_MS = 75_000;
export const MAX_AV_BUILDS_PER_CALL = 1;
export { PROBE_RETRY_MS };

export type AvCall = {
  build: string;
  store: StoreStub;
  bucket: R2Bucket;
  images: ImageCodec;
  now: () => number;
  authority: ImportAuthority;
  holder: string;
  monthlyTransforms: number;
  monthlyUploads: number;
  stills: Omit<StillMaker, "remote"> | null;
  publish: boolean;
  bounded: <T>(work: () => Promise<T>, end?: number) => Promise<T>;
  settled: <T>(start: () => Promise<T>) => Promise<T>;
};

export type AvOutcome =
  | { kind: "built" | "fallback" | "gone" }
  | { kind: "problem"; outcome: "original-missing" | "type-mismatch" | "failed"; detail?: string }
  | { kind: "refused"; code: "wrong-authority" | "rebuild-lease-lost"; message: string }
  | { kind: "budget" }
  | { kind: "stop"; stopped: "retry" | "quota" };

const RETRY: AvOutcome = { kind: "stop", stopped: "retry" };
const QUOTA: AvOutcome = { kind: "stop", stopped: "quota" };

const FALLBACK: unique symbol = Symbol("fallback");
type Fallback = typeof FALLBACK;

// Only the container's refusal of the input itself is about the row (the fallback); any other failure stops the call.
function stillFailure(made: Extract<StillOutcome, { ok: false }>): Fallback | AvOutcome {
  if (made.pending === true) {
    throw new DeadlinePassed();
  }
  if (made.input !== undefined) {
    return FALLBACK;
  }
  return made.failure === "input-missing" ? { kind: "problem", outcome: "original-missing" } : RETRY;
}

type StillFacts = Size & { blurhash: string | null };

export function metadataOf(facts: StillFacts): Record<string, string> {
  return { width: String(facts.width), height: String(facts.height), blurhash: facts.blurhash ?? "" };
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function avComplete(av: RebuildAv, full: R2Object | null, small: R2Object | null, publish: boolean): boolean {
  if (full === null) {
    return false;
  }
  if (av.kind === "audio" || (!av.preview && !publish)) {
    return true;
  }
  if (!av.preview || small === null || av.small === null) {
    return false;
  }
  const { width, height } = av.small;
  if (!positive(width) || !positive(height)) {
    return false;
  }
  const expected = metadataOf({ width, height, blurhash: av.blurhash });
  const seen = small.customMetadata ?? {};
  return seen.width === expected.width && seen.height === expected.height && seen.blurhash === expected.blurhash;
}

export async function rebuildAv(
  call: AvCall,
  row: RebuildRow,
  av: RebuildAv,
  full: R2Object | null,
  small: R2Object | null,
): Promise<AvOutcome> {
  const end = call.now() + REBUILD_AV_MS;
  const stage = (ms: number) => Math.min(end, call.now() + ms);
  if (full === null) {
    const copied = await copyFull(call, row, av, stage(AV_COPY_MS));
    if (copied !== null) {
      return copied;
    }
  }
  if (av.kind === "audio" || (!av.preview && !call.publish)) {
    return { kind: "built" };
  }
  let facts: StillFacts | AvOutcome | Fallback;
  if (!avMetaFits(av, { width: 1, height: 1 })) {
    facts = FALLBACK;
  } else if (small !== null) {
    facts = await adopt(call, row, av, end);
  } else {
    facts = await make(call, row, av, end, stage);
  }
  if (facts === FALLBACK) {
    return fallBack(call, row, av);
  }
  if ("kind" in facts) {
    return facts;
  }
  const recorded = await call.bounded<RebuildRecord>(
    async () =>
      await call.store.recordMediaRebuildStill(call.build, {
        authority: call.authority,
        holder: call.holder,
        id: row.id,
        token: row.token,
        small: { width: facts.width, height: facts.height },
        blurhash: facts.blurhash,
        publish: !av.preview,
      }),
  );
  if (recorded.status === "denied" || recorded.status === "lease-lost") {
    return refusedBy(recorded);
  }
  if (recorded.status === "meta") {
    return fallBack(call, row, av);
  }
  return { kind: recorded.status === "gone" ? "gone" : "built" };
}

async function fallBack(call: AvCall, row: RebuildRow, av: RebuildAv): Promise<AvOutcome> {
  if (av.preview) {
    const cleared = await call.bounded<RebuildRecord>(
      async () =>
        await call.store.fallbackMediaRebuild(call.build, {
          authority: call.authority,
          holder: call.holder,
          id: row.id,
          token: row.token,
        }),
    );
    if (cleared.status === "denied" || cleared.status === "lease-lost") {
      return refusedBy(cleared);
    }
    if (cleared.status === "gone") {
      return { kind: "gone" };
    }
  }
  return { kind: "fallback" };
}

function refusedBy(result: { status: "denied"; reason: string } | { status: "lease-lost" }): AvOutcome {
  return result.status === "denied"
    ? { kind: "refused", code: "wrong-authority", message: result.reason }
    : { kind: "refused", code: "rebuild-lease-lost", message: "the rebuild lease expired during the call" };
}

async function copyFull(call: AvCall, row: RebuildRow, av: RebuildAv, until: number): Promise<AvOutcome | null> {
  const original = await call.bounded(() => call.bucket.get(originalKey(row.id)), until);
  if (original === null) {
    return { kind: "problem", outcome: "original-missing" };
  }
  if (original.size > AV_OUTPUT_LIMIT) {
    await original.body.cancel();
    return { kind: "problem", outcome: "failed", detail: "too_large" };
  }
  const type = row.contentType as AvType;
  const verifier = avVerifier(type, original.size);
  let kindMismatch = false;
  // The last non-empty chunk waits for the verdict, so R2 gets every byte only of a file the verifier accepted; an
  // empty chunk cannot release it early.
  let held: Uint8Array | null = null;
  const hold = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (chunk.byteLength === 0) {
        return;
      }
      if (held !== null) {
        controller.enqueue(held);
      }
      held = chunk;
    },
    async flush(controller) {
      const verdict = await verifier.verdict;
      if (!verdict.ok) {
        throw new AvRefusal(verdict.rule);
      }
      if (verdict.facts.kind !== av.kind) {
        kindMismatch = true;
        throw new Error("kind");
      }
      if (held !== null) {
        controller.enqueue(held);
      }
    },
  });
  const aborted = new AbortController();
  const timer = setTimeout(() => aborted.abort(), Math.max(0, until - call.now()));
  const body = (original.body as ReadableStream<Uint8Array>)
    .pipeThrough(verifier.stream, { signal: aborted.signal })
    .pipeThrough(hold)
    .pipeThrough(new FixedLengthStream(original.size));
  const key = fileKey(row.token, "full");
  try {
    await call.settled(() => call.bucket.put(key, body, { httpMetadata: { contentType: type } }));
  } catch (error) {
    const late = aborted.signal.aborted;
    verifier.abort();
    const verdict = await verifier.verdict;
    if (late) {
      throw new DeadlinePassed();
    }
    if (kindMismatch) {
      return { kind: "problem", outcome: "type-mismatch", detail: `not ${av.kind}` };
    }
    if (!verdict.ok) {
      return { kind: "problem", outcome: "failed", detail: `verify:${verdict.rule}` };
    }
    throw error;
  } finally {
    clearTimeout(timer);
    aborted.abort();
  }
  if (
    !(await call.bounded<boolean>(
      async () => await call.store.mediaRebuildRowLive(call.build, { id: row.id, token: row.token }),
    ))
  ) {
    await call.settled(() => call.bucket.delete(key));
    return { kind: "gone" };
  }
  return null;
}

async function adopt(
  call: AvCall,
  row: RebuildRow,
  av: RebuildAv,
  end: number,
): Promise<StillFacts | AvOutcome | Fallback> {
  const key = fileKey(row.token, "small");
  const object = await call.bounded(
    () => call.bucket.get(key, { range: { offset: 0, length: STILL_OUTPUT_LIMIT + 1 } }),
    end,
  );
  if (object === null) {
    return { kind: "problem", outcome: "failed", detail: "small-invalid" };
  }
  if (object.size > STILL_OUTPUT_LIMIT) {
    await object.body.cancel();
    return { kind: "problem", outcome: "failed", detail: "small-invalid" };
  }
  const bytes = new Uint8Array(await call.bounded(() => object.arrayBuffer(), end));
  const size = stillWebpSize(bytes);
  if (size === null) {
    return { kind: "problem", outcome: "failed", detail: "small-invalid" };
  }
  if (!avMetaFits(av, size)) {
    return FALLBACK;
  }
  const meta = object.customMetadata ?? {};
  const given = meta.blurhash;
  if (
    meta.width === String(size.width) &&
    meta.height === String(size.height) &&
    given !== undefined &&
    (given === "" || storedBlurhash(given) === given)
  ) {
    return { ...size, blurhash: given === "" ? null : given };
  }
  const charged = await call.bounded<RebuildCharge>(
    async () =>
      await call.store.chargeMediaRebuild(call.build, {
        authority: call.authority,
        holder: call.holder,
        id: row.id,
        limit: call.monthlyTransforms,
      }),
  );
  if (charged.status === "denied" || charged.status === "lease-lost") {
    return refusedBy(charged);
  }
  if (charged.status === "budget_exhausted") {
    return { kind: "budget" };
  }
  const hashed = await call.bounded(() => stillBlurhash(call.images, bytes, size, { end, now: call.now }), end);
  if (hashed.stop === "deadline") {
    throw new DeadlinePassed();
  }
  if (hashed.stop === "quota") {
    return QUOTA;
  }
  if (hashed.stop === "failed") {
    return RETRY;
  }
  const facts = { ...size, blurhash: hashed.blurhash };
  await call.settled(() =>
    call.bucket.put(key, bytes, { httpMetadata: { contentType: "image/webp" }, customMetadata: metadataOf(facts) }),
  );
  return facts;
}

async function make(
  call: AvCall,
  row: RebuildRow,
  av: RebuildAv,
  end: number,
  stage: (ms: number) => number,
): Promise<StillFacts | AvOutcome | Fallback> {
  const stills = call.stills;
  if (stills === null) {
    return FALLBACK;
  }
  const probed = await probe(call, stills, stage);
  if (probed !== true) {
    return probed === false ? FALLBACK : probed;
  }
  const charged = await call.bounded<RebuildCharge>(
    async () =>
      await call.store.chargeMediaRebuild(call.build, {
        authority: call.authority,
        holder: call.holder,
        id: row.id,
        limit: call.monthlyTransforms,
        uploads: call.monthlyUploads,
      }),
  );
  if (charged.status === "denied" || charged.status === "lease-lost") {
    return refusedBy(charged);
  }
  if (charged.status === "budget_exhausted") {
    return FALLBACK;
  }
  const until = stage(AV_STILL_MS);
  const made = await call.bounded(() => stills.still(originalKey(row.id), until - call.now()), until);
  if (!made.ok) {
    return stillFailure(made);
  }
  if (verifyStill(made.png) !== null) {
    return FALLBACK;
  }
  const preview = await call.bounded(
    () =>
      stillPreview(call.images, made.png, pngSize(made.png), { end, now: call.now }, (work) =>
        within(work, end, call.now),
      ),
    end,
  );
  if (!preview.ok) {
    return preview.reason === "unsupported" ? FALLBACK : preview.reason === "quota" ? QUOTA : RETRY;
  }
  if (preview.blurhashStop === "deadline") {
    throw new DeadlinePassed();
  }
  if (preview.blurhashStop === "quota") {
    return QUOTA;
  }
  if (preview.blurhashStop === "failed") {
    return RETRY;
  }
  // Held to what an adopted small is held to, so a later call can adopt what this one writes.
  const size = stillWebpSize(preview.small.bytes);
  if (size === null || size.width !== preview.small.width || size.height !== preview.small.height) {
    return RETRY;
  }
  if (!avMetaFits(av, size)) {
    return FALLBACK;
  }
  const facts = { ...size, blurhash: preview.blurhash };
  await call.settled(() =>
    call.bucket.put(fileKey(row.token, "small"), preview.small.bytes, {
      httpMetadata: { contentType: "image/webp" },
      customMetadata: metadataOf(facts),
    }),
  );
  return facts;
}

async function probe(
  call: AvCall,
  stills: Pick<StillMaker, "probe" | "probeInput">,
  stage: (ms: number) => number,
): Promise<boolean | AvOutcome> {
  const claimed = await call.bounded<RebuildProbeClaim>(
    async () =>
      await call.store.claimMediaRebuildProbe(call.build, {
        authority: call.authority,
        holder: call.holder,
        build: call.build,
      }),
  );
  if (claimed.status === "denied" || claimed.status === "lease-lost") {
    return refusedBy(claimed);
  }
  if (claimed.status === "passed") {
    return true;
  }
  if (claimed.status === "cooldown") {
    const record = claimed.record;
    if (record === null) {
      return RETRY;
    }
    if (!record.ok) {
      return false;
    }
    return record.imagesVerified === false ? QUOTA : true;
  }
  const until = stage(AV_PROBE_MS);
  const key = probeInputKey(toHex(crypto.getRandomValues(new Uint8Array(16))));
  await call.settled(() => call.bucket.put(key, stills.probeInput));
  let verdict: ProbeVerdict;
  let image: string | null = null;
  try {
    const out = await call.bounded(() => stills.probe(key, until - call.now()), until);
    image = probeImageTag(out.image);
    if (!out.ok && out.pending === true) {
      throw new DeadlinePassed();
    }
    if (!out.ok && NOT_STARTED.has(out.failure)) {
      return RETRY;
    }
    const container = stillProbeVerdict(out);
    if (container.outcome !== "still") {
      verdict = container;
    } else {
      const png = container.png;
      const encoded = await call.bounded(
        () => stillEncodes(call.images, png, pngSize(png), (work) => within(work, until, call.now)),
        until,
      );
      verdict = imagesVerdict(encoded);
    }
  } finally {
    await call.settled(() => call.bucket.delete(key));
  }
  const recorded = await call.bounded(
    async () =>
      await call.store.recordMediaRebuildProbe(call.build, {
        authority: call.authority,
        holder: call.holder,
        result: {
          claim: claimed.claim,
          outcome: verdict.outcome,
          imagesVerified: verdict.outcome === "pass" && verdict.imagesVerified,
          imageTag: image,
        },
      }),
  );
  if (recorded.status === "denied" || recorded.status === "lease-lost") {
    return refusedBy(recorded);
  }
  if (recorded.status === "stale") {
    return RETRY;
  }
  if (verdict.outcome === "pass") {
    return verdict.imagesVerified ? true : QUOTA;
  }
  return verdict.outcome === "fail" ? false : RETRY;
}

import type { MonthlyTransforms } from "../domain/media";
import { NORMALIZE_PROFILE } from "../domain/media-probes";
import {
  allocate,
  type AvFacts,
  type AvWrite,
  encodeLeft,
  type Endpoint,
  T_PREVIEW_MIN,
  previewCut,
  type ProcessorFailure,
  R2_CALL_MS,
  remainingOf,
  STORE_CALL_MS,
  T_MIN_ENCODE,
  T_REPLY,
  T_STILL,
  transferCut,
} from "../domain/media-processing";
import { activationProbe, type ContainerControl, pngSize, stillActivationProbe } from "../mastodon/media-activation";
import { avVerifier, verifyStill } from "../platform/av-bytes";
import { inTime } from "../platform/deadline";
import { errorFields } from "../platform/error-message";
import { type ImageCodec, type Size, stillPreview } from "../platform/images";
import { fileKey, incomingKey, originalKey } from "../platform/media-files";
import {
  type NormalizeResult,
  type StillMaker,
  TranscoderUnavailable,
  type UploadProcessor,
} from "../platform/media-transcoder";
import type { StoreStub } from "../platform/store-client";

// The media processor's upload work and rounds (docs/media-processor.md, spec/media-upload). runUpload is an upload's
// D3-D7 in the processor's alarm (S4), on its clock: every wait from the container's start to D4 races the current
// stage's cut (`race`; R9 chooses its timing), and a result that arrives at or after its cut is cleaned up when it
// does. Nothing is retried.
// The rounds (jobs/scheduled.ts): dispatch (S12, S13), the probe round and the incoming/ orphan pass. Logs carry codes
// and stage times, never a body (DATA-5).

const MIB = 1024 * 1024;
// The multipart part size of the two output uploads (R2 parts but the last are of one size).
const PART_BYTES = 8 * MIB;

type UploadStore = Pick<
  StoreStub,
  "chargeAvPoster" | "completeAvUpload" | "confirmAvWrite" | "failNormalize" | "recordMediaInfrastructureFailure"
>;

export type UploadDeps = ContainerControl & {
  build: string;
  store: UploadStore;
  bucket: R2Bucket;
  images: ImageCodec;
  monthlyTransforms: MonthlyTransforms;
  now: () => number;
  wait: (ms: number) => Promise<void>;
};

export { R2_CALL_MS, STORE_CALL_MS } from "../domain/media-processing";

class StageCut extends Error {}

const CUT: unique symbol = Symbol("cut");

// On CUT, `late` is attached to `work` itself, so a value that arrives after the cut is cleaned up either way.
async function race<T>(
  deps: Pick<UploadDeps, "now" | "wait">,
  work: Promise<T>,
  end: number,
  late: (value: T) => unknown = () => {},
): Promise<T | typeof CUT> {
  work.catch(() => {});
  const left = end - deps.now();
  let settled: T | typeof CUT;
  try {
    settled = left <= 0 ? CUT : await Promise.race([work, deps.wait(left).then((): typeof CUT => CUT)]);
  } catch (error) {
    if (deps.now() < end) {
      throw error;
    }
    settled = CUT;
  }
  if (settled === CUT || deps.now() >= end) {
    work.then(late).catch(() => {});
    return CUT;
  }
  return settled;
}

async function bounded<T>(
  deps: Pick<UploadDeps, "now" | "wait">,
  work: Promise<T>,
  end: number,
  cut: AbortController,
  late?: (value: T) => unknown,
): Promise<T> {
  const settled = await race(deps, work, end, late);
  if (settled === CUT) {
    cut.abort();
    throw new StageCut();
  }
  return settled;
}

export type UploadJob = {
  id: string;
  token: string;
  startId: string;
  endpoint: Endpoint;
  inputBytes: number;
  deadline: number;
};

export type UploadEnd = { stopped: boolean };

type Verified = { facts: AvFacts; parts: [R2UploadedPart[], R2UploadedPart[]] };
type Preview = Size & { bytes: Uint8Array; blurhash: string | null };

export async function runUpload(deps: UploadDeps, job: UploadJob): Promise<UploadEnd> {
  const allocation = allocate(
    job.endpoint,
    deps.now(),
    job.deadline + (job.endpoint === "v1" ? T_REPLY : 0),
    job.inputBytes,
  );
  // By fixed variant, which logs name: full's key holds the file token (DATA-5).
  const uploads: { variant: "original" | "full"; upload: R2MultipartUpload }[] = [];
  const stage = { name: "start", at: deps.now() };
  const at = () => ({ id: job.id, stage: stage.name, ms: deps.now() - stage.at });
  const fail = async (cause: ProcessorFailure) => {
    try {
      await deps.store.failNormalize(deps.build, { id: job.id, startId: job.startId, cause });
    } catch (error) {
      console.warn({ event: "kopje.media.job.fail_failed", ...at(), ...errorFields(error) });
    }
  };
  // S7 `unavailable` with the container perhaps still running: awaited at most STORE_CALL_MS, so the invocation ends
  // and the alarm retries the stop (a late answer is ignored).
  const failLive = async () => {
    await race(deps, fail("unavailable"), deps.now() + STORE_CALL_MS);
  };
  // One that fails or does not answer within R2_CALL_MS is left to the bucket's lifecycle rule.
  const abortOne = async ({ variant, upload }: (typeof uploads)[number]) => {
    try {
      if ((await race(deps, upload.abort(), deps.now() + R2_CALL_MS)) === CUT) {
        console.warn({ event: "kopje.media.job.abort_failed", ...at(), variant, reason: "timeout" });
      }
    } catch (error) {
      console.warn({ event: "kopje.media.job.abort_failed", ...at(), variant, ...errorFields(error) });
    }
  };
  const abortUploads = async () => {
    await Promise.all(uploads.splice(0).map(abortOne));
  };
  const begin = async (
    variant: "original" | "full",
    key: string,
    options: R2MultipartOptions,
    end: number,
    cut: AbortController,
  ) => {
    const creating = deps.bucket.createMultipartUpload(key, options);
    const late = (upload: R2MultipartUpload) => abortOne({ variant, upload });
    const upload = await bounded(deps, creating, end, cut, late);
    uploads.push({ variant, upload });
    return upload;
  };
  // An unconfirmed stop records `unavailable` whatever the cause was.
  let unread: { file: ReadableStream<Uint8Array>; cut: AbortController } | null = null;
  const stopThen = async (cause: ProcessorFailure): Promise<UploadEnd> => {
    if (unread !== null) {
      unread.cut.abort();
      unread.file.cancel().catch(() => {});
      unread = null;
    }
    const [stopped] = await Promise.all([deps.stop(), abortUploads()]);
    if (!stopped) {
      console.warn({ event: "kopje.media.job.stop_failed", ...at() });
      await failLive();
      return { stopped: false };
    }
    console.warn({ event: "kopje.media.job.failed", ...at(), cause });
    await fail(cause);
    return { stopped: true };
  };
  try {
    // The container starts only before the job's deadline, and must be ready while T_MIN_ENCODE is left.
    const readyBy = encodeLeft(allocation, 0, "input") - T_MIN_ENCODE;
    if (deps.now() >= Math.min(job.deadline, readyBy)) {
      return await stopThen("timeout");
    }
    const port = await deps.ready(readyBy);
    if (port === null || port === "wrong" || port === "incompatible") {
      return await stopThen(deps.now() >= readyBy ? "timeout" : "unavailable");
    }
    stage.name = "input";
    stage.at = deps.now();
    const cut = new AbortController();
    const object = await bounded(deps, deps.bucket.get(incomingKey(job.id)), allocation.cuts.still, cut, (late) =>
      late?.body.cancel(),
    );
    if (object === null) {
      console.warn({ event: "kopje.media.job.input_missing", ...at() });
      return await stopThen("unavailable");
    }
    const workMs = allocation.cuts.still - deps.now();
    if (workMs <= T_STILL) {
      await race(deps, object.body.cancel(), allocation.cuts.still);
      return await stopThen("timeout");
    }
    const result = await bounded(
      deps,
      deps.normalize(port, {
        input: { body: object.body as ReadableStream<Uint8Array>, size: object.size },
        workMs,
        stillMs: T_STILL,
        signal: cut.signal,
      }),
      allocation.cuts.still,
      cut,
      (late) => (late.ok ? late.file.cancel().catch(() => {}) : undefined),
    );
    if (!result.ok) {
      console.warn({ event: "kopje.media.job.output_refused", ...at(), code: result.code, stages: result.stages });
      return await stopThen(result.outcome);
    }
    unread = { file: result.file, cut };
    stage.name = "output";
    stage.at = deps.now();
    const transferEnd = transferCut(allocation);
    const type = { httpMetadata: { contentType: result.type } };
    const original = await begin("original", originalKey(job.id), type, transferEnd, cut);
    const full = await begin("full", fileKey(job.token, "full"), type, transferEnd, cut);
    unread = null;
    const verified = await bounded(
      deps,
      verifyInto(result, [original, full], (write) => bounded(deps, write, transferEnd, cut)),
      transferEnd,
      cut,
    );
    if ("rule" in verified) {
      console.warn({ event: "kopje.media.job.output_refused", ...at(), rule: verified.rule, stages: result.stages });
      return await stopThen("verifier");
    }
    // A video's still; the adapter answers null for audio, which has none (Kopje-Still is a video's header).
    stage.name = "still";
    stage.at = deps.now();
    const previewEnd = previewCut(allocation, stage.at);
    // Optional: begun only with T_PREVIEW_MIN left; past its cut, or on its failure, the upload goes on with its
    // poster.
    let preview: Preview | null = null;
    if (previewEnd - deps.now() >= T_PREVIEW_MIN) {
      const asked = result.still().catch((error: unknown) => {
        console.warn({
          event: "kopje.media.job.preview_failed",
          ...at(),
          ...(error instanceof TranscoderUnavailable ? { reason: error.reason } : errorFields(error)),
        });
        return null;
      });
      const png = await race(deps, asked, previewEnd);
      if (png === CUT) {
        cut.abort();
        console.warn({ event: "kopje.media.job.cut", ...at() });
      } else if (png !== null && verifyStill(png) === null) {
        preview = await poster(deps, job, previewEnd, png);
      }
    }
    // D4.
    stage.name = "commit";
    stage.at = deps.now();
    if (!(await deps.stop())) {
      await abortUploads();
      console.warn({ event: "kopje.media.job.stop_failed", ...at() });
      await failLive();
      return { stopped: false };
    }
    const writes: [AvWrite, () => Promise<unknown>][] = [
      ["original", () => original.complete(verified.parts[0])],
      ["full", () => full.complete(verified.parts[1])],
    ];
    if (preview !== null) {
      const { bytes, width, height, blurhash } = preview;
      writes.push([
        "small",
        () =>
          deps.bucket.put(fileKey(job.token, "small"), bytes, {
            httpMetadata: { contentType: "image/webp" },
            customMetadata: { width: String(width), height: String(height), blurhash: blurhash ?? "" },
          }),
      ]);
    }
    for (const [write, start] of writes) {
      if (!(await granted(deps, job, write))) {
        // The job is not ours to write any more (deleted, past its deadline, restored, maintenance): what is left is
        // aborted, and what landed is the sweep's.
        await abortUploads();
        console.warn({ event: "kopje.media.job.write_refused", ...at(), write });
        return { stopped: true };
      }
      await start();
      if (write !== "small") {
        uploads.shift();
      }
    }
    const facts: AvFacts = { ...verified.facts, preview: preview === null ? null : previewFacts(preview) };
    const done = await deps.store.completeAvUpload(deps.build, {
      id: job.id,
      token: job.token,
      startId: job.startId,
      facts,
    });
    if (done.status !== "done") {
      console.warn({ event: "kopje.media.job.complete_refused", ...at(), status: done.status });
    }
    return { stopped: true };
  } catch (error) {
    if (error instanceof StageCut) {
      console.warn({ event: "kopje.media.job.cut", ...at() });
      return stopThen("timeout");
    }
    console.warn({
      event: "kopje.media.job.unavailable",
      ...at(),
      ...(error instanceof TranscoderUnavailable ? { reason: error.reason } : errorFields(error)),
    });
    return stopThen("unavailable");
  }
}

function previewFacts({ width, height, blurhash }: Preview): NonNullable<AvFacts["preview"]> {
  return { width, height, blurhash };
}

async function granted(deps: UploadDeps, job: UploadJob, write: AvWrite): Promise<boolean> {
  // Ends when S5 refuses, as it does from the job's deadline_at on the Store's clock (one media clock).
  for (;;) {
    const asked = deps.now();
    const grant = await deps.store.confirmAvWrite(deps.build, { id: job.id, startId: job.startId, write });
    if (grant.status !== "grant") {
      return false;
    }
    if (remainingOf(asked, grant.ms, deps.now()) > 0) {
      return true;
    }
  }
}

async function verifyInto(
  result: Extract<NormalizeResult, { ok: true }>,
  [original, full]: [R2MultipartUpload, R2MultipartUpload],
  within: <T>(write: Promise<T>) => Promise<T>,
): Promise<Verified | { rule: string }> {
  const { stream, verdict, abort } = avVerifier(result.type, result.length, { expectedDuration: result.duration });
  const parts: [R2UploadedPart[], R2UploadedPart[]] = [[], []];
  let buffer = new Uint8Array(PART_BYTES);
  let filled = 0;
  // An R2 part upload's rejection: R2's failure (unavailable), not the verifier's.
  let writeFailed: { error: unknown } | null = null;
  const flush = async () => {
    const part = buffer.subarray(0, filled);
    const number = parts[0].length + 1;
    const [a, b] = await within(Promise.all([original.uploadPart(number, part), full.uploadPart(number, part)])).catch(
      (error: unknown) => {
        writeFailed = { error };
        throw error;
      },
    );
    parts[0].push(a);
    parts[1].push(b);
    buffer = new Uint8Array(PART_BYTES);
    filled = 0;
  };
  const reader = result.file.pipeThrough(stream).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      let offset = 0;
      while (offset < value.byteLength) {
        const take = Math.min(PART_BYTES - filled, value.byteLength - offset);
        buffer.set(value.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === PART_BYTES) {
          await flush();
        }
      }
    }
  } catch {
    abort();
    if (writeFailed !== null) {
      // Not awaited: the failure is R2's whatever the body's cancel does.
      reader.cancel().catch(() => {});
      throw (writeFailed as { error: unknown }).error;
    }
  }
  const settled = await verdict;
  if (!settled.ok) {
    return { rule: settled.rule };
  }
  if (filled > 0) {
    await flush();
  }
  const { facts } = settled;
  if (facts.kind === "video" && result.type === "video/mp4") {
    const { kind, width, height, frameRate, duration, bitrate, bytes } = facts;
    return {
      facts: { contentType: "video/mp4", kind, width, height, frameRate, duration, bitrate, bytes, preview: null },
      parts,
    };
  }
  if (facts.kind === "audio" && result.type === "audio/mpeg") {
    const { kind, duration, bitrate, bytes } = facts;
    return { facts: { contentType: "audio/mpeg", kind, duration, bitrate, bytes, preview: null }, parts };
  }
  return { rule: "kind" };
}

// Images refusing a PNG verifyStill passed (9412, 9413, 9520) is an infrastructure failure, which has the probe round
// probe again; 9422 is not.
async function poster(deps: UploadDeps, job: UploadJob, end: number, png: Uint8Array): Promise<Preview | null> {
  const charging: Promise<{ status: string }> = deps.store.chargeAvPoster(deps.build, {
    id: job.id,
    startId: job.startId,
    monthlyTransforms: deps.monthlyTransforms,
  });
  const charged = await race(deps, charging, end);
  if (charged === CUT || charged.status !== "charged") {
    return null;
  }
  try {
    const made = await stillPreview(deps.images, png, pngSize(png), { end, now: deps.now }, (work) =>
      inTime(work, end, deps.now),
    );
    if (made.ok) {
      return { bytes: made.small.bytes, width: made.small.width, height: made.small.height, blurhash: made.blurhash };
    }
    if (made.reason === "unsupported") {
      console.warn({ event: "kopje.media.job.still_refused", id: job.id });
      await race(
        deps,
        deps.store.recordMediaInfrastructureFailure(deps.build, { profile: NORMALIZE_PROFILE, build: deps.build }),
        end,
      );
    }
  } catch (error) {
    console.warn({ event: "kopje.media.job.preview_failed", id: job.id, ...errorFields(error) });
  }
  return null;
}

export type MediaRoundDeps = {
  build: string;
  store: StoreStub;
  bucket: R2Bucket;
  processor: UploadProcessor | null;
  budget: number;
  stills: Pick<StillMaker, "probe" | "probeInput"> | null;
  images: ImageCodec;
  stillsBudget: number;
};

export async function mediaDispatchRound(deps: Pick<MediaRoundDeps, "build" | "store" | "processor">): Promise<void> {
  const round = await deps.store.mediaDispatchRound(deps.build);
  if ("status" in round) {
    return;
  }
  for (const { id, token, teardownId } of round.runs) {
    try {
      await deps.processor?.run(id, token, teardownId);
    } catch (error) {
      console.warn({ event: "kopje.media.dispatch.run_failed", id, ...errorFields(error) });
    }
  }
}

// Only with the binding and that profile's own budget positive, so an instance that has not turned a kind on starts no
// container for it.
export async function mediaProbeRound(deps: MediaRoundDeps): Promise<void> {
  const probes: (() => Promise<unknown>)[] = [];
  const { processor, stills } = deps;
  if (processor !== null && deps.budget > 0) {
    probes.push(() => activationProbe({ ...deps, processor }, true));
  }
  if (stills !== null && deps.stillsBudget > 0) {
    probes.push(() => stillActivationProbe({ ...deps, stills }, true));
  }
  const failures: unknown[] = [];
  for (const probe of probes) {
    await probe().catch((error: unknown) => void failures.push(error));
  }
  if (failures.length > 0) {
    throw failures[0];
  }
}

const INCOMING_PAGE = 1000;

// A failed delete throws before the checkpoint, so the cursor stays; the delete is idempotent.
export async function incomingOrphans(deps: Pick<MediaRoundDeps, "build" | "store" | "bucket">): Promise<void> {
  const claimed = await deps.store.incomingSweepClaim(deps.build);
  if (claimed.status !== "claimed") {
    return;
  }
  const listed = await deps.bucket.list({
    prefix: "incoming/",
    limit: INCOMING_PAGE,
    ...(claimed.cursor === "" ? {} : { cursor: claimed.cursor }),
  });
  const keys = listed.objects.map((object) => ({ key: object.key, uploaded: object.uploaded.getTime() }));
  const classified = await deps.store.incomingClassify(deps.build, { claim: claimed.claim, keys });
  if (classified.status !== "ok") {
    return;
  }
  if (classified.orphans.length > 0) {
    await deps.bucket.delete(classified.orphans);
  }
  await deps.store.incomingSwept(deps.build, {
    claim: claimed.claim,
    cursor: listed.truncated ? listed.cursor : "",
  });
}

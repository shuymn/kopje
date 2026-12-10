import { NORMALIZE_PROFILE, probeImageTag, type ProbeProfile, STILL_PROFILE } from "../domain/media-probes";
import { type AvType, type AvVerdict, avVerifier, verifyStill } from "../platform/av-bytes";
import { DeadlinePassed, within } from "../platform/deadline";
import { errorFields } from "../platform/error-message";
import { toHex } from "../platform/hex";
import { type ImageCodec, type Size, stillEncodes } from "../platform/images";
import { probeInputKey } from "../platform/media-files";
import {
  type NormalizeJob,
  type NormalizeResult,
  type ProbeVerdict,
  type StillMaker,
  type StillOutcome,
  TranscoderUnavailable,
  type UploadProcessor,
} from "../platform/media-transcoder";
import type { StoreStub } from "../platform/store-client";

// The activation probe of normalize@standard-4 and the still check of still@standard-1 (docs/media-processor.md).

export type ContainerControl = {
  ready: (by: number) => Promise<Fetcher | "wrong" | "incompatible" | null>;
  normalize: (port: Fetcher, job: NormalizeJob) => Promise<NormalizeResult>;
  stop: () => Promise<boolean>;
};

export function pngSize(png: Uint8Array): Size {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

// A probe answers `fail` only on positive evidence that the build is wrong (docs/media-processor.md's outcome table),
// `no-verdict` on anything else.

// planVideo's estimate of the packaged clip (container/server/plan.go) at estimateSafety; plan_test.go
// TestProbeClipEnvelope holds the two equal.
export const PROBE_ENVELOPE_MS = 2_284;
// The clip's way in before the encode, outside plan.go's arithmetic: a starting value until measured.
const PROBE_STAGES_MS = 1_000;
// Within the server's still_ms < work_ms.
const PROBE_STILL_MS = 5_000;
export const PROBE_FLOOR_MS = 2 * (PROBE_ENVELOPE_MS + PROBE_STAGES_MS);

export type ProbeStage = ProbeVerdict | { outcome: "still"; png: Uint8Array };

// Never stops the container: its owner does, so a late answer here touches no later probe's container.
export async function probeWork(
  deps: Pick<ContainerControl, "ready" | "normalize"> & { bucket: Pick<R2Bucket, "get">; now: () => number },
  key: string,
  deadline: number,
  workMs: number,
  signal?: AbortSignal,
): Promise<ProbeStage> {
  const left = () => Math.min(workMs, deadline - deps.now());
  try {
    const port = await deps.ready(deadline);
    if (port === "wrong" || port === "incompatible") {
      return { outcome: "fail", reason: port === "wrong" ? "healthz" : "protocol" };
    }
    if (port === null) {
      return { outcome: "no-verdict", reason: "ready" };
    }
    if (left() < PROBE_FLOOR_MS) {
      return { outcome: "no-verdict", reason: "budget" };
    }
    const object = await deps.bucket.get(key);
    if (object === null) {
      return { outcome: "no-verdict", reason: "input-missing" };
    }
    const workLeft = left();
    if (workLeft < PROBE_FLOOR_MS) {
      await object.body.cancel();
      return { outcome: "no-verdict", reason: "budget" };
    }
    const result = await deps.normalize(port, {
      input: { body: object.body as ReadableStream<Uint8Array>, size: object.size },
      workMs: workLeft,
      stillMs: Math.min(PROBE_STILL_MS, Math.floor(workLeft / 2)),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!result.ok) {
      return { outcome: "no-verdict", reason: `normalize:${result.code}` };
    }
    // Only a byte past the declared length or a verifier refusal is the build's; transport says nothing of it.
    const verified = await readOutput(result.file, result.type, result.length, result.duration);
    if (verified === "output-read" || verified === "output-short") {
      return { outcome: "no-verdict", reason: verified };
    }
    if (!verified.ok || result.kind !== "video") {
      return { outcome: "fail", reason: verified.ok ? "kind" : `output:${verified.rule}` };
    }
    const png = await result.still();
    if (png === null) {
      return { outcome: "no-verdict", reason: "no-still" };
    }
    if (verifyStill(png) !== null) {
      return { outcome: "fail", reason: "still" };
    }
    return { outcome: "still", png };
  } catch (error) {
    if (error instanceof TranscoderUnavailable) {
      return { outcome: error.evidence !== null ? "fail" : "no-verdict", reason: error.reason };
    }
    return { outcome: "no-verdict", reason: error instanceof DeadlinePassed ? "timeout" : "operation" };
  }
}

async function readOutput(
  file: ReadableStream<Uint8Array>,
  type: AvType,
  length: number,
  duration: number,
): Promise<AvVerdict | "output-read" | "output-short"> {
  const { stream, verdict, abort } = avVerifier(type, length, { expectedDuration: duration });
  void stream.readable.pipeTo(new WritableStream()).catch(() => {});
  const writer = stream.writable.getWriter();
  writer.closed.catch(() => {});
  const reader = file.getReader();
  const refused = verdict.then((settled) => ({ refused: settled }));
  const stop = () => {
    reader.cancel().catch(() => {});
    writer.abort().catch(() => {});
    abort();
  };
  let bytes = 0;
  for (;;) {
    let next: ReadableStreamReadResult<Uint8Array> | { refused: AvVerdict };
    try {
      next = await Promise.race([reader.read(), refused]);
    } catch {
      stop();
      return "output-read";
    }
    if ("refused" in next) {
      stop();
      return next.refused;
    }
    if (next.done) {
      if (bytes < length) {
        stop();
        return "output-short";
      }
      await writer.close().catch(() => {});
      return verdict;
    }
    bytes += next.value.byteLength;
    if (bytes > length) {
      stop();
      return { ok: false, rule: "length" };
    }
    await writer.write(next.value).catch(() => {});
  }
}

export async function probeFinish(
  stage: ProbeStage,
  stopped: boolean,
  images: ImageCodec,
  deadline: number,
  now: () => number,
): Promise<ProbeVerdict> {
  if (stage.outcome !== "still") {
    return stage;
  }
  if (!stopped) {
    return { outcome: "no-verdict", reason: "destroy" };
  }
  try {
    const encoded = await stillEncodes(images, stage.png, pngSize(stage.png), (work) => within(work, deadline, now));
    return imagesVerdict(encoded);
  } catch (error) {
    return { outcome: "no-verdict", reason: error instanceof DeadlinePassed ? "timeout" : "operation" };
  }
}

export function stillProbeVerdict(out: StillOutcome): ProbeStage {
  if (!out.ok) {
    return { outcome: out.evidence !== undefined ? "fail" : "no-verdict", reason: out.failure };
  }
  return verifyStill(out.png) !== null ? { outcome: "fail", reason: "still" } : { outcome: "still", png: out.png };
}

export function imagesVerdict(encoded: Awaited<ReturnType<typeof stillEncodes>>): ProbeVerdict {
  if (encoded === "passed" || encoded === "quota") {
    return { outcome: "pass", imagesVerified: encoded === "passed" };
  }
  if (encoded === "refused") {
    return { outcome: "fail", reason: "images" };
  }
  return { outcome: "no-verdict", reason: encoded === "bad-output" ? "images-output" : "images" };
}

type ProbeStore = Pick<StoreStub, "claimMediaProbe" | "recordMediaProbeResult">;

// Each probe step ends at the earlier of PROBE_ROUTE_MS from the request's arrival and its own bound. They add up to
// 290 s, under the 300 s the CLI's fetch waits for headers (undici's headersTimeout).
export const PROBE_COPY_MS = 5_000;
export const PROBE_CALL_MS = 245_000;
export const PROBE_STORE_MS = 10_000;
export const PROBE_BODY_MS = 5_000;
export const PROBE_ROUTE_MS = PROBE_BODY_MS + 3 * PROBE_STORE_MS + 2 * PROBE_COPY_MS + PROBE_CALL_MS;
const STILL_CHECK_CALL_MS = 85_000;

export const NOT_STARTED: ReadonlySet<string> = new Set(["busy", "storage", "storage-late"]);

type Wait = (ms: number) => Promise<void>;
const timerWait: Wait = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const OVER: unique symbol = Symbol("over");

// A value settling at or past its cut is OVER, so a late answer starts no later step; a write the step issued may still
// commit, under its claim's fence.
export function probeSteps(
  end: number,
  now: () => number,
  wait: Wait = timerWait,
  retain: (work: Promise<unknown>) => void = () => {},
) {
  return async <P extends PromiseLike<unknown>>(
    start: () => P,
    ms: number,
    options: { cleanup?: boolean } = {},
  ): Promise<Awaited<P> | typeof OVER> => {
    if (options.cleanup !== true && now() >= end) {
      return OVER;
    }
    const running = Promise.resolve().then(start) as Promise<Awaited<P>>;
    running.catch(() => {});
    if (options.cleanup === true) {
      retain(running);
    }
    const cut = Math.min(end, now() + ms);
    const late = () => options.cleanup !== true && now() >= cut;
    let settled: Awaited<P> | typeof OVER;
    try {
      settled = await Promise.race([running, wait(Math.max(0, cut - now())).then((): typeof OVER => OVER)]);
    } catch (error) {
      if (late()) {
        return OVER;
      }
      throw error;
    }
    return settled !== OVER && late() ? OVER : settled;
  };
}
type Step = ReturnType<typeof probeSteps>;

async function putCopy(
  step: Step,
  bucket: Pick<R2Bucket, "put" | "delete">,
  key: string,
  input: Uint8Array,
  retain: (work: Promise<unknown>) => void,
) {
  let put: Promise<unknown> | null = null;
  if ((await step(() => (put = bucket.put(key, input)), PROBE_COPY_MS)) !== OVER) {
    return true;
  }
  if (put !== null) {
    retain(
      (put as Promise<unknown>).then(
        () => bucket.delete(key).catch(() => {}),
        () => {},
      ),
    );
  }
  return false;
}

async function dropCopy(step: Step, bucket: Pick<R2Bucket, "delete">, key: string): Promise<void> {
  try {
    if ((await step(() => bucket.delete(key), PROBE_COPY_MS, { cleanup: true })) === OVER) {
      console.warn({ event: "kopje.media.probe.copy_failed", step: "delete", reason: "timeout" });
    }
  } catch (error) {
    console.warn({ event: "kopje.media.probe.copy_failed", step: "delete", ...errorFields(error) });
  }
}

export type ProbeRun =
  | { status: "recorded"; verdict: ProbeVerdict }
  | { status: "not_started"; verdict: ProbeVerdict }
  | { status: "cooldown"; retryAt: number }
  | { status: "not_due" }
  | { status: "stale"; verdict: ProbeVerdict }
  | { status: "unconfirmed"; verdict: ProbeVerdict | null };

type ProbeDeps = {
  build: string;
  store: ProbeStore;
  bucket: Pick<R2Bucket, "put" | "delete">;
  wait?: Wait;
  now?: () => number;
  end?: number;
  retain?: (work: Promise<unknown>) => void;
};

export function activationProbe(deps: ProbeDeps & { processor: UploadProcessor }, due: boolean): Promise<ProbeRun> {
  return claimedProbe(deps, NORMALIZE_PROFILE, due, (step, retain) => {
    const key = probeInputKey(toHex(crypto.getRandomValues(new Uint8Array(16))));
    const probed = (async (): Promise<ProbeVerdict & { image?: string | null }> => {
      try {
        if (!(await putCopy(step, deps.bucket, key, deps.processor.probeInput, retain))) {
          return { outcome: "no-verdict", reason: "copy" };
        }
        const answered = await step(() => deps.processor.probeNormalize(key), PROBE_CALL_MS);
        return answered === OVER ? { outcome: "no-verdict", reason: "timeout" } : answered;
      } catch (error) {
        console.warn({ event: "kopje.media.probe.failed", ...errorFields(error) });
        return { outcome: "no-verdict", reason: "unavailable" };
      } finally {
        await dropCopy(step, deps.bucket, key);
      }
    })();
    retain(probed);
    return probed;
  });
}

// Its pass for the running build is what admits remote stills.
export function stillActivationProbe(
  deps: ProbeDeps & { stills: Pick<StillMaker, "probe" | "probeInput">; images: ImageCodec },
  due: boolean,
): Promise<ProbeRun> {
  const now = deps.now ?? Date.now;
  return claimedProbe(deps, STILL_PROFILE, due, (_step, retain) =>
    stillCheck({
      bucket: deps.bucket,
      stills: deps.stills,
      images: deps.images,
      now,
      retain,
      ...(deps.wait === undefined ? {} : { wait: deps.wait }),
      ...(deps.end === undefined ? {} : { end: deps.end }),
    }),
  );
}

async function claimedProbe(
  deps: ProbeDeps,
  profile: ProbeProfile,
  due: boolean,
  run: (step: Step, retain: (work: Promise<unknown>) => void) => Promise<ProbeVerdict & { image?: string | null }>,
): Promise<ProbeRun> {
  const now = deps.now ?? Date.now;
  const retain = deps.retain ?? (() => {});
  const step = probeSteps(deps.end ?? now() + PROBE_ROUTE_MS, now, deps.wait, retain);
  const claim = await step(
    () => deps.store.claimMediaProbe(deps.build, { profile, build: deps.build, due }),
    PROBE_STORE_MS,
  );
  if (claim === OVER) {
    console.warn({ event: "kopje.media.probe.unconfirmed", step: "claim", profile });
    return { status: "unconfirmed", verdict: null };
  }
  if (claim.status !== "claimed") {
    return claim;
  }
  const { image = null, ...result } = await run(step, retain);
  if (result.outcome !== "pass") {
    console.warn({ event: "kopje.media.probe.verdict", profile, outcome: result.outcome, reason: result.reason });
  }
  if (result.outcome === "no-verdict" && NOT_STARTED.has(result.reason)) {
    return { status: "not_started", verdict: result };
  }
  const recorded = await step(
    () =>
      deps.store.recordMediaProbeResult(deps.build, {
        profile,
        claim: claim.claim,
        outcome: result.outcome,
        imagesVerified: result.outcome === "pass" && result.imagesVerified,
        imageTag: probeImageTag(image),
      }),
    PROBE_STORE_MS,
  );
  if (recorded === OVER) {
    console.warn({ event: "kopje.media.probe.unconfirmed", step: "record", profile });
    return { status: "unconfirmed", verdict: result };
  }
  return recorded.status === "recorded"
    ? { status: "recorded", verdict: result }
    : { status: "stale", verdict: result };
}

const STILL_CHECK_MS = 75_000;

export async function stillCheck(deps: {
  bucket: Pick<R2Bucket, "put" | "delete">;
  stills: Pick<StillMaker, "probe" | "probeInput">;
  images: ImageCodec;
  now: () => number;
  wait?: Wait;
  end?: number;
  retain?: (work: Promise<unknown>) => void;
}): Promise<ProbeVerdict & { image: string | null }> {
  const retain = deps.retain ?? (() => {});
  const step = probeSteps(deps.end ?? deps.now() + PROBE_ROUTE_MS, deps.now, deps.wait, retain);
  const key = probeInputKey(toHex(crypto.getRandomValues(new Uint8Array(16))));
  const deadline = deps.now() + STILL_CHECK_MS;
  const checked = stillCheckWork(deps, step, retain, key, deadline);
  retain(checked);
  return checked;
}

async function stillCheckWork(
  deps: Parameters<typeof stillCheck>[0],
  step: Step,
  retain: (work: Promise<unknown>) => void,
  key: string,
  deadline: number,
): Promise<ProbeVerdict & { image: string | null }> {
  try {
    if (!(await putCopy(step, deps.bucket, key, deps.stills.probeInput, retain))) {
      return { outcome: "no-verdict", reason: "copy", image: null };
    }
    const out = await step(() => deps.stills.probe(key, STILL_CHECK_MS), STILL_CHECK_CALL_MS);
    if (out === OVER) {
      return { outcome: "no-verdict", reason: "timeout", image: null };
    }
    const stage = stillProbeVerdict(out);
    if (stage.outcome !== "still") {
      return { ...stage, image: out.image };
    }
    const png = stage.png;
    const encoded = await step(
      () => stillEncodes(deps.images, png, pngSize(png), (work) => within(work, deadline, deps.now)),
      Math.max(0, deadline - deps.now()),
    );
    if (encoded === OVER) {
      return { outcome: "no-verdict", reason: "timeout", image: out.image };
    }
    return { ...imagesVerdict(encoded), image: out.image };
  } catch (error) {
    if (error instanceof DeadlinePassed) {
      return { outcome: "no-verdict", reason: "timeout", image: null };
    }
    console.warn({ event: "kopje.media.probe.failed", ...errorFields(error) });
    return { outcome: "no-verdict", reason: "unavailable", image: null };
  } finally {
    await dropCopy(step, deps.bucket, key);
  }
}

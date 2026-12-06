import { STILL_PROFILE } from "../domain/media-probes";
import { STILL_ROUND_MS } from "../domain/remote-media";
import type { RemoteStillClaim, RemoteStillFailure } from "../domain/remote-media-stills";
import { pngSize } from "../mastodon/media-activation";
import { verifyStill } from "../platform/av-bytes";
import { admitted, DeadlinePassed, inTime } from "../platform/deadline";
import { errorFields } from "../platform/error-message";
import { type ImageCodec, stillPreview } from "../platform/images";
import { remoteFileKey } from "../platform/media-files";
import { type RemoteStillMaker, STILL_CALL_MS, type StillOutcome } from "../platform/media-transcoder";
import type { StoreStub } from "../platform/store-client";

// The remote stills' round (MEDIA-6 to MEDIA-9, RES-6; docs/media-processor.md, "Remote stills"): at most one still a
// cron tick for a cached remote video or gifv the Store queued, each step started only when its budget fits what is
// left of STILL_ROUND_MS. A put given up may still land under a key no row names, which the hourly sweep deletes
// (MEDIA-2).

// As AV_GRANT_MS.
export const STILL_PUT_GRANT_MS = 2_000;
const STORE_MS = 5_000;
// STILL_CALL_MS, which its object bounds, plus its way back over the RPC.
const CALL_WAY_MS = 5_000;
const IMAGES_MS = 20_000;
const PUT_MS = 15_000;

// The container's answers that show it did not become ready, which say the build or the platform cannot run a still.
const READINESS = new Set(["ready", "healthz", "no-image"]);

export type RemoteStillsDeps = {
  build: string;
  store: StoreStub;
  bucket: Pick<R2Bucket, "put">;
  stills: RemoteStillMaker | null;
  images: ImageCodec;
  budget: number;
  cap: number;
  // The invocation's fixed env, rechecked right before the put.
  maintenance: () => boolean;
  now: () => number;
};

// The lease is kept when the container's stop is unknown (a lost answer or an unconfirmed destroy).
type Disposition = {
  outcome: "retry" | "park";
  keepLease: boolean;
  infrastructure: boolean;
  reason: string;
};

function disposition(out: Extract<StillOutcome, { ok: false }>): Disposition {
  const reason = out.failure;
  const settle = (outcome: "retry" | "park", infrastructure = false, keepLease = false): Disposition => ({
    outcome,
    keepLease,
    infrastructure,
    reason,
  });
  // The destroy did not finish: the lease holds the next claim off until the object's alarm has stopped it.
  if (out.pending === true) {
    return settle("retry", false, true);
  }
  // The container refused the input itself, or failed to make a still of it: the input's outcome.
  if (out.input !== undefined || reason === "still:still_failed") {
    return settle("park");
  }
  // The image does not speak the protocol, or did not become ready: the container's start.
  if (out.evidence !== undefined || READINESS.has(reason)) {
    return settle("retry", true);
  }
  // Cut after the input drained into the request body: the encode past its stage's deadline.
  if (reason === "operation-deadline") {
    return settle("park");
  }
  // No answer over the RPC: whether a container started, and whether it stopped, is not known.
  if (reason === "unavailable") {
    return settle("retry", false, true);
  }
  // The input's streaming (input-deadline, input-missing), a death mid-job (internal, operation, late, a short body),
  // or a refusal before any start (busy, storage, no container): retried, the stop known.
  return settle("retry");
}

type RemoteStillsRound =
  | { status: "off" }
  | { status: "unclaimed"; claim: RemoteStillClaim }
  | { status: "recorded"; token: string; attempt: string; bytes: number }
  | {
      status: "failed";
      token: string;
      attempt: string;
      disposition: Disposition;
      settled: RemoteStillFailure | null;
    }
  // The record's answer did not come in time: committed or not, the Store decides (a repeat answers `recorded`).
  | { status: "unconfirmed"; token: string; attempt: string };

export async function remoteStillsRound(deps: RemoteStillsDeps): Promise<RemoteStillsRound> {
  const stills = deps.stills;
  if (stills === null || !Number.isSafeInteger(deps.budget) || deps.budget <= 0) {
    return { status: "off" };
  }
  const { build, now } = deps;
  const end = now() + STILL_ROUND_MS;
  const recordEnd = end - STORE_MS;
  const workEnd = recordEnd - STORE_MS;
  const store = <T>(call: () => Promise<T>, until: number): Promise<T> => {
    const by = admitted(STORE_MS, until, now);
    if (by === null) {
      return Promise.reject(new DeadlinePassed());
    }
    return inTime(call, by, now);
  };

  const claim = await store(
    () =>
      deps.store.claimRemoteStill(build, {
        binding: true,
        budget: deps.budget,
        build,
        cap: deps.cap,
      }) as Promise<RemoteStillClaim>,
    workEnd,
  );
  if (claim.status !== "claimed") {
    return { status: "unclaimed", claim };
  }
  const { token, attempt } = claim;

  const fail = async (settle: Disposition): Promise<RemoteStillsRound> => {
    let settled: RemoteStillFailure | null = null;
    try {
      settled = await store(
        () =>
          deps.store.failRemoteStill(build, {
            token,
            attempt,
            outcome: settle.outcome,
            keepLease: settle.keepLease,
          }) as Promise<RemoteStillFailure>,
        end,
      );
    } catch (error) {
      if (!(error instanceof DeadlinePassed)) {
        console.warn({ event: "kopje.media.still.remote_settle_failed", ...errorFields(error) });
      }
    }
    console.warn({
      event: "kopje.media.still.remote_failed",
      outcome: settle.outcome,
      reason: settle.reason,
      settled: settled?.status ?? "unconfirmed",
    });
    if (settle.infrastructure) {
      // Makes still@standard-1 due for a probe; admission stands until a probe fails (media-probes.ts).
      await store(
        () => deps.store.recordMediaInfrastructureFailure(build, { profile: STILL_PROFILE, build }),
        end,
      ).catch(() => {});
    }
    return { status: "failed", token, attempt, disposition: settle, settled };
  };
  const retried = (reason: string) => fail({ outcome: "retry", keepLease: false, infrastructure: false, reason });

  const callEnd = admitted(STILL_CALL_MS + CALL_WAY_MS, workEnd, now);
  if (callEnd === null) {
    return retried("budget");
  }
  let out: StillOutcome;
  try {
    out = await inTime(() => stills.remote(token, attempt, STILL_CALL_MS), callEnd, now);
  } catch (error) {
    if (!(error instanceof DeadlinePassed)) {
      console.warn({ event: "kopje.media.still.remote_call_failed", ...errorFields(error) });
    }
    out = { ok: false, failure: "unavailable", image: null };
  }
  if (!out.ok) {
    return fail(disposition(out));
  }

  const png = out.png;
  if (verifyStill(png) !== null) {
    return fail({ outcome: "park", keepLease: false, infrastructure: true, reason: "verify" });
  }
  const imagesEnd = admitted(IMAGES_MS, workEnd, now);
  if (imagesEnd === null) {
    return retried("budget");
  }
  let made: Awaited<ReturnType<typeof stillPreview>>;
  try {
    made = await stillPreview(deps.images, png, pngSize(png), { end: imagesEnd, now }, (work) =>
      inTime(work, imagesEnd, now),
    );
  } catch {
    made = { ok: false, reason: "failed" };
  }
  if (!made.ok) {
    // Images refusing a PNG verifyStill passed says the profile's stills are not usable, as for an upload's poster.
    return fail({
      outcome: "park",
      keepLease: false,
      infrastructure: made.reason === "unsupported",
      reason: `images:${made.reason}`,
    });
  }
  const webp = made.small.bytes;

  if (admitted(STORE_MS + PUT_MS, workEnd, now) === null) {
    return retried("budget");
  }
  const asked = now();
  let granted = false;
  try {
    granted = (await store(() => deps.store.admitRemoteStill(build, { token, attempt }), workEnd)).admitted;
  } catch {
    granted = false;
  }
  if (!granted || deps.maintenance()) {
    return retried("admission");
  }
  // The grant is read last, in the put's own callback: no clock read after it comes before the put starts.
  let expired = false;
  try {
    await inTime(
      () => {
        if (now() - asked > STILL_PUT_GRANT_MS) {
          expired = true;
          return Promise.reject(new DeadlinePassed());
        }
        return deps.bucket.put(remoteFileKey(token, `s${attempt}`), webp, {
          httpMetadata: { contentType: "image/webp" },
        });
      },
      Math.min(now() + PUT_MS, workEnd),
      now,
    );
  } catch (error) {
    if (expired) {
      return retried("admission");
    }
    if (!(error instanceof DeadlinePassed)) {
      console.warn({ event: "kopje.media.still.remote_put_failed", ...errorFields(error) });
    }
    return retried("put");
  }

  let recorded: { status: "recorded" | "refused" };
  try {
    recorded = await store(
      () =>
        deps.store.recordRemoteStill(build, {
          token,
          attempt,
          facts: { bytes: webp.byteLength, blurhash: made.blurhash },
        }),
      recordEnd,
    );
  } catch {
    console.warn({ event: "kopje.media.still.remote_unconfirmed" });
    return { status: "unconfirmed", token, attempt };
  }
  if (recorded.status !== "recorded") {
    // The attempt is stale, past its deadline, or its slot no longer holds: its reservation is released and its key,
    // which no row names, is the sweep's.
    return retried("record");
  }
  console.log({ event: "kopje.media.still.remote_recorded", bytes: webp.byteLength });
  return { status: "recorded", token, attempt, bytes: webp.byteLength };
}

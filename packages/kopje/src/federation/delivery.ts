import { type DeliveryOutcome, LEASE_MS } from "../domain/deliveries";
import type { FailureStage } from "../domain/delivery-hosts";
import { errorFields } from "../platform/error-message";
import {
  assertPublicShape,
  type HostResolution,
  type RequestSigner,
  resolveDeliveryHost,
  RETRY_STATUSES,
} from "./loader";

// The delivery sink (NET-2, NET-3): one signed POST of one activity to one inbox.
//   - The inbox passes NET-1's host rules before every POST, since a stored inbox URL may resolve elsewhere by now.
//   - Redirects are never followed (Fedify and Mastodon follow them): one would send a non-public body, and its
//     signature, to a target nobody checked. Fedify's sendActivity is not used for that reason and because it owns
//     retries and keys (the kopje/fedify-usage lint rule).
//   - A POST answered 400 or 401 is sent once more, signed with RFC 9421 by the same key, as Mastodon 4.7's
//     Request#perform does.
//   - Misskey refuses an inbox body over 64 KiB with 413 and fetches the Note instead, so after a 413 a copy with a
//     reference form is POSTed once more with its object given by id.
//   - Nothing is sent once the budget is spent (DELIVERY_TIMEOUT_MS or the round's deadline inside the lease).
//   - The last answer is classified as Mastodon's DeliveryWorker does: a 4xx other than 401, 408 and 429, and 501, are
//     permanent. Fedify stops only on 404 and 410; Mastodon's wider rule spares servers that refuse for good.
export const DELIVERY_TIMEOUT_MS = 30_000;
export const ACTIVITY_CONTENT_TYPE = "application/activity+json";
// Room left in the lease after the POST's deadline, for the completion to reach the Store.
export const COMPLETION_MARGIN_MS = 10_000;

if (DELIVERY_TIMEOUT_MS >= LEASE_MS) {
  throw new Error("a delivery must time out before its lease ends");
}

export type PostDeps = {
  fetch: typeof fetch;
  resolveHost?: ((url: URL) => Promise<HostResolution>) | undefined;
  userAgent: string;
  timeoutMs?: number | undefined;
  now: () => number;
};

// retry: the signer of the one more POST after a RETRY_STATUSES answer, null keeping the first answer; absent (Web
// Push), every POST is sent once. reference: asked after a last answer of 413.
export type PostTarget = {
  inbox: string;
  body: string;
  signer: () => Promise<RequestSigner | null>;
  retry?: (() => Promise<RequestSigner | null>) | undefined;
  reference?: { ready: () => boolean; signer: (scheme: SignatureScheme) => Promise<RequestSigner | null> } | undefined;
  deadline: number;
};

type SignatureScheme = "cavage" | "rfc9421";

const TOO_LARGE = 413;

const SALVAGEABLE_4XX = new Set([401, 408, 429]);

export function classifyStatus(status: number): DeliveryOutcome {
  if (status >= 200 && status < 300) {
    return { kind: "delivered", status };
  }
  if (status >= 300 && status < 400) {
    return { kind: "failed", status, error: `redirect not followed (HTTP ${status})`, permanent: false };
  }
  const permanent = status === 501 || (status >= 400 && status < 500 && !SALVAGEABLE_4XX.has(status));
  return { kind: "failed", status, error: `HTTP ${status}`, permanent };
}

class Timeout extends Error {}

const exhausted: DeliveryOutcome = {
  kind: "failed",
  status: null,
  error: "lease budget exhausted",
  permanent: false,
  failure: { stage: "budget" },
};
const unavailable: DeliveryOutcome = {
  kind: "failed",
  status: null,
  error: "signing key unavailable",
  permanent: false,
  failure: { stage: "key" },
};

function answered(status: number): DeliveryOutcome {
  const outcome = classifyStatus(status);
  return outcome.kind === "failed" ? { ...outcome, failure: { stage: "post" } } : outcome;
}

// NET-2, RES-6: a POST never leaves after its lease could have been claimed again, even if a slow step finishes late.
export async function postActivity(deps: PostDeps, target: PostTarget): Promise<DeliveryOutcome> {
  let url: URL;
  try {
    url = new URL(target.inbox);
    assertPublicShape(url);
  } catch {
    return { kind: "failed", status: null, error: "refused inbox URL", permanent: true };
  }
  // The clock is checked after the key is loaded and right before the POST, in case the timer runs late.
  const started = deps.now();
  const deadline = Math.min(started + (deps.timeoutMs ?? DELIVERY_TIMEOUT_MS), target.deadline);
  const budget = deadline - started;
  if (budget <= 0) {
    return exhausted;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Timeout()), budget);
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason as Error), { once: true });
  });
  const live = () => !controller.signal.aborted && deps.now() < deadline;
  let stage: FailureStage["stage"] = "resolve";
  const post = async (
    signer: () => Promise<RequestSigner | null>,
    unsigned: DeliveryOutcome,
  ): Promise<number | DeliveryOutcome> => {
    stage = "resolve";
    const resolution = await (deps.resolveHost ?? resolveDeliveryHost)(url);
    if (resolution.kind !== "public") {
      // DNS may fail for a while; retried like any transient failure until the attempts run out.
      return {
        kind: "failed",
        status: null,
        error: "refused or unresolved host",
        permanent: false,
        failure: {
          stage: "resolve",
          resolution: resolution.kind,
          code: resolution.kind === "error" ? resolution.code : null,
        },
      };
    }
    stage = "key";
    const sign = live() ? await signer() : null;
    if (!live()) {
      return exhausted;
    }
    if (sign === null) {
      return unsigned;
    }
    stage = "sign";
    const request = await sign(
      new Request(url, {
        method: "POST",
        headers: { "content-type": ACTIVITY_CONTENT_TYPE, accept: ACTIVITY_CONTENT_TYPE, "user-agent": deps.userAgent },
        body: target.body,
        redirect: "manual",
        signal: controller.signal,
      }),
    );
    if (!live()) {
      return exhausted;
    }
    stage = "post";
    const response = await deps.fetch(request);
    await response.body?.cancel().catch(() => {});
    return response.status;
  };
  const sending = (async (): Promise<DeliveryOutcome> => {
    const first = await post(target.signer, unavailable);
    if (typeof first !== "number") {
      return first;
    }
    let last = first;
    let scheme: SignatureScheme = "cavage";
    if (target.retry !== undefined && RETRY_STATUSES.has(first)) {
      const second = await post(target.retry, answered(first));
      if (typeof second !== "number") {
        return second;
      }
      last = second;
      scheme = "rfc9421";
    }
    const reference = target.reference;
    if (last !== TOO_LARGE || reference === undefined || !reference.ready()) {
      return answered(last);
    }
    const third = await post(() => reference.signer(scheme), answered(last));
    if (typeof third !== "number") {
      return third;
    }
    if (scheme === "rfc9421" || target.retry === undefined || !RETRY_STATUSES.has(third)) {
      return answered(third);
    }
    const fourth = await post(() => reference.signer("rfc9421"), answered(third));
    return typeof fourth === "number" ? answered(fourth) : fourth;
  })();
  sending.catch(() => {});
  try {
    return await Promise.race([sending, aborted]);
  } catch (error) {
    if (error instanceof Timeout) {
      const whole = budget >= (deps.timeoutMs ?? DELIVERY_TIMEOUT_MS);
      return {
        kind: "failed",
        status: null,
        error: `timed out after ${budget} ms`,
        permanent: false,
        failure: { stage, timeout: whole ? "whole" : "cut" },
      };
    }
    // DATA-5: the error class only; a message may carry the URL.
    return {
      kind: "failed",
      status: null,
      error: `network error (${errorFields(error).error})`,
      permanent: false,
      failure: { stage },
    };
  } finally {
    clearTimeout(timer);
  }
}

// It carries nothing: the Store's deliveries are the work.
export type DeliverMessage = { kind: "deliver" };

// Queues allow at most 12 hours of delay.
export const MAX_DOORBELL_DELAY_SECONDS = 12 * 60 * 60;

export async function ringDoorbell(queue: Queue, delaySeconds = 0): Promise<void> {
  const delay = Math.max(0, Math.min(Math.ceil(delaySeconds), MAX_DOORBELL_DELAY_SECONDS));
  const message: DeliverMessage = { kind: "deliver" };
  await queue.send(message, delay === 0 ? {} : { delaySeconds: delay });
}

export function isDeliverMessage(body: unknown): body is DeliverMessage {
  return typeof body === "object" && body !== null && (body as { kind?: unknown }).kind === "deliver";
}

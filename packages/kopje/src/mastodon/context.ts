import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";

import type { PresentInput } from "../domain/accounts";
import type { StoredKey } from "../domain/actors";
import type { AuthFailure, Authorized, Credential, Suspended, UserCredential } from "../domain/auth";
import type { ResolutionStart } from "../domain/inbox";
import type { AddressResolver } from "../domain/mention-addresses";
import type { PollReservation } from "../domain/polls";
import type { RemoteStatusInput } from "../domain/remote-status-reads";
import type { Resolved } from "../domain/remote-statuses";
import { webPushKeys } from "../platform/config";
import { errorFields } from "../platform/error-message";
import type { ImageCodec } from "../platform/images";
import type { MediaProcessorClient } from "../platform/media-transcoder";
import { callStore, type StoreResolver, type StoreStub } from "../platform/store-client";
import type { RequiredScope } from "../security/scopes";
import type { TokenGenerator } from "../security/tokens";
import type { ActivityMemo } from "./activity";
import type { ApiHeadersEnv } from "./caching";
import { INVALID_TOKEN, invalidTokenError, mastodonError } from "./errors";
import { type Params, type ReadOptions, readParams } from "./params";

export type ApiDeps = {
  build: (env: Env) => string;
  now: () => number;
  store: StoreResolver;
  randomToken: TokenGenerator;
  images: (env: Env) => ImageCodec;
  resolve?: (env: Env, query: string, start?: ResolutionStart) => Promise<Resolved>;
  resolveAddresses?: AddressResolver;
  fetchPoll?: (env: Env, reservation: PollReservation) => Promise<RemoteStatusInput | null>;
  requestJobs?: (env: Env) => Promise<unknown>;
  signAsAuthor?: (env: Env, sign: AuthorSignature) => Promise<Record<string, unknown>>;
  activity?: ActivityMemo;
  mediaProcessor?: (env: Env) => MediaProcessorClient | null;
  // An aborted `signal` cancels the wait, which then never resolves.
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

export type AuthorSignature = { activity: Record<string, unknown>; keyId: string; key: StoredKey };

// Not validated by the access middleware: the Store validates it in the operation.
type RequestCredential = { tokenHash: string; scope: RequiredScope | null; admin?: true };

export type ApiEnv = {
  Bindings: Env;
  Variables: { credential: RequestCredential | null; ownerJudged: boolean } & ApiHeadersEnv["Variables"];
};

export type ApiContext = Context<ApiEnv>;

export type ApiHandler = (c: ApiContext, deps: ApiDeps) => Promise<Response>;

// Typed by the callback so the RPC result types (unions of promises) come through as their awaited values.
export function storeCall<F extends (store: StoreStub, build: string) => unknown>(
  c: { env: Env },
  deps: Pick<ApiDeps, "build" | "store">,
  call: F,
): Promise<Awaited<ReturnType<F>>> {
  type Result = Awaited<ReturnType<F>>;
  return callStore(() => Promise.resolve(call(deps.store(c.env), deps.build(c.env))) as Promise<Result>);
}

export function present(c: Context): PresentInput {
  return { origin: new URL(c.req.url).origin };
}

// Taken right before the Store call, after the body is read: a slow body must not carry a token past its expiry.
export function credential(c: ApiContext, deps: Pick<ApiDeps, "now">): Credential {
  const value = c.get("credential");
  if (value === null) {
    throw authError("unauthenticated");
  }
  return { tokenHash: value.tokenHash, scope: value.scope, now: deps.now() };
}

export function userCredential(c: ApiContext, deps: Pick<ApiDeps, "now">): UserCredential {
  const value = credential(c, deps);
  if (value.scope === null) {
    throw new Error("route declares no scope for a user operation");
  }
  return { ...value, scope: value.scope };
}

export function optionalCredential(c: ApiContext, deps: Pick<ApiDeps, "now">): UserCredential | null {
  return c.get("credential") === null ? null : userCredential(c, deps);
}

export function optionalTokenCredential(c: ApiContext, deps: Pick<ApiDeps, "now">): Credential | null {
  return c.get("credential") === null ? null : credential(c, deps);
}

const AUTH_ERRORS: Record<AuthFailure["status"], { status: 401 | 403 | 422; message: string }> = {
  unauthenticated: { status: 401, message: INVALID_TOKEN },
  suspended: { status: 403, message: "Your login is currently disabled" },
  insufficient_scope: { status: 403, message: "This action is outside the authorized scopes" },
  user_required: { status: 422, message: "This method requires an authenticated user" },
  admin_forbidden: { status: 403, message: "Forbidden" },
  forbidden: { status: 403, message: "This action is not allowed" },
};

export function authorized<O>(result: Authorized<O>): O {
  if (result.status !== "ok") {
    throw authError(result.status);
  }
  return result.value;
}

export function judged<R extends { status: string }>(c: ApiContext, result: R | Suspended): Exclude<R, Suspended> {
  c.set("ownerJudged", true);
  if (result.status === "suspended") {
    throw authError("suspended");
  }
  return result as Exclude<R, Suspended>;
}

export function suspendedError(): Response {
  const { status, message } = AUTH_ERRORS.suspended;
  return mastodonError(status, message);
}

export function adminForbiddenError(): Response {
  const { status, message } = AUTH_ERRORS.admin_forbidden;
  return mastodonError(status, message);
}

export class SuspendedRefusal extends HTTPException {}

function authError(failure: AuthFailure["status"]): HTTPException {
  const { status, message } = AUTH_ERRORS[failure];
  if (failure === "suspended") {
    return new SuspendedRefusal(status, { message });
  }
  return new HTTPException(status, {
    message,
    ...(failure === "unauthenticated" ? { res: invalidTokenError() } : {}),
  });
}

// Mastodon authenticates first, so a bad token is answered as unauthenticated even when the parameters are wrong too;
// on an admin route the admin gate comes first.
export async function refuseAfterAuth(c: ApiContext, deps: ApiDeps, response: Response): Promise<Response> {
  const sent = c.get("credential");
  if (sent?.admin === true) {
    await checkAdminCredential(c, deps);
  } else if (sent !== null) {
    const value = credential(c, deps);
    authorized(await storeCall(c, deps, (s, b) => s.checkCredential(b, value)));
  }
  return response;
}

// The admin gate (VIS-29), which every answer an admin handler gives before or without its admin operation passes
// first.
export async function checkAdminCredential(c: ApiContext, deps: Pick<ApiDeps, "build" | "store" | "now">) {
  const value = userCredential(c, deps);
  authorized(await storeCall(c, deps, (s, b) => s.checkAdminCredential(b, value)));
}

// An unreadable body is answered after authentication, as Mastodon orders it.
export function withParams(
  handler: (c: ApiContext, deps: ApiDeps, p: Params) => Promise<Response>,
  options: ReadOptions = {},
): ApiHandler {
  return async (c, deps) => {
    const result = await readParams(c.req.raw, options);
    if (!result.ok) {
      return refuseAfterAuth(
        c,
        deps,
        mastodonError(result.status, result.status === 413 ? "Request body is too large" : "Malformed request body"),
      );
    }
    return handler(c, deps, result.params);
  };
}

export function vapidKey(env: Env): string {
  return webPushKeys(env)?.publicKey ?? "";
}

export type AfterResponse = { env: Env; executionCtx: Pick<ExecutionContext, "waitUntil"> };

export function afterResponse(c: AfterResponse, work: Promise<unknown>): void {
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    // No execution context (not reachable in the Worker); the work still runs.
  }
}

export function requestJobsSoon(c: AfterResponse, deps: Pick<ApiDeps, "requestJobs">): void {
  const ring = deps.requestJobs?.(c.env);
  if (ring !== undefined) {
    afterResponse(
      c,
      ring.catch((error: unknown) => {
        console.error({ event: "kopje.jobs.request_failed", ...errorFields(error) });
      }),
    );
  }
}

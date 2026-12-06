import type { DocumentLoader } from "@fedify/fedify";

import {
  type ItemCheck,
  type ItemCheckOutcome,
  type ItemCheckResult,
  ITEM_CHECKS_PER_ROUND,
} from "../domain/collection-checks";
import { readConfig, userKek } from "../platform/config";
import { sameOrigin } from "../platform/http-url";
import { callStore } from "../platform/store-client";
import { createRemoteLoaders, type FederationState } from "./federation";
import { hasActivityStreamsContext } from "./inbound";
import type { InboxDeps } from "./inbox";
import { asArray, isObject } from "./json-shapes";
import {
  type DocumentCaps,
  isTransientLoadError,
  loadFailureOf,
  REQUEST_MAX_BYTES,
  REQUEST_MAX_FETCHES,
  requestBudget,
  UnusableDocumentError,
} from "./loader";
import { idOf } from "./remote-status";

// The Worker's part of the feature-authorization checks (domain/collection-checks.ts; Mastodon 4.7.5's
// ActivityPub::VerifyFeaturedItemService), NET-1 and RES-6. A fetch follows no redirect, so the loader sends a document
// at most twice (signed, then the RFC 9421 retry on 400 or 401) and a round fits its budget (checked as the module
// loads). Mastodon's fetch_resource takes a 4xx other than 401, 408 and 429 as final (response_error_unsalvageable?);
// a 501, final for Mastodon, is transient here.
const ITEM_CHECK_CAPS = { documentBytes: 64 * 1024, maxRedirects: 0 } as const satisfies DocumentCaps;
if (
  ITEM_CHECKS_PER_ROUND * 2 > REQUEST_MAX_FETCHES ||
  ITEM_CHECKS_PER_ROUND * ITEM_CHECK_CAPS.documentBytes > REQUEST_MAX_BYTES
) {
  throw new Error(
    "a round's item checks must fit one round of REQUEST_MAX_FETCHES and REQUEST_MAX_BYTES under ITEM_CHECK_CAPS, an RFC 9421 retry each included",
  );
}

type Json = Record<string, unknown>;

// As VerifyFeaturedItemService compares one (non_matching_uri_hosts?, matching_type?, matching_collection_uri?,
// matching_actors?).
function authorizes(document: Json, check: Pick<ItemCheck, "authorization" | "collection" | "member">): boolean {
  const target = idOf(document.interactionTarget);
  return (
    document.id === check.authorization &&
    hasActivityStreamsContext(document["@context"]) &&
    asArray(document.type).includes("FeatureAuthorization") &&
    target !== null &&
    sameOrigin(check.authorization, target) &&
    target === check.member &&
    idOf(document.interactingObject) === check.collection
  );
}

async function checkOutcome(check: ItemCheck, loader: DocumentLoader): Promise<ItemCheckOutcome> {
  let document: unknown;
  try {
    document = (await loader(check.authorization)).document;
  } catch (error) {
    const status = loadFailureOf(error)?.response?.status;
    if (status === 401 || isTransientLoadError(error)) {
      return "transient";
    }
    if ((status !== undefined && status >= 400 && status < 500) || error instanceof UnusableDocumentError) {
      return "gone";
    }
    return "mismatch";
  }
  if (!isObject(document)) {
    return "gone";
  }
  return authorizes(document, check) ? "match" : "mismatch";
}

// A completion whose answer is lost after its commit leaves its deliveries to the delivery cron.
export async function checkCollectionItems(
  env: Env,
  deps: InboxDeps,
  progress: { delivers: boolean } = { delivers: false },
): Promise<{ pending: boolean; delivers: boolean }> {
  const build = deps.build(env);
  const store = () => deps.store(env);
  const domain = await callStore(() => store().instanceDomain(build));
  if (domain === null) {
    return { pending: false, delivers: false };
  }
  const claimed = await callStore(() => store().claimItemChecks(build, { now: deps.now() }));
  if (claimed.checks.length === 0) {
    return { pending: claimed.pending, delivers: false };
  }
  const config = readConfig(env);
  const state: FederationState = { resolvedUsername: null, source: null, storeError: null, ticket: null };
  const loaders = createRemoteLoaders(
    {
      domain,
      build,
      store,
      kek: config.ok ? userKek(config.config) : "",
      now: deps.now,
      keygen: deps.keygen,
      loader: deps.loader,
    },
    state,
    null,
    requestBudget(Date.now()),
  );
  const loader = loaders.capped(ITEM_CHECK_CAPS);
  const results: ItemCheckResult[] = [];
  for (const check of claimed.checks) {
    results.push({ item: check.item, token: check.token, outcome: await checkOutcome(check, loader) });
  }
  if (state.storeError !== null) {
    throw state.storeError;
  }
  const ended = await callStore(() => store().completeItemChecks(build, { now: deps.now(), results }));
  progress.delivers ||= ended.delivers;
  return { pending: claimed.pending || ended.pending, delivers: progress.delivers };
}

import type { PollReservation } from "../domain/polls";
import type { RemoteStatusInput } from "../domain/remote-status-reads";
import { readConfig, userKek } from "../platform/config";
import { createRemoteLoaders, type FederationState } from "./federation";
import { requestBudget } from "./loader";
import { idOf, parseRemoteStatus } from "./remote-status";
import type { ResolverDeps } from "./resolve";

// Mastodon 4.7.5's FetchRemotePollService: no redirect, the document taken only when its id is the status's uri and
// its attributedTo the stored author's (ID-2, ID-6). DATA-7, RES-6, NET-4. A Store refusal on the way is thrown, for
// the caller to answer as a refused refresh.
export type PollFetcher = (env: Env, reservation: PollReservation) => Promise<RemoteStatusInput | null>;

export function createPollFetcher(deps: Omit<ResolverDeps, "requestJobs">): PollFetcher {
  return async (env, reservation) => {
    const build = deps.build(env);
    const config = readConfig(env);
    const state: FederationState = {
      resolvedUsername: null,
      source: null,
      storeError: null,
      ticket: reservation.prefetch?.ticket ?? null,
    };
    const loaders = createRemoteLoaders(
      {
        domain: reservation.domain,
        build,
        store: () => deps.store(env),
        kek: config.ok ? userKek(config.config) : "",
        now: deps.now,
        keygen: deps.keygen,
        loader: deps.loader,
      },
      state,
      reservation.signer,
      (deps.budget ?? requestBudget)(Date.now()),
      reservation.prefetch?.signer ?? null,
    );
    let document: unknown;
    try {
      document = (await loaders.capped({ maxRedirects: 0 })(reservation.uri)).document;
    } catch {
      document = undefined;
    }
    if (state.storeError !== null) {
      throw state.storeError;
    }
    if (idOf(document) !== reservation.uri) {
      return null;
    }
    const status = parseRemoteStatus(document);
    return status !== null && status.uri === reservation.uri && status.attributedTo === reservation.authorUri
      ? status
      : null;
  };
}

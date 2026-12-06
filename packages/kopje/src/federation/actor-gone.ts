import type { DocumentRevision } from "../domain/remote-actors";
import { callStore, type StoreStub } from "../platform/store-client";
import type { FetchedActor } from "./remote-actor";
import type { FetchedStatus } from "./remote-status";

// A 410 at an actor's own URI deletes it, as Mastodon's FetchRemoteActorService (v4.7.5
// fetch_remote_actor_service.rb:21-24, :46-54). Only the URI's own answer counts: the safe loader follows same-origin
// redirects (ID-2) where Mastodon follows none here (json_ld_helper.rb:242). The Store deletes only under the revision
// read before the fetch (ID-1). A status's own 404 is read the same way, as FetchRemoteStatusService#fetch_status.

// at: the 410 was the actor URI's own. jobsPending: the deletion's purge has a batch for a round.
export type GoneSettled = { at: boolean; jobsPending: boolean };

export type SettleGone = (
  fetched: FetchedActor,
  uri: string,
  revision: DocumentRevision | undefined,
) => Promise<GoneSettled>;

const NOT_GONE: GoneSettled = { at: false, jobsPending: false };

export function goneSettler(store: () => StoreStub, build: string, now: () => number): SettleGone {
  return async (fetched, uri, revision) => {
    if (!goneAt(fetched, uri, 410)) {
      return NOT_GONE;
    }
    if (revision === undefined) {
      return { at: true, jobsPending: false };
    }
    const { jobsPending } = await callStore(() => store().actorGone(build, { uri, revision, now: now() }));
    return { at: true, jobsPending };
  };
}

// HTTP never sends a fragment, so the URLs are compared without one.
export function goneAt(fetched: FetchedActor | FetchedStatus, uri: string, status: 404 | 410): boolean {
  if (fetched.kind !== "gone" || fetched.status !== status) {
    return false;
  }
  const target = withoutFragment(uri);
  return target !== null && withoutFragment(fetched.url) === target;
}

function withoutFragment(url: string): string | null {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.href;
  } catch {
    return null;
  }
}

import type { SnapshotSource } from "../domain/snapshot";
import { errorFields } from "../platform/error-message";
import { offDomain } from "../platform/instance-host";
import { callStore, type StoreStub } from "../platform/store-client";
import { isSnapshotKey, type RescuedSnapshot, sha256, type Snapshot, snapshotKind } from "../platform/store-kernel";

// Snapshots of the always-served GETs (actor documents, WebFinger, NodeInfo), served through a rescue RPC while the
// Store refuses. Only canonical answers of existing actors are saved, so rows stay bounded by the local actors.

const NODEINFO_PATHS = new Set(["/.well-known/nodeinfo", "/nodeinfo/2.0", "/nodeinfo/2.1"]);
const ACTOR_PATH = /^\/ap\/users\/[^/]+$/;

export function snapshotKey(url: URL): string | null {
  if (url.pathname === "/.well-known/webfinger") {
    const resource = url.searchParams.get("resource");
    return resource === null ? null : `webfinger:${resource}`;
  }
  if (url.pathname === "/actor" || ACTOR_PATH.test(url.pathname) || NODEINFO_PATHS.has(url.pathname)) {
    return `path:${url.pathname}`;
  }
  return null;
}

// Actor documents are JSON-LD; a browser asking for HTML gets no snapshot (it would get the profile page).
export function acceptable(request: Request, url: URL): boolean {
  if (!isActorPath(url)) {
    return true;
  }
  return /json/i.test(request.headers.get("accept") ?? "");
}

export const SNAPSHOT_SAVE_INTERVAL_MS = 60 * 1000;

export type SnapshotSaver = (
  store: StoreStub,
  build: string,
  key: string,
  snapshot: Snapshot,
  source: SnapshotSource,
  renderedAt: number,
) => Promise<void>;

// Changed content is not throttled: a stale snapshot would outlive a key rotation.
export function createSnapshotSaver(now: () => number): SnapshotSaver {
  const saved = new Map<string, { digest: string; at: number }>();
  return async (store, build, key, snapshot, source, renderedAt) => {
    // An oversized body still goes to the Store, which drops the kept snapshot of the key.
    if (!isSnapshotKey(key)) {
      return;
    }
    const digest = await sha256(`${snapshot.contentType}\n${snapshot.body}`);
    const last = saved.get(key);
    if (last !== undefined && last.digest === digest && now() - last.at < SNAPSHOT_SAVE_INTERVAL_MS) {
      return;
    }
    try {
      // Only a stored body counts as saved: a refused one (stale source, oversized) must not suppress a later save.
      if (await callStore(() => store.saveSnapshot(build, { key, ...snapshot, source, renderedAt }))) {
        saved.set(key, { digest, at: now() });
      }
    } catch (error) {
      // A refused write (readonly) keeps the previous snapshot, which the rescue path should serve anyway.
      console.warn({ event: "kopje.snapshot.save-failed", kind: snapshotKind(key), ...errorFields(error) });
    }
  };
}

// WEB-6: a snapshot is served only on the domain it was rendered on. A row from before snapshots recorded their
// domain is judged by config()'s domain, and is not served without one.
export async function rescueFromSnapshot(request: Request, store: StoreStub, build: string): Promise<Response | null> {
  const kept: { snapshot: RescuedSnapshot | null } = { snapshot: null };
  const answer = await answerFromSnapshot(request, async (key) => {
    kept.snapshot = await store.rescueSnapshot(build, key);
    return kept.snapshot;
  });
  if (answer === null || kept.snapshot === null) {
    return null;
  }
  const domain = kept.snapshot.domain ?? (await storedDomain(store, build));
  return domain === null ? null : (offDomain(request, domain) ?? answer);
}

async function storedDomain(store: StoreStub, build: string): Promise<string | null> {
  try {
    const domain: unknown = (await callStore(() => store.config(build))).values.domain;
    return typeof domain === "string" ? domain : null;
  } catch {
    return null;
  }
}

// Shared with the cutover's maintenance worker, so both answer the same requests the same way.
export async function answerFromSnapshot(
  request: Request,
  find: (key: string) => Promise<Snapshot | null>,
): Promise<Response | null> {
  const url = new URL(request.url);
  const key = snapshotKey(url);
  if (key === null || !isSnapshotKey(key) || !acceptable(request, url)) {
    return null;
  }
  let snapshot: Snapshot | null;
  try {
    snapshot = await find(key);
  } catch {
    return null;
  }
  if (snapshot === null) {
    return null;
  }
  // As the live answer (app.ts).
  const headers: Record<string, string> = { "content-type": snapshot.contentType };
  if (isActorPath(url)) {
    headers.vary = "Accept";
  }
  if (url.pathname !== "/actor") {
    headers["access-control-allow-origin"] = "*";
  }
  return new Response(request.method === "HEAD" ? null : snapshot.body, { headers });
}

function isActorPath(url: URL): boolean {
  return url.pathname === "/actor" || ACTOR_PATH.test(url.pathname);
}

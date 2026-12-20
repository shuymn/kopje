import { type ReducerStep, transitioned, unchanged } from "./types";

// `updatedAt` is the time of the version's edit, null for a version nobody edited: a status as it was written.
export type LifecycleState<T> =
  | { kind: "missing" }
  | { kind: "live"; actorUri: string; updatedAt: number | null; data: T }
  | { kind: "tombstone"; actorUri: string; deletedAt: number; expiresAt: number };

export type LifecycleEvent<T> =
  | { kind: "create" | "update"; targetUri: string; actorUri: string; at: number; updatedAt: number | null; data: T }
  | { kind: "delete"; targetUri: string; actorUri: string; at: number; ttlMs: number };

function originOf(uri: string): string | null {
  try {
    return new URL(uri).origin;
  } catch {
    return null;
  }
}

function owns<T>(state: LifecycleState<T>, event: LifecycleEvent<T>): boolean {
  if (state.kind === "live") {
    return state.actorUri === event.actorUri;
  }
  const origin = originOf(event.actorUri);
  return origin !== null && origin === originOf(event.targetUri);
}

// An edit replaces a version nobody edited, also one written in the same second, and any version an earlier edit
// made. A version nobody edited replaces none: it tells again what is held, as a poll's new tally does.
function isNewerVersion(heldAt: number | null, toldAt: number | null): boolean {
  return toldAt !== null && (heldAt === null || toldAt > heldAt);
}

export function reduceLifecycle<T>(
  state: LifecycleState<T>,
  event: LifecycleEvent<T>,
): ReducerStep<LifecycleState<T>, never> {
  const current: LifecycleState<T> =
    state.kind === "tombstone" && event.at >= state.expiresAt ? { kind: "missing" } : state;
  if (current.kind === "tombstone" || !owns(current, event)) {
    return unchanged(state);
  }
  if (event.kind === "delete") {
    return transitioned({
      kind: "tombstone",
      actorUri: event.actorUri,
      deletedAt: event.at,
      expiresAt: event.at + event.ttlMs,
    });
  }
  const live = { kind: "live", actorUri: event.actorUri, updatedAt: event.updatedAt, data: event.data } as const;
  if (current.kind === "missing") {
    return event.kind === "create" ? transitioned(live) : unchanged(state);
  }
  return isNewerVersion(current.updatedAt, event.updatedAt) ? transitioned(live) : unchanged(state);
}

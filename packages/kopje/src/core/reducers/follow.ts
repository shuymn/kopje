import { type ReducerStep, transitioned, unchanged } from "./types";

export type FollowState = "pending" | "accepted";

export type FollowSnapshot = { followUri: string; state: FollowState; updatedAt: number };

export type FollowActivity = "Follow" | "Accept" | "Reject" | "Undo";
export type FollowEffect =
  | { kind: "send"; activity: FollowActivity; followUri: string }
  | { kind: "count"; delta: 1 | -1 };

export type FollowEvent =
  | { kind: "request"; followUri: string; at: number; target: "remote" | "local-open" | "local-locked" }
  | { kind: "inbound"; followUri: string; at: number; targetLocked: boolean }
  | { kind: "accept" | "reject" | "undo"; followUri: string; at: number }
  | { kind: "authorize" | "refuse"; at: number }
  // "unfollow" is the follower's own end of the relation; "sever" the target's, whatever state it is in.
  | { kind: "unfollow" | "sever"; at: number };

type Step = ReducerStep<FollowSnapshot | null, FollowEffect>;

const send = (activity: FollowActivity, followUri: string): FollowEffect => ({ kind: "send", activity, followUri });
const GAINED: FollowEffect = { kind: "count", delta: 1 };
const LOST: FollowEffect = { kind: "count", delta: -1 };

function accepted(current: FollowSnapshot | null, followUri: string, at: number, effects: FollowEffect[]): Step {
  const gained = current?.state === "accepted" ? [] : [GAINED];
  return transitioned({ followUri, state: "accepted", updatedAt: at }, [...gained, ...effects]);
}

function ended(current: FollowSnapshot, effects: FollowEffect[]): Step {
  return transitioned(null, [...(current.state === "accepted" ? [LOST] : []), ...effects]);
}

function request(current: FollowSnapshot | null, event: FollowEvent & { kind: "request" }): Step {
  if (current?.state === "accepted" || current?.followUri === event.followUri) {
    return unchanged(current);
  }
  if (event.target === "local-open") {
    return accepted(current, event.followUri, event.at, []);
  }
  const effects = event.target === "remote" ? [send("Follow", event.followUri)] : [];
  return transitioned({ followUri: event.followUri, state: "pending", updatedAt: event.at }, effects);
}
function inbound(current: FollowSnapshot | null, event: FollowEvent & { kind: "inbound" }): Step {
  const answer = [send("Accept", event.followUri)];
  if (current?.state === "accepted" && current.followUri === event.followUri) {
    return { next: current, changed: false, effects: answer };
  }
  if (current?.state === "accepted" || !event.targetLocked) {
    return accepted(current, event.followUri, event.at, answer);
  }
  return current?.followUri === event.followUri
    ? unchanged(current)
    : transitioned({ followUri: event.followUri, state: "pending", updatedAt: event.at });
}

function answered(current: FollowSnapshot, event: FollowEvent & { kind: "accept" | "reject" | "undo" }): Step {
  if (event.kind !== "accept") {
    return ended(current, []);
  }
  return current.state === "accepted" ? unchanged(current) : accepted(current, current.followUri, event.at, []);
}

export function reduceFollow(current: FollowSnapshot | null, event: FollowEvent): Step {
  switch (event.kind) {
    case "request":
      return request(current, event);
    case "inbound":
      return inbound(current, event);
    case "accept":
    case "reject":
    case "undo":
      return current !== null && current.followUri === event.followUri ? answered(current, event) : unchanged(current);
    case "authorize":
      return current?.state === "pending"
        ? accepted(current, current.followUri, event.at, [send("Accept", current.followUri)])
        : unchanged(current);
    case "refuse":
      return current?.state === "pending" ? ended(current, [send("Reject", current.followUri)]) : unchanged(current);
    case "unfollow":
      return current === null ? unchanged(current) : ended(current, [send("Undo", current.followUri)]);
    case "sever":
      return current === null ? unchanged(current) : ended(current, [send("Reject", current.followUri)]);
  }
}

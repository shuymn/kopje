import type { Intent, Peer } from "./follow-model";

// NET-2.

export type ConfirmedAttempt = { token: string; intent: Intent; confirmedAt: number };

export type PeerSide = { state: string; uri: string } | null;

export type AnswerRace = {
  peer: Peer;
  attempts: readonly ConfirmedAttempt[];
  receivedAt: ReadonlyMap<string, number>;
  undoReceivedAt: ReadonlyMap<string, number>;
  mine: PeerSide;
};

function pairApplied(race: AnswerRace, g: string): ConfirmedAttempt[] {
  const applied = race.peer.events.pairAnswer.get(g);
  return race.attempts.filter((a) => a.intent.answer && a.intent.ref !== g && applied?.has(a.token) === true);
}

// NET-2's accepted risk: an answer of an earlier generation POSTed before Kopje received g and applied to g by the
// pair.
export function net2Answer(race: AnswerRace): boolean {
  const g = race.peer.lastRGeneration;
  if (g === null) {
    return false;
  }
  const receivedG = race.receivedAt.get(g) ?? Number.POSITIVE_INFINITY;
  const theirs = race.peer.rl;
  const { mine } = race;
  return (
    pairApplied(race, g).some((a) => a.confirmedAt < receivedG) &&
    mine?.uri === g &&
    ((mine.state === "requested" && theirs?.state === "accepted" && theirs.uri === g) || theirs === null)
  );
}

// NET-2's accepted risk of a kept Reject: g kept the Reject of an earlier generation h, and R's server ended g by the
// pair.
export function keptReject(race: AnswerRace): boolean {
  const g = race.peer.lastRGeneration;
  if (g === null) {
    return false;
  }
  const receivedG = race.receivedAt.get(g) ?? Number.POSITIVE_INFINITY;
  const undoSent = (h: string) =>
    race.peer.sent.some(
      (m) => m.activity.type === "Undo" && m.activity.object.type === "Follow" && m.activity.object.id === h,
    );
  const kept = pairApplied(race, g).some((a) => {
    const h = a.intent.ref!;
    const undoneAt = race.undoReceivedAt.get(h);
    return (
      a.intent.type === "Reject" &&
      a.confirmedAt >= receivedG &&
      ((undoneAt !== undefined && a.confirmedAt < undoneAt) || !undoSent(h))
    );
  });
  return kept && race.mine?.uri === g && race.peer.rl === null;
}

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { type FollowEvent, type FollowSnapshot, reduceFollow } from "../src/core/reducers/follow";
import { type LifecycleEvent, type LifecycleState, reduceLifecycle } from "../src/core/reducers/lifecycle";

// The pure reducers' properties: what holds for every order, repetition and delay of the events a federated server
// receives.

const ACTOR = "https://remote.example/users/bob";
const NOTE = "https://remote.example/notes/1";
const STRANGER = "https://other.example/users/eve";

const FOLLOW_URIS = ["f1", "f2", "f3", "f4"];
const followUri = fc.constantFrom(...FOLLOW_URIS);
const at = fc.integer({ min: 1, max: 1_000_000 });

const followEvent: fc.Arbitrary<FollowEvent> = fc.oneof(
  fc.record({
    kind: fc.constant("request" as const),
    followUri,
    at,
    target: fc.constantFrom("remote" as const, "local-open" as const, "local-locked" as const),
  }),
  fc.record({ kind: fc.constant("inbound" as const), followUri, at, targetLocked: fc.boolean() }),
  fc.record({ kind: fc.constantFrom("accept" as const, "reject" as const, "undo" as const), followUri, at }),
  fc.record({ kind: fc.constantFrom("authorize" as const, "refuse" as const, "unfollow" as const), at }),
);

const countOf = (effects: readonly { kind: string; delta?: number }[]) =>
  effects.reduce((sum, effect) => sum + (effect.kind === "count" ? (effect.delta ?? 0) : 0), 0);

const acceptedCount = (state: FollowSnapshot | null) => (state?.state === "accepted" ? 1 : 0);

describe("the follow reducer", () => {
  it("keeps the counter equal to the accepted state over any sequence of events", () => {
    fc.assert(
      fc.property(fc.array(followEvent, { maxLength: 40 }), (events) => {
        let state: FollowSnapshot | null = null;
        let counter = 0;
        for (const event of events) {
          const step = reduceFollow(state, event);
          counter += countOf(step.effects);
          state = step.next;
          expect([0, 1]).toContain(counter);
          expect(counter).toBe(acceptedCount(state));
        }
      }),
      { numRuns: 500 },
    );
  });

  it("ignores an Accept, Reject or Undo of any generation but the current one", () => {
    const answer = fc.record({
      kind: fc.constantFrom("accept" as const, "reject" as const, "undo" as const),
      followUri,
      at,
    });
    fc.assert(
      fc.property(fc.array(followEvent, { maxLength: 20 }), answer, (events, stale) => {
        let state: FollowSnapshot | null = null;
        for (const event of events) {
          state = reduceFollow(state, event).next;
        }
        fc.pre(state?.followUri !== stale.followUri);
        expect(reduceFollow(state, stale)).toEqual({ next: state, changed: false, effects: [] });
      }),
      { numRuns: 500 },
    );
  });

  it("changes nothing and counts nothing when an event is delivered twice", () => {
    fc.assert(
      fc.property(fc.array(followEvent, { maxLength: 20 }), followEvent, (events, repeated) => {
        let state: FollowSnapshot | null = null;
        for (const event of events) {
          state = reduceFollow(state, event).next;
        }
        const once = reduceFollow(state, repeated);
        const twice = reduceFollow(once.next, repeated);
        expect(twice.next).toEqual(once.next);
        expect(twice.changed).toBe(false);
        expect(countOf(twice.effects)).toBe(0);
      }),
      { numRuns: 500 },
    );
  });

  it("answers a repeated Follow of an accepted follower again, and sends Undo with the current id", () => {
    const first = reduceFollow(null, { kind: "inbound", followUri: "f1", at: 1, targetLocked: false });
    expect(first.next).toEqual({ followUri: "f1", state: "accepted", updatedAt: 1 });
    const retried = reduceFollow(first.next, { kind: "inbound", followUri: "f1", at: 2, targetLocked: false });
    expect(retried).toEqual({
      next: first.next,
      changed: false,
      effects: [{ kind: "send", activity: "Accept", followUri: "f1" }],
    });

    const locked = reduceFollow(null, { kind: "inbound", followUri: "f2", at: 1, targetLocked: true });
    expect(locked).toEqual({ next: { followUri: "f2", state: "pending", updatedAt: 1 }, changed: true, effects: [] });
    expect(reduceFollow(locked.next, { kind: "authorize", at: 2 }).effects).toEqual([
      { kind: "count", delta: 1 },
      { kind: "send", activity: "Accept", followUri: "f2" },
    ]);
    expect(reduceFollow(locked.next, { kind: "refuse", at: 2 })).toEqual({
      next: null,
      changed: true,
      effects: [{ kind: "send", activity: "Reject", followUri: "f2" }],
    });

    const requested = reduceFollow(null, { kind: "request", followUri: "f3", at: 1, target: "remote" });
    expect(requested.effects).toEqual([{ kind: "send", activity: "Follow", followUri: "f3" }]);
    const accepted = reduceFollow(requested.next, { kind: "accept", followUri: "f3", at: 2 });
    expect(reduceFollow(accepted.next, { kind: "unfollow", at: 3 }).effects).toEqual([
      { kind: "count", delta: -1 },
      { kind: "send", activity: "Undo", followUri: "f3" },
    ]);
  });
});

type State = LifecycleState<string>;
type Event = LifecycleEvent<string>;

const MISSING: State = { kind: "missing" };
const TTL = 10_000;
const time = fc.integer({ min: 1, max: 1000 });
const actorUri = fc.constantFrom(ACTOR, STRANGER);
const targetUri = fc.constantFrom(ACTOR, NOTE, STRANGER);

const upsert = fc.record({
  kind: fc.constantFrom("create" as const, "update" as const),
  targetUri,
  actorUri,
  at: time,
  updatedAt: time,
  data: fc.string(),
});
const deletion = fc.record({ kind: fc.constant("delete" as const), targetUri, actorUri, at: time, ttlMs: fc.nat(TTL) });
const lifecycleEvent: fc.Arbitrary<Event> = fc.oneof(upsert, deletion);

const lifecycleState: fc.Arbitrary<State> = fc.oneof(
  fc.constant(MISSING),
  fc.record({ kind: fc.constant("live" as const), actorUri, updatedAt: time, data: fc.string() }),
  fc.record({ kind: fc.constant("tombstone" as const), actorUri, deletedAt: time, expiresAt: fc.nat(2 * TTL) }),
);

const run = (state: State, events: Event[]) =>
  events.reduce((current, event) => reduceLifecycle(current, event).next, state);

describe("the lifecycle reducer", () => {
  it("reaches the same state when an event is delivered twice", () => {
    fc.assert(
      fc.property(lifecycleState, lifecycleEvent, (state, event) => {
        const once = reduceLifecycle(state, event).next;
        expect(reduceLifecycle(once, event).next).toEqual(once);
      }),
      { numRuns: 1000 },
    );
  });

  it("ends as the same tombstone whichever of Create and Delete arrives first", () => {
    fc.assert(
      fc.property(time, time, time, fc.string(), (createdAt, deletedAt, updatedAt, data) => {
        const create: Event = { kind: "create", targetUri: NOTE, actorUri: ACTOR, at: createdAt, updatedAt, data };
        const remove: Event = { kind: "delete", targetUri: NOTE, actorUri: ACTOR, at: deletedAt, ttlMs: TTL };
        const tombstone = { kind: "tombstone", actorUri: ACTOR, deletedAt, expiresAt: deletedAt + TTL };
        expect(run(MISSING, [create, remove])).toEqual(tombstone);
        expect(run(MISSING, [remove, create])).toEqual(tombstone);
      }),
      { numRuns: 500 },
    );
  });

  it("lets nothing change a tombstone before it expires, and anything create again once it has", () => {
    fc.assert(
      fc.property(lifecycleEvent, (event) => {
        const tombstone: State = { kind: "tombstone", actorUri: ACTOR, deletedAt: 0, expiresAt: 1001 };
        expect(reduceLifecycle(tombstone, event)).toEqual({ next: tombstone, changed: false, effects: [] });
      }),
      { numRuns: 500 },
    );
    const expired: State = { kind: "tombstone", actorUri: ACTOR, deletedAt: 0, expiresAt: 5 };
    const create: Event = { kind: "create", targetUri: NOTE, actorUri: ACTOR, at: 5, updatedAt: 5, data: "again" };
    expect(reduceLifecycle(expired, create).next).toEqual({
      kind: "live",
      actorUri: ACTOR,
      updatedAt: 5,
      data: "again",
    });
  });

  it("keeps the newest Update whichever order two arrive in, and ignores an older or equal one", () => {
    const stamps = fc.uniqueArray(fc.integer({ min: 2, max: 1000 }), { minLength: 2, maxLength: 2 });
    fc.assert(
      fc.property(stamps, ([first = 0, second = 0]) => {
        const live: State = { kind: "live", actorUri: ACTOR, updatedAt: 1, data: "original" };
        const update = (updatedAt: number): Event => ({
          kind: "update",
          targetUri: NOTE,
          actorUri: ACTOR,
          at: 2000,
          updatedAt,
          data: `version ${updatedAt}`,
        });
        const newest = Math.max(first, second);
        const expected = { kind: "live", actorUri: ACTOR, updatedAt: newest, data: `version ${newest}` };
        expect(run(live, [update(first), update(second)])).toEqual(expected);
        expect(run(live, [update(second), update(first)])).toEqual(expected);
        expect(reduceLifecycle(expected as State, update(Math.min(first, second))).changed).toBe(false);
        expect(reduceLifecycle(expected as State, update(newest)).changed).toBe(false);
      }),
      { numRuns: 500 },
    );
  });

  it("lets only the owner change or delete a target", () => {
    const live: State = { kind: "live", actorUri: ACTOR, updatedAt: 1, data: "original" };
    const update: Event = { kind: "update", targetUri: NOTE, actorUri: STRANGER, at: 9, updatedAt: 9, data: "x" };
    const remove: Event = { kind: "delete", targetUri: NOTE, actorUri: STRANGER, at: 9, ttlMs: TTL };
    expect(reduceLifecycle(live, update).changed).toBe(false);
    expect(reduceLifecycle(live, remove).changed).toBe(false);
    expect(reduceLifecycle(MISSING, remove).next).toEqual(MISSING);
    expect(reduceLifecycle(MISSING, { ...update, kind: "create" }).next).toEqual(MISSING);
    expect(reduceLifecycle(MISSING, { ...update, actorUri: ACTOR }).next).toEqual(MISSING);
    expect(reduceLifecycle(MISSING, { ...remove, targetUri: ACTOR, actorUri: ACTOR }).next.kind).toBe("tombstone");
  });
});

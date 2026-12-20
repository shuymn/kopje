import fc from "fast-check";
import { Parser } from "htmlparser2";
import { describe, expect, it } from "vitest";

import { FILTER_ACTIONS, FILTER_CONTEXTS, matchFilters, type StoredFilter } from "../src/core/filters";
import { type ListRow, listShows, REPLIES_POLICIES } from "../src/core/lists";
import { castVote, type NewPoll, retalliedPoll, savedPoll, type StoredPoll } from "../src/core/poll";
import {
  approversPolicy,
  clampedQuotePolicy,
  countsAsQuote,
  QUOTE_POLICIES,
  type QuoteState,
  quoteCheck,
  quoteDenial,
} from "../src/core/quotes";
import { type FollowEvent, type FollowSnapshot, reduceFollow } from "../src/core/reducers/follow";
import { type LifecycleEvent, type LifecycleState, reduceLifecycle } from "../src/core/reducers/lifecycle";
import {
  addressedIds,
  addressedMentions,
  currentMentions,
  mentionsAfterEdit,
  newlyMentionedIds,
  type StoredMention,
} from "../src/core/stored";
import {
  API_VISIBILITIES,
  boostVisibility,
  canView,
  isDistributable,
  isPubliclyReadable,
  profileVisibilities,
  quoteVisibility,
  type Visibility,
} from "../src/core/visibility";
import {
  jsonStringBytes,
  profileFieldHtml,
  REMOTE_BIO_BYTES,
  remoteHtmlText,
  sanitizeRemoteBio,
  sanitizeRemoteCodePoints,
  sanitizeRemoteContent,
  sanitizeStoredHtml,
  STATUS_CONTENT_BYTES,
} from "../src/security/html";

// The laws of the pure domain (src/core) and of the sanitizer (src/security/html.ts): what holds over every state a
// reducer can reach, over the whole of a finite decision table, and over whatever text another server may send.
// test/reducers.test.ts holds the reducers to the orders and delays of delivery.

const BOOLEANS = [false, true] as const;
const ascending = (a: number, b: number) => a - b;

// Every combination of one value from each axis.
function product<const Axes extends readonly (readonly unknown[])[]>(
  ...axes: Axes
): { [Axis in keyof Axes]: Axes[Axis][number] }[] {
  const combined = axes.reduce<unknown[][]>(
    (rows, axis) => rows.flatMap((row) => axis.map((value) => [...row, value])),
    [[]],
  );
  return combined as { [Axis in keyof Axes]: Axes[Axis][number] }[];
}

describe("every state the follow reducer can reach", () => {
  const AT = 1;
  const URIS = ["f1", "f2"] as const;
  const ANSWERS = ["accept", "reject", "undo"] as const;
  const EVENTS: readonly FollowEvent[] = [
    ...URIS.flatMap((followUri): FollowEvent[] => [
      ...(["remote", "local-open", "local-locked"] as const).map((target): FollowEvent => ({
        kind: "request",
        followUri,
        at: AT,
        target,
      })),
      ...BOOLEANS.map((targetLocked): FollowEvent => ({ kind: "inbound", followUri, at: AT, targetLocked })),
      ...ANSWERS.map((kind): FollowEvent => ({ kind, followUri, at: AT })),
    ]),
    ...(["authorize", "refuse", "unfollow", "sever"] as const).map((kind): FollowEvent => ({ kind, at: AT })),
  ];

  type State = FollowSnapshot | null;
  const keyOf = (state: State) => (state === null ? "none" : `${state.state} ${state.followUri}`);
  const acceptedCount = (state: State) => (state?.state === "accepted" ? 1 : 0);
  const counted = (effects: readonly { kind: string; delta?: number }[]) =>
    effects.flatMap((effect) => (effect.kind === "count" ? [effect.delta ?? 0] : []));

  // Breadth first from no follow at all, over every event at every state found.
  function reachableStates(): State[] {
    const seen = new Map<string, State>([[keyOf(null), null]]);
    const frontier: State[] = [null];
    for (let state = frontier.shift(); state !== undefined; state = frontier.shift()) {
      for (const event of EVENTS) {
        const { next } = reduceFollow(state, event);
        if (!seen.has(keyOf(next))) {
          seen.set(keyOf(next), next);
          frontier.push(next);
        }
      }
    }
    return [...seen.values()];
  }

  const STATES = reachableStates();
  const PAIRS = product(STATES, EVENTS);

  it("is no follow, or one pending or accepted generation of it", () => {
    const generations = URIS.flatMap((uri) => [`accepted ${uri}`, `pending ${uri}`]);
    expect(STATES.map(keyOf).toSorted()).toEqual([...generations, "none"].toSorted());
    expect(PAIRS).toHaveLength(STATES.length * EVENTS.length);
  });

  // From no follow the counter is 0, and each step moves it by what it counts: so along any path it equals 1 for an
  // accepted follow and 0 otherwise.
  it("counts in each step exactly what the step changes of the accepted state", () => {
    for (const [state, event] of PAIRS) {
      const step = reduceFollow(state, event);
      const deltas = counted(step.effects);
      expect(deltas.length, `${keyOf(state)} + ${event.kind}`).toBeLessThanOrEqual(1);
      expect(acceptedCount(state) + (deltas[0] ?? 0), `${keyOf(state)} + ${event.kind}`).toBe(acceptedCount(step.next));
    }
  });

  it("says it changed exactly when the state differs, and names only the event's or the current generation", () => {
    for (const [state, event] of PAIRS) {
      const step = reduceFollow(state, event);
      expect(step.changed, `${keyOf(state)} + ${event.kind}`).toBe(keyOf(step.next) !== keyOf(state));
      const named = step.effects.flatMap((effect) => (effect.kind === "send" ? [effect.followUri] : []));
      const known = [state?.followUri, "followUri" in event ? event.followUri : undefined];
      expect(named.filter((uri) => !known.includes(uri))).toEqual([]);
    }
  });

  it("changes nothing and counts nothing when an event is delivered again at once", () => {
    for (const [state, event] of PAIRS) {
      const once = reduceFollow(state, event);
      const twice = reduceFollow(once.next, event);
      expect(twice.next, `${keyOf(state)} + ${event.kind}`).toEqual(once.next);
      expect(twice.changed, `${keyOf(state)} + ${event.kind}`).toBe(false);
      expect(counted(twice.effects)).toEqual([]);
    }
  });

  it("ignores an Accept, Reject or Undo of any generation but the current one", () => {
    for (const [state, kind, followUri] of product(STATES, ANSWERS, [...URIS, "never-requested"])) {
      if (state?.followUri !== followUri) {
        expect(reduceFollow(state, { kind, followUri, at: AT + 1 }), `${keyOf(state)} + ${kind} ${followUri}`).toEqual({
          next: state,
          changed: false,
          effects: [],
        });
      }
    }
  });
});

describe("the versions of a status another server tells of", () => {
  const ACTOR = "https://remote.example/users/mona";
  const NOTE = `${ACTOR}/statuses/1`;
  type Held = LifecycleState<string>;
  type Told = LifecycleEvent<string>;
  // Mastodon tells its times in whole seconds, so a first edit may carry the very second its status was written in.
  const second = fc.integer({ min: 1, max: 20 }).map((count) => count * 1000);
  const version = fc.option(second, { nil: null });
  const telling = fc.constantFrom("create" as const, "update" as const);
  const wording = (updatedAt: number | null) => (updatedAt === null ? "as written" : `edited at ${updatedAt}`);
  const held = (updatedAt: number | null): Held => ({
    kind: "live",
    actorUri: ACTOR,
    updatedAt,
    data: wording(updatedAt),
  });
  const told = (updatedAt: number | null, kind: Told["kind"] = "update"): Told =>
    kind === "delete"
      ? { kind, targetUri: NOTE, actorUri: ACTOR, at: 100_000, ttlMs: 1000 }
      : { kind, targetUri: NOTE, actorUri: ACTOR, at: 100_000, updatedAt, data: wording(updatedAt) };

  it("takes the first edit of a status nobody edited, also one told in the second the status was written in", () => {
    fc.assert(
      fc.property(second, telling, (writtenAt, kind) => {
        expect(reduceLifecycle(held(null), told(writtenAt, kind))).toEqual({
          next: held(writtenAt),
          changed: true,
          effects: [],
        });
      }),
    );
  });

  it("changes nothing when told again the version it holds, as a poll's new tally tells it", () => {
    fc.assert(
      fc.property(version, telling, (heldAt, kind) => {
        const unchanged = { next: held(heldAt), changed: false, effects: [] };
        expect(reduceLifecycle(held(heldAt), told(null, kind))).toEqual(unchanged);
        expect(reduceLifecycle(held(heldAt), told(heldAt, kind))).toEqual(unchanged);
      }),
    );
  });

  it("ends at the latest edit whichever order the versions arrive in, and never goes back to an older one", () => {
    const age = (state: Held) => (state.kind === "live" ? (state.updatedAt ?? 0) : Number.NaN);
    fc.assert(
      fc.property(fc.array(fc.tuple(version, telling), { maxLength: 8 }), (versions) => {
        let state = held(null);
        for (const [updatedAt, kind] of versions) {
          const step = reduceLifecycle(state, told(updatedAt, kind));
          expect(age(step.next)).toBeGreaterThanOrEqual(age(state));
          expect(step.changed).toBe(age(step.next) > age(state));
          state = step.next;
        }
        const edits = versions.flatMap(([updatedAt]) => updatedAt ?? []);
        expect(state).toEqual(held(edits.length === 0 ? null : Math.max(...edits)));
      }),
      { numRuns: 500 },
    );
  });

  it("lets no version bring back a status its author deleted", () => {
    fc.assert(
      fc.property(version, version, telling, (heldAt, toldAt, kind) => {
        const tombstone = reduceLifecycle(held(heldAt), told(null, "delete")).next;
        expect(tombstone.kind).toBe("tombstone");
        expect(reduceLifecycle(tombstone, told(toldAt, kind))).toEqual({
          next: tombstone,
          changed: false,
          effects: [],
        });
      }),
    );
  });
});

describe("who may quote a status", () => {
  const AUTHOR = "1";
  const QUOTER = "2";
  const POLICIES = [...QUOTE_POLICIES, "everyone"] as const;
  const CASES = product(API_VISIBILITIES, POLICIES, BOOLEANS, BOOLEANS, BOOLEANS, BOOLEANS, BOOLEANS).map(
    ([visibility, policy, isBoost, isSelf, blocked, quoterFollowsAuthor, authorFollowsQuoter]) => ({
      visibility,
      policy,
      isBoost,
      isSelf,
      relation: { blocked, quoterFollowsAuthor, authorFollowsQuoter },
    }),
  );
  type Case = (typeof CASES)[number];

  function ruled(given: Case) {
    let asked = 0;
    const target = {
      account_id: AUTHOR,
      visibility: given.visibility,
      reblog_of_id: given.isBoost ? "9" : null,
      quote_policy: given.policy,
    };
    const denial = quoteDenial(target, given.isSelf ? AUTHOR : QUOTER, () => {
      asked++;
      return given.relation;
    });
    return { denial, asked };
  }

  const admittedByPolicy = ({ policy, relation }: Case) =>
    policy === "public" ||
    (policy === "followers" && relation.quoterFollowsAuthor) ||
    (policy === "following" && relation.authorFollowsQuoter);

  it("calls a direct status and a boost unquotable, by their own author too", () => {
    for (const given of CASES.filter((given) => given.isBoost || given.visibility === "direct")) {
      expect(ruled(given), JSON.stringify(given)).toEqual({ denial: "unquotable", asked: 0 });
    }
  });

  it("lets the author quote any other status of their own, and nobody else a followers-only one", () => {
    for (const given of CASES.filter((given) => !given.isBoost && given.visibility !== "direct")) {
      if (given.isSelf) {
        expect(ruled(given), JSON.stringify(given)).toEqual({ denial: null, asked: 0 });
      } else if (given.visibility === "private") {
        expect(ruled(given), JSON.stringify(given)).toEqual({ denial: "quote-denied", asked: 0 });
      }
    }
  });

  it("admits another account to a public or unlisted status as its policy says, and never one that is blocked", () => {
    const open = CASES.filter((given) => !given.isBoost && !given.isSelf && isDistributable(given.visibility));
    expect(open).toHaveLength(2 * POLICIES.length * 8);
    for (const given of open) {
      const admitted = admittedByPolicy(given) && !given.relation.blocked;
      expect(ruled(given), JSON.stringify(given)).toEqual({ denial: admitted ? null : "quote-denied", asked: 1 });
    }
  });

  it("clamps a policy to nobody for a status that is not distributable, and for a policy it does not know", () => {
    for (const [policy, visibility] of product(POLICIES, API_VISIBILITIES)) {
      const clamped = clampedQuotePolicy(policy, visibility);
      const kept = isDistributable(visibility) && policy !== "everyone";
      expect(clamped, `${policy} ${visibility}`).toBe(kept ? policy : "nobody");
      expect(clampedQuotePolicy(clamped, visibility)).toBe(clamped);
    }
  });

  it("counts a quote exactly when it is accepted, no boost, and public or unlisted", () => {
    const STATES = [
      "pending",
      "accepted",
      "rejected",
      "revoked",
      "deleted",
      "unauthorized",
    ] as const satisfies readonly QuoteState[];
    for (const [quote_id, quote_state, reblog_of_id, visibility] of product(
      [null, "7"],
      [null, ...STATES],
      [null, "8"],
      API_VISIBILITIES,
    )) {
      const counts =
        quote_id !== null && quote_state === "accepted" && reblog_of_id === null && isDistributable(visibility);
      expect(countsAsQuote({ quote_id, quote_state, reblog_of_id, visibility })).toBe(counts);
    }
  });

  it("reads another server's approvers as everyone, its followers, the accounts it follows, or nobody", () => {
    const FOLLOWERS = "https://remote.example/users/rita/followers";
    const FOLLOWING = "https://remote.example/users/rita/following";
    const named = [[], [FOLLOWERS], [FOLLOWING], [FOLLOWING, FOLLOWERS], ["https://remote.example/users/rita"]];
    for (const [everyone, collections, followers_uri, following_uri] of product(
      BOOLEANS,
      named,
      [FOLLOWERS, null],
      [FOLLOWING, null],
    )) {
      const policy = approversPolicy({ everyone, collections }, { followers_uri, following_uri });
      const toFollowers = collections.some((uri) => uri === followers_uri);
      const toFollowing = collections.some((uri) => uri === following_uri);
      const expected = toFollowers ? "followers" : toFollowing ? "following" : "nobody";
      expect(policy, JSON.stringify({ everyone, collections, followers_uri, following_uri })).toBe(
        everyone ? "public" : expected,
      );
      expect(approversPolicy(null, { followers_uri, following_uri })).toBe("nobody");
    }
  });

  it("verifies a quote another server tells of while it is pending or names a stamp it has not seen", () => {
    const STAMPS = [null, "https://remote.example/stamps/a", "https://remote.example/stamps/b"];
    const settled = ["pending", "accepted", "rejected", "revoked"] as const satisfies readonly QuoteState[];
    expect(quoteCheck(null, STAMPS[1] ?? null, "kopje.test")).toBeNull();
    for (const [is_local, quote_uri, quote_state, quote_approval_uri, stampUri] of product(
      [0, 1],
      [null, "https://remote.example/notes/quoted"],
      settled,
      STAMPS,
      STAMPS,
    )) {
      const status = { id: "5", is_local, quote_uri, quote_state, quote_approval_uri };
      const unseen = stampUri !== null && stampUri !== quote_approval_uri;
      const checked = is_local === 0 && quote_uri !== null && (quote_state === "pending" || unseen);
      expect(quoteCheck(status, stampUri, "kopje.test"), JSON.stringify({ status, stampUri })).toEqual(
        checked ? { kind: "verify-quote", domain: "kopje.test", statusId: "5", stampUri } : null,
      );
    }
  });
});

describe("who may read a status", () => {
  const AUTHOR = "1";
  const VIEWER = "2";
  const mentioning = (mentioned: boolean) => JSON.stringify(mentioned ? [{ id: VIEWER }] : [{ id: "3" }]);
  const STATUSES = product(API_VISIBILITIES, BOOLEANS).map(([visibility, mentioned]) => ({
    visibility,
    mentioned,
    account_id: AUTHOR,
    mentions_json: mentioning(mentioned),
  }));
  // Everyone, the author's followers, or those a status names.
  const audienceOf = (visibility: Visibility) =>
    isPubliclyReadable(visibility) ? 2 : visibility === "private" ? 1 : 0;

  it("widens the audience from anonymous to a stranger, to a follower, to the author", () => {
    for (const status of STATUSES) {
      const anonymous = canView(status, null);
      const stranger = canView(status, VIEWER, () => false);
      const follower = canView(status, VIEWER, () => true);
      const author = canView(status, AUTHOR, () => false);
      const chain = [anonymous, stranger, follower, author].map(Number);
      expect(chain, JSON.stringify(status)).toEqual(chain.toSorted(ascending));
      expect(author).toBe(true);
      expect(anonymous).toBe(isPubliclyReadable(status.visibility));
    }
  });

  it("shows a direct status to those it mentions alone, and a followers-only one to followers alone", () => {
    for (const [status, follows] of product(STATUSES, BOOLEANS)) {
      let asked = 0;
      const readable = canView(status, VIEWER, () => {
        asked++;
        return follows;
      });
      const expected = { public: true, unlisted: true, private: follows, direct: status.mentioned };
      expect(readable, JSON.stringify({ status, follows })).toBe(expected[status.visibility]);
      expect(asked).toBe(status.visibility === "private" ? 1 : 0);
    }
  });

  it("gives a boost no wider an audience than its original, and never a direct one", () => {
    for (const [original, wanted] of product(API_VISIBILITIES, API_VISIBILITIES)) {
      const boost = boostVisibility(original, wanted);
      expect(boost === null, `${original} as ${wanted}`).toBe(original === "direct");
      if (boost !== null) {
        expect(boost).not.toBe("direct");
        expect(audienceOf(boost)).toBeLessThanOrEqual(audienceOf(original));
        expect(boost).toBe(isDistributable(original) && wanted !== "direct" ? wanted : "private");
        expect(boostVisibility(original, boost)).toBe(boost);
      }
    }
  });

  it("gives a quote of a followers-only status no wider an audience than it, and any other the one asked for", () => {
    for (const [quoted, wanted] of product(API_VISIBILITIES, API_VISIBILITIES)) {
      const quote = quoteVisibility(quoted, wanted);
      const label = `${quoted} quoted as ${wanted}`;
      expect(audienceOf(quote), label).toBeLessThanOrEqual(audienceOf(wanted));
      expect(quoteVisibility(quoted, quote), label).toBe(quote);
      if (quoted === "private") {
        expect(isDistributable(quote), label).toBe(false);
        expect(quote, label).toBe(isDistributable(wanted) ? "private" : wanted);
      } else {
        expect(quote, label).toBe(wanted);
      }
    }
  });

  it("lists on a profile what the viewer may read of it, but for the direct statuses", () => {
    for (const [viewerId, follows] of product([null, VIEWER, AUTHOR], BOOLEANS)) {
      if (viewerId === null && follows) {
        continue;
      }
      const listed = profileVisibilities(AUTHOR, viewerId, follows);
      for (const visibility of API_VISIBILITIES) {
        const status = { visibility, account_id: AUTHOR, mentions_json: "[]" };
        const readable = visibility !== "direct" && canView(status, viewerId, () => follows);
        expect(listed.includes(visibility), `${visibility} to ${viewerId}, following: ${follows}`).toBe(readable);
      }
    }
  });
});

describe("whom a status addresses across its edits", () => {
  const AUTHOR = "1";
  const ACCOUNTS = ["2", "3", "4", "5", "6"] as const;
  const mentionOf = (id: string): StoredMention => ({
    id,
    username: `user${id}`,
    url: `https://kopje.test/@user${id}`,
    acct: `user${id}`,
    uri: `https://kopje.test/ap/users/user${id}`,
  });
  const textNaming = (ids: readonly string[]) => JSON.stringify(ids.map(mentionOf));
  const named = fc.uniqueArray(fc.constantFrom(...ACCOUNTS));
  // A status as it was created or imported, with the accounts it reached without naming them, then each edit's text.
  const life = fc.record({ created: named, unnamed: named, edits: fc.array(named, { maxLength: 8 }) }).map((drawn) => {
    const silent = drawn.unnamed.filter((id) => !drawn.created.includes(id));
    const first = JSON.stringify([
      ...drawn.created.map(mentionOf),
      ...silent.map((id) => ({ ...mentionOf(id), silent: true })),
    ]);
    const stored = [first];
    for (const text of drawn.edits) {
      stored.push(mentionsAfterEdit(stored.at(-1) ?? first, textNaming(text)));
    }
    return { ...drawn, silent, texts: [drawn.created, ...drawn.edits], stored };
  });
  const direct = (mentions_json: string) => ({ visibility: "direct" as const, account_id: AUTHOR, mentions_json });

  it("names after every edit exactly the accounts the latest text names, as the text wrote them", () => {
    fc.assert(
      fc.property(life, ({ texts, stored }) => {
        for (const [version, json] of stored.entries()) {
          expect(currentMentions(json)).toEqual((texts[version] ?? []).map(mentionOf));
        }
      }),
    );
  });

  it("never takes an account out of the addressed, so no edit revokes a direct status from a reader", () => {
    fc.assert(
      fc.property(life, ({ texts, silent, stored }) => {
        const reached = new Set<string>(silent);
        for (const [version, json] of stored.entries()) {
          for (const id of texts[version] ?? []) {
            reached.add(id);
          }
          expect(addressedIds(json).toSorted()).toEqual([...reached].toSorted());
          for (const viewer of ACCOUNTS) {
            expect(canView(direct(json), viewer), `${viewer} reading version ${version}`).toBe(reached.has(viewer));
          }
        }
      }),
    );
  });

  it("lists each addressed account once, and names one again that an edit had taken out", () => {
    fc.assert(
      fc.property(life, named, ({ stored }, again) => {
        const last = stored.at(-1) ?? "[]";
        const restored = mentionsAfterEdit(last, textNaming(again));
        for (const json of [...stored, restored]) {
          const ids = addressedIds(json);
          expect(ids).toEqual([...new Set(ids)]);
        }
        expect(currentMentions(restored)).toEqual(again.map(mentionOf));
        expect(addressedIds(restored).toSorted()).toEqual([...new Set([...addressedIds(last), ...again])].toSorted());
        expect(mentionsAfterEdit(restored, textNaming(again))).toBe(restored);
      }),
    );
  });

  it("tells an account of a mention once, when a text first names it, unless the status had reached it before", () => {
    fc.assert(
      fc.property(life, ({ texts, silent, stored }) => {
        const told = stored.flatMap((json, version) => newlyMentionedIds(stored[version - 1] ?? "[]", json));
        expect(told).toEqual([...new Set(told)]);
        const namedAnew = [...new Set(texts.flat())].filter((id) => !silent.includes(id));
        expect(told.toSorted()).toEqual(namedAnew.toSorted());
      }),
    );
  });

  it("reads a row written before any account was silent as naming every account it lists", () => {
    const legacy = textNaming(["2", "3"]);
    expect(currentMentions(legacy)).toEqual(addressedMentions(legacy));
    expect(addressedIds('[{"id":"2"}]')).toEqual(["2"]);
  });
});

describe("which replies a list shows", () => {
  const OWNER = "1";
  const MEMBER = "2";
  const OTHER_MEMBER = "3";
  const FOLLOWED = "4";
  const STRANGER = "5";
  const FOLLOWS = [MEMBER, OTHER_MEMBER, FOLLOWED];
  const listOf = (replies_policy: ListRow["replies_policy"]): ListRow => ({
    id: "10",
    account_id: OWNER,
    title: "Friends",
    replies_policy,
    exclusive: 0,
    member_ids_json: JSON.stringify([MEMBER, OTHER_MEMBER]),
    created_at: 1,
  });
  const shows = (policy: ListRow["replies_policy"], target: string | null) =>
    listShows(listOf(policy), { account_id: MEMBER, in_reply_to_account_id: target }, (id) => FOLLOWS.includes(id));
  const TARGETS = [null, MEMBER, OWNER, OTHER_MEMBER, FOLLOWED, STRANGER];

  it("shows under each policy what the narrower ones show: none, then the list, then the followed", () => {
    for (const target of TARGETS) {
      const widening = (["none", "list", "followed"] as const).map((policy) => Number(shows(policy, target)));
      expect(widening, String(target)).toEqual(widening.toSorted(ascending));
    }
  });

  it("always shows what is no reply, a member's own thread and a reply to the owner, and never one to a stranger", () => {
    for (const policy of REPLIES_POLICIES) {
      expect([null, MEMBER, OWNER].map((target) => shows(policy, target))).toEqual([true, true, true]);
      expect(shows(policy, STRANGER)).toBe(false);
      expect(shows(policy, OTHER_MEMBER)).toBe(policy !== "none");
      expect(shows(policy, FOLLOWED)).toBe(policy === "followed");
    }
  });
});

describe("a poll", () => {
  const HOUR = 3_600_000;
  const VOTERS = ["v1", "v2", "v3"] as const;
  const title = fc.string({ unit: fc.constantFrom("a", "b", "\n", " ", "日"), minLength: 1, maxLength: 4 });
  const asked: fc.Arbitrary<NewPoll> = fc.record({
    options: fc.uniqueArray(title, { minLength: 2, maxLength: 4 }),
    expiresIn: fc.constant(HOUR / 1000),
    multiple: fc.boolean(),
    hideTotals: fc.boolean(),
    emojis: fc.constant([]),
  });
  const attempt = fc.record({
    voter: fc.constantFrom(...VOTERS),
    choices: fc.array(fc.integer({ min: -1, max: 4 }), { maxLength: 3 }),
    now: fc.constantFrom(0, HOUR - 1, HOUR, HOUR + 1),
  });
  type Attempt = { voter: string; choices: number[]; now: number };

  const opened = (poll: NewPoll) => savedPoll(null, poll, 0) as StoredPoll;

  // What the rules of voting say of an attempt, from the votes counted so far.
  function ruling(poll: StoredPoll, { voter, choices, now }: Attempt): "expired" | "invalid" | "voted" | "counted" {
    if (poll.expires_at !== null && now >= poll.expires_at) {
      return "expired";
    }
    const known = choices.every((choice) => choice >= 0 && choice < poll.options.length);
    const repeated = new Set(choices).size !== choices.length;
    if (choices.length === 0 || !known || repeated || (!poll.multiple && choices.length > 1)) {
      return "invalid";
    }
    const earlier = poll.votes[voter] ?? [];
    const again = poll.multiple ? choices.some((choice) => earlier.includes(choice)) : earlier.length > 0;
    return again ? "voted" : "counted";
  }

  function voted(poll: StoredPoll, attempts: readonly Attempt[]): StoredPoll {
    return attempts.reduce((current, { voter, choices, now }) => {
      const next = castVote(current, voter, choices, now);
      return typeof next === "string" ? current : next;
    }, poll);
  }

  function expectTallied(poll: StoredPoll): void {
    const ballots = Object.values(poll.votes);
    expect(poll.options.map((option) => option.votes_count)).toEqual(
      poll.options.map((_, index) => ballots.filter((choices) => choices.includes(index)).length),
    );
    expect(poll.voters_count).toBe(ballots.length);
    for (const choices of ballots) {
      expect(new Set(choices).size).toBe(choices.length);
      expect(choices.length).toBeGreaterThanOrEqual(1);
      expect(choices.length).toBeLessThanOrEqual(poll.multiple ? poll.options.length : 1);
      expect(choices.every((choice) => choice >= 0 && choice < poll.options.length)).toBe(true);
    }
  }

  it("counts each choice once per voter who made it, and refuses the rest without a trace", () => {
    fc.assert(
      fc.property(asked, fc.array(attempt, { maxLength: 25 }), (poll, attempts) => {
        let current = opened(poll);
        for (const cast of attempts) {
          const expected = ruling(current, cast);
          const before = structuredClone(current);
          const next = castVote(current, cast.voter, cast.choices, cast.now);
          expect(current).toEqual(before);
          expect(typeof next === "string" ? next : "counted").toBe(expected);
          current = typeof next === "string" ? current : next;
          expectTallied(current);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("takes another server's new tallies and keeps the votes cast here while the choices stay the same", () => {
    const tallies = fc.array(fc.nat(50), { minLength: 4, maxLength: 4 });
    fc.assert(
      fc.property(asked, asked, fc.array(attempt, { maxLength: 10 }), tallies, (poll, other, attempts, counts) => {
        const before = { ...voted(opened(poll), attempts), told: true };
        const telling = (asked: NewPoll): StoredPoll => ({
          ...opened(asked),
          options: asked.options.map((title, index) => ({ title, votes_count: counts[index] ?? 0 })),
          voters_count: null,
          expires_at: 2 * HOUR,
        });
        const same = telling(poll);
        const retallied = retalliedPoll(before, same);
        expect(retallied).toEqual({ ...same, votes: before.votes, told: true });
        expect(retalliedPoll(retallied, same)).toEqual(retallied);
        expect(retalliedPoll(null, same)).toEqual(same);

        const changed = telling(other);
        const sameChoices =
          other.multiple === poll.multiple && JSON.stringify(other.options) === JSON.stringify(poll.options);
        expect(retalliedPoll(before, changed)).toEqual(
          sameChoices ? { ...changed, votes: before.votes, told: true } : changed,
        );
      }),
      { numRuns: 300 },
    );
  });

  it("tells choices apart by each title, whatever characters the titles hold", () => {
    const broken: NewPoll = { options: ["a\nb", "c"], expiresIn: 3600, multiple: false, hideTotals: false, emojis: [] };
    const before = voted(opened(broken), [{ voter: "v1", choices: [0], now: 0 }]);
    for (const options of [
      ["a", "b\nc"],
      ["a", "b", "c"],
    ]) {
      const respelled = { ...broken, options };
      expect(savedPoll(before, respelled, 5)).toEqual(savedPoll(null, respelled, 5));
      expect(retalliedPoll(before, opened(respelled))).toEqual(opened(respelled));
    }
  });

  it("keeps the count through an edit that leaves the choices alone, and starts it again otherwise", () => {
    fc.assert(
      fc.property(asked, asked, fc.array(attempt, { maxLength: 10 }), (poll, other, attempts) => {
        const before = voted(opened(poll), attempts);
        const kept = savedPoll(before, { ...poll, expiresIn: 2 * (HOUR / 1000), hideTotals: !poll.hideTotals }, 5);
        expect(kept).toEqual({ ...before, expires_at: 5 + 2 * HOUR, hide_totals: !poll.hideTotals });

        const sameChoices =
          other.multiple === poll.multiple && JSON.stringify(other.options) === JSON.stringify(poll.options);
        const edited = savedPoll(before, other, 5);
        expect(edited).toEqual(
          sameChoices ? { ...before, expires_at: 5 + HOUR, hide_totals: other.hideTotals } : savedPoll(null, other, 5),
        );
        expect(savedPoll(before, null, 5)).toBeNull();
      }),
      { numRuns: 300 },
    );
  });
});

describe("a keyword filter", () => {
  // What Mastodon's word boundary counts as part of a word, in and above the Basic Multilingual Plane, and what not.
  const WORD = ["x", "9", "_", "é", "́", "日", "𝒳"];
  const GAP = [" ", "-", ".", "!", "\n", "😀"];
  const NOW = 1000;
  const keyword = fc.string({ unit: fc.constantFrom("a", "b", "c"), minLength: 1, maxLength: 4 });
  const around = fc.string({ unit: fc.constantFrom(...WORD, ...GAP), maxLength: 4 });
  const gap = fc.constantFrom(...GAP);

  const filterOf = (keywords: { keyword: string; whole_word: boolean }[], more: Partial<StoredFilter> = {}) => ({
    id: "1",
    title: "Filter",
    context: [...FILTER_CONTEXTS],
    filter_action: "warn" as const,
    expires_at: null,
    keywords: keywords.map((entry, index) => ({ id: String(index), ...entry })),
    statuses: [],
    ...more,
  });
  const matches = (text: string, keyword: string, whole_word: boolean) =>
    matchFilters([filterOf([{ keyword, whole_word }])], null, NOW, { ids: [], text }).length === 1;
  const joins = (edge: string | undefined) => edge !== undefined && WORD.includes(edge);

  it("matches a whole word exactly where no word character adjoins it", () => {
    fc.assert(
      fc.property(keyword, around, around, (word, before, after) => {
        const text = `${before}${word}${after}`;
        const free = !joins([...before].at(-1)) && !joins([...after][0]);
        expect(matches(text, word, true), JSON.stringify(text)).toBe(free);
        expect(matches(text, word, false)).toBe(true);
        expect(matches(`${text} ${word}`, word, true)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it("bounds only the ends of a keyword that are word characters", () => {
    fc.assert(
      fc.property(keyword, gap, gap, around, around, (word, opening, closing, before, after) => {
        expect(matches(`${before}${opening}${word}${closing}${after}`, `${opening}${word}${closing}`, true)).toBe(true);
        const openEnded = `${word}${closing}`;
        expect(matches(`${before}${openEnded}${after}`, openEnded, true)).toBe(!joins([...before].at(-1)));
      }),
      { numRuns: 300 },
    );
  });

  it("matches whatever the case of the text and of the keyword, and tells the keyword as it is kept", () => {
    const cased = fc.string({ unit: fc.constantFrom("a", "A", "b", "B", "é", "É"), minLength: 1, maxLength: 5 });
    fc.assert(
      fc.property(cased, around, fc.boolean(), (word, after, wholeWord) => {
        const edge = joins([...after][0]) ? " " : "";
        for (const text of [word, word.toUpperCase(), word.toLowerCase()].map((said) => `${said}${edge}${after}`)) {
          const filters = [filterOf([{ keyword: word, whole_word: wholeWord }])];
          expect(matchFilters(filters, null, NOW, { ids: [], text })).toMatchObject([{ keywords: [word] }]);
        }
        expect(matches(`${word}${after}`, "", wholeWord)).toBe(false);
      }),
      { numRuns: 300 },
    );
  });

  it("tells each running filter of the context that matches by itself, whichever others match beside it", () => {
    const filter = fc.record({
      context: fc.subarray([...FILTER_CONTEXTS]),
      filter_action: fc.constantFrom(...FILTER_ACTIONS),
      expires_at: fc.constantFrom(null, NOW - 1, NOW, NOW + 1),
      keyword: fc.constantFrom("spoiler", "ending", "absent"),
      status: fc.constantFrom("7", "8"),
    });
    const context = fc.constantFrom(null, ...FILTER_CONTEXTS);
    fc.assert(
      fc.property(fc.array(filter, { maxLength: 6 }), context, (drawn, context) => {
        const filters = drawn.map((fields, index) =>
          filterOf([{ keyword: fields.keyword, whole_word: true }], {
            id: String(index),
            context: fields.context,
            filter_action: fields.filter_action,
            expires_at: fields.expires_at,
            statuses: [{ id: `s${index}`, status_id: fields.status }],
          }),
        );
        const subject = { ids: ["7"], text: "A SPOILER for the ending" };
        const alone = (candidate: StoredFilter) =>
          matchFilters([{ ...candidate, expires_at: null, context: [...FILTER_CONTEXTS] }], null, NOW, subject);
        const applies = (candidate: StoredFilter) =>
          (candidate.expires_at === null || candidate.expires_at > NOW) &&
          (context === null || candidate.context.includes(context)) &&
          alone(candidate).length === 1;
        const matched = matchFilters(filters, context, NOW, subject);
        expect(matched.map((match) => match.filter)).toEqual(filters.filter(applies));
        for (const { filter, keywords, statusIds } of matched) {
          expect({ keywords, statusIds }).toEqual({
            keywords: filter.keywords[0]?.keyword === "absent" ? [] : [filter.keywords[0]?.keyword],
            statusIds: filter.statuses[0]?.status_id === "7" ? ["7"] : [],
          });
          expect(keywords.length + statusIds.length).toBeGreaterThan(0);
        }
        const hiding = (list: readonly StoredFilter[]) => list.filter((kept) => kept.filter_action === "hide");
        expect(hiding(matched.map((match) => match.filter))).toEqual(hiding(filters.filter(applies)));
      }),
      { numRuns: 300 },
    );
  });
});

describe("the sanitizer of another server's HTML", () => {
  const ALLOWED_TAGS = "a b blockquote br code del em i li ol p pre rp rt ruby s span strong u ul".split(" ");
  const ALLOWED_ATTRIBUTES = ["href", "class", "translate", "rel", "target", "lang", "value", "start", "reversed"];
  const FORBIDDEN_ELEMENTS = ["script", "iframe", "style", "svg", "object", "img", "math", "textarea"];
  const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  const url = fc.constantFrom(
    "https://example.com/a?b=1&c=2",
    "http://example.com/",
    "https://例え.jp/😀",
    "javascript:alert(1)",
    "JaVaScRiPt:alert(1)",
    " javascript:alert(1)",
    "java\tscript:alert(1)",
    "&#106;avascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "//evil.example/",
    "/relative",
  );
  const text = fc.oneof(
    fc.string({ maxLength: 6 }),
    fc.constantFrom("😀", "𝒳", "👩‍👩‍👧", "🇯🇵", "日本語", "é", "‮"),
    fc.constantFrom("&amp;", "&lt;script&gt;", "&#60;script&#62;", "&#x3c;", "&nbsp;", "&", "<", ">", '"', "'"),
    fc.constantFrom("onclick=alert(1)", "javascript:alert(1)", ' rel="me" '),
  );
  const opening = fc.oneof(
    fc.constantFrom("<p>", "<br>", "<br/>", "<span>", "<b>", "<pre><code>", "<h1 lang=en>", "<blockquote>"),
    fc.constantFrom('<span class="mention h-card evil">', '<p class="quote-inline" translate="no">', "<ol reversed>"),
    url.map((href) => `<a href="${href}">`),
    url.map((href) => `<a href='${href}' onclick="alert(1)" rel="me" target=_self style="x">`),
    url.map((href) => `<a href=${href}>`),
    fc.constantFrom("<script>", "<script src=//evil.example>", "<ScRiPt>", "<scr<script>ipt>", "<style>"),
    fc.constantFrom('<iframe src="https://evil.example">', "<svg onload=alert(1)>", "<object data=x>", "<math>"),
    fc.constantFrom("<img src=x onerror=alert(1)>", '<p onmouseover="x()">', '<div style="background:url(x)">'),
    fc.constantFrom("<textarea>", "<!--", "<![CDATA[", '<a href="https://example.com/"', "<p", "<", "<kopje-heading>"),
  );
  const closing = fc.constantFrom(
    ...["p", "a", "span", "b", "h1", "script", "iframe", "style", "svg", "object", "textarea"].map(
      (tag) => `</${tag}>`,
    ),
    "</code></pre>",
    "-->",
    "]]>",
    "</",
    ">",
  );
  const hostile = fc.array(fc.oneof(text, opening, closing), { maxLength: 14 }).map((parts) => parts.join(""));

  type Element = { name: string; attributes: Record<string, string> };

  // The elements a parser reads in sanitized HTML, each with its attributes decoded.
  function elementsOf(html: string): Element[] {
    const elements: Element[] = [];
    const parser = new Parser(
      { onopentag: (name, attributes) => elements.push({ name, attributes }) },
      { decodeEntities: true },
    );
    parser.write(html);
    parser.end();
    return elements;
  }

  function expectSafe(html: string): void {
    for (const opened of html.split("<").slice(1)) {
      const name = opened.trimStart().toLowerCase();
      expect(
        FORBIDDEN_ELEMENTS.filter((forbidden) => name.startsWith(forbidden)),
        html,
      ).toEqual([]);
    }
    for (const { name, attributes } of elementsOf(html)) {
      expect(ALLOWED_TAGS, html).toContain(name);
      expect(Object.keys(attributes).filter((attribute) => !ALLOWED_ATTRIBUTES.includes(attribute))).toEqual([]);
      if (attributes.href !== undefined) {
        expect(["http:", "https:"], html).toContain(new URL(attributes.href).protocol);
      }
      if (name === "a") {
        expect(attributes.rel?.split(" "), html).toEqual(expect.arrayContaining(["nofollow", "noopener"]));
        expect(attributes.target).toBe("_blank");
      }
    }
  }

  function lowercaseWordEnd(html: string, from: number): number {
    let end = from;
    while (end < html.length && html.charAt(end) >= "a" && html.charAt(end) <= "z") {
      end += 1;
    }
    return end;
  }

  function quotedValueEnd(html: string, from: number): number {
    if (!html.startsWith('="', from)) {
      return from;
    }
    const quote = html.indexOf('"', from + 2);
    if (quote === -1) {
      return from;
    }
    const value = html.slice(from + 2, quote);
    return value.includes("<") || value.includes(">") ? from : quote + 1;
  }

  // The tag written at `start` as `<name>`, `</name>` or `<name key key="value">`, when one is.
  function tagAt(html: string, start: number): { closes: boolean; name: string; end: number } | undefined {
    if (html[start] !== "<") {
      return undefined;
    }
    const closes = html[start + 1] === "/";
    const nameStart = start + (closes ? 2 : 1);
    let at = lowercaseWordEnd(html, nameStart);
    if (at === nameStart) {
      return undefined;
    }
    const name = html.slice(nameStart, at);
    while (html[at] === " ") {
      const attributeEnd = lowercaseWordEnd(html, at + 1);
      if (attributeEnd === at + 1) {
        return undefined;
      }
      at = quotedValueEnd(html, attributeEnd);
    }
    return html[at] === ">" ? { closes, name, end: at + 1 } : undefined;
  }

  // Every tag is closed by its own end tag in turn, and no `<` stands outside a tag.
  function expectWellFormed(html: string): void {
    const open: string[] = [];
    let rest = "";
    let at = 0;
    while (at < html.length) {
      const tag = tagAt(html, at);
      if (tag === undefined) {
        rest += html[at];
        at += 1;
        continue;
      }
      if (tag.closes) {
        expect(open.pop(), html).toBe(tag.name);
      } else if (tag.name !== "br") {
        open.push(tag.name);
      }
      at = tag.end;
    }
    expect(open, html).toEqual([]);
    expect(rest, html).not.toMatch(/[<>]/);
    expect(html).not.toMatch(UNPAIRED_SURROGATE);
  }

  it("keeps only allowlisted elements and http(s) links, whatever it is sent", () => {
    fc.assert(
      fc.property(hostile, (html) => {
        for (const sanitized of [sanitizeRemoteContent(html), sanitizeRemoteBio(html)]) {
          expectSafe(sanitized);
          expectWellFormed(sanitized);
        }
      }),
      { numRuns: 1000 },
    );
  });

  it("reads its own heading placeholder in the input as an element it does not know", () => {
    expect(sanitizeRemoteContent("<h2 lang=en>A <i>title</i></h2>")).toBe(
      '<p><strong lang="en">A <i>title</i></strong></p>',
    );
    expect(sanitizeRemoteContent('<p><kopje-heading lang="en">not <i>one</i></kopje-heading></p>')).toBe(
      "<p>not <i>one</i></p>",
    );
  });

  it("closes an element at the next that implies its end, though a dropped element stood between them", () => {
    const link = (href: string, inner: string) =>
      `<a href="${href}" rel="nofollow noopener" target="_blank">${inner}</a>`;
    const nested = '<a href="https://a.example/"><div><a href="https://b.example/">b</a></div></a>';
    expect(sanitizeRemoteContent(nested)).toBe(`${link("https://a.example/", "")}${link("https://b.example/", "b")}`);
    expect(sanitizeRemoteContent("<p>one<section><p>two</p></section></p>")).toBe("<p>one</p><p>two</p><p></p>");
  });

  it("leaves what it sanitized as it is when it sanitizes it again, at ingestion and at every rendering", () => {
    fc.assert(
      fc.property(hostile, (html) => {
        const content = sanitizeRemoteContent(html);
        expect(sanitizeRemoteContent(content), JSON.stringify(html)).toBe(content);
        expect(sanitizeStoredHtml(content)).toBe(content);
        const bio = sanitizeRemoteBio(html);
        expect(sanitizeRemoteBio(bio), JSON.stringify(html)).toBe(bio);
        expect(bio).toBe(content);
      }),
      { numRuns: 1000 },
    );
  });

  it("cuts to a number of code points without splitting a character or leaving an element open", () => {
    fc.assert(
      fc.property(hostile, fc.nat(80), (html, points) => {
        const cut = sanitizeRemoteCodePoints(html, points);
        expect([...cut].length, JSON.stringify(html)).toBeLessThanOrEqual(points);
        expectSafe(cut);
        expectWellFormed(cut);
        expect(sanitizeRemoteContent(cut), JSON.stringify(html)).toBe(cut);
        const whole = sanitizeRemoteContent(html);
        expect(sanitizeRemoteCodePoints(html, [...whole].length)).toBe(whole);
      }),
      { numRuns: 500 },
    );
  });

  it("holds HTML that grows as it is sanitized to the stored bounds, still whole elements", () => {
    const anchors = "<a>😀</a>".repeat(5000);
    const bio = sanitizeRemoteBio(anchors);
    expect(jsonStringBytes(bio)).toBeLessThanOrEqual(REMOTE_BIO_BYTES);
    expect(bio.length).toBeGreaterThan(REMOTE_BIO_BYTES / 4);
    expectWellFormed(bio);
    expect(sanitizeStoredHtml(bio)).toBe(bio);

    const content = sanitizeRemoteContent(anchors);
    expect(jsonStringBytes(content)).toBeLessThanOrEqual(STATUS_CONTENT_BYTES);
    expect(content.length).toBeGreaterThan(bio.length);
    expectWellFormed(content);
    expect(sanitizeStoredHtml(content)).toBe(content);
  });

  it("writes a local profile field as text, or as one link, that a sanitizer changes no more than once", () => {
    const value = fc.oneof(hostile, url, fc.string({ maxLength: 12 }));
    fc.assert(
      fc.property(value, (field) => {
        const html = profileFieldHtml(field);
        expect(html).not.toMatch(UNPAIRED_SURROGATE);
        const elements = elementsOf(html);
        expect(elements.length).toBeLessThanOrEqual(1);
        for (const { name, attributes } of elements) {
          expect(name).toBe("a");
          expect(attributes).toEqual({ href: field, rel: "me nofollow noopener", target: "_blank" });
          expect(["http:", "https:"]).toContain(new URL(field).protocol);
        }
        expect(remoteHtmlText(html)).toBe(field);
        const sanitized = sanitizeRemoteContent(html);
        expectSafe(sanitized);
        expect(sanitizeRemoteContent(sanitized)).toBe(sanitized);
      }),
      { numRuns: 500 },
    );
  });
});

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type ListRow, listShows } from "../src/core/lists";
import { canView, isDistributable, profileVisibilities, type Visibility } from "../src/core/visibility";
import type {
  Account,
  Conversation,
  GroupedNotifications,
  Notification,
  Relationship,
  Status,
} from "../src/mastodon/types";
import { actorUri, addActor, deliverSigned, installRemote, PUBLIC, REMOTE, type Remote } from "./federation-support";
import {
  AS,
  bearer,
  bootInstance,
  type Doc,
  get,
  type Member,
  member,
  publish,
  send,
  store,
  teardown,
  upload,
} from "./harness";
import { call } from "./support";

// The differential visibility suite: one matrix of statuses (a local and a remote author, every visibility, replies,
// boosts and quotes) read by every kind of viewer through every read surface, each answer compared with what the
// domain says that viewer may read (core/visibility.ts canView, and that an account reads nothing of an author that
// blocks it). The model below is what the seeding did; nothing in it is read back from the queries under test.

const TAG = "vismatrix";
const TOKEN = "zebrafinch";
const AP_JSON = { accept: "application/activity+json" };
const NOTE_CONTEXT = [AS, { Hashtag: "as:Hashtag" }];

type Viewer = Member | null;

type Entry = {
  name: string;
  id: string;
  uri: string;
  // Text no other status holds; null for a boost, which has none of its own.
  marker: string | null;
  authorId: string;
  local: boolean;
  visibility: Visibility;
  mentionedIds: string[];
  replyTo: Entry | null;
  boostOf: Entry | null;
  quoteOf: Entry | null;
  mediaId: string | null;
  pinned: boolean;
};

const ROLES = [
  "alice",
  "ben",
  "follower",
  "pendingFollower",
  "formerFollower",
  "mentionedViewer",
  "stranger",
  "blockedByAuthor",
  "blockerOfAuthor",
  "muterOfAuthor",
] as const;
type Role = (typeof ROLES)[number];

let remote: Remote;
let cast: Record<Role, Member>;
let rita: { id: string; uri: string };
const entries: Entry[] = [];
const byId = new Map<string, Entry>();
const listIds = new Map<string, string>();
const marks = new Map<string, Entry[]>();

// The relations as the seeding left them: "<from> <to>".
const pair = (fromId: string, toId: string) => `${fromId} ${toId}`;
const following = new Set<string>();
const requested = new Set<string>();
const blocking = new Set<string>();
const domainBlocking = new Set<string>();
const muting = new Set<string>();

const viewers = (): { label: string; who: Viewer }[] => [
  ...ROLES.map((role) => ({ label: role, who: cast[role] })),
  { label: "anonymous", who: null },
];
const signedIn = () => ROLES.map((role) => ({ label: role, who: cast[role] }));
const authors = () => [cast.alice, cast.ben, rita];

const follows = (viewer: Viewer, authorId: string) => viewer !== null && following.has(pair(viewer.id, authorId));
const blockedBy = (authorId: string, viewer: Viewer) => viewer !== null && blocking.has(pair(authorId, viewer.id));
// An author the viewer set aside: by a block, by a block of its domain, or with `mutes` by a mute.
const setAside = (viewer: Viewer, authorId: string, mutes: boolean) =>
  viewer !== null &&
  [blocking, domainBlocking, ...(mutes ? [muting] : [])].some((set) => set.has(pair(viewer.id, authorId)));

// The oracle. A boost is read with its original.
function mayRead(viewer: Viewer, entry: Entry): boolean {
  const row = {
    visibility: entry.visibility,
    account_id: entry.authorId,
    mentions_json: JSON.stringify(entry.mentionedIds.map((id) => ({ id }))),
  };
  const addressed = canView(row, viewer?.id ?? null, () => follows(viewer, entry.authorId));
  const readable = addressed && !blockedBy(entry.authorId, viewer);
  return readable && (entry.boostOf === null || mayRead(viewer, entry.boostOf));
}

// What the timelines leave out for a viewer: the accounts it blocks or mutes, and the boosts of their statuses.
const hides = (viewer: Viewer, entry: Entry) =>
  setAside(viewer, entry.authorId, true) || (entry.boostOf !== null && setAside(viewer, entry.boostOf.authorId, true));

const auth = (viewer: Viewer) => (viewer === null ? {} : { headers: bearer(viewer) });
const names = (list: readonly Entry[]) => list.map((entry) => entry.name).toSorted();
const older = (a: Entry, b: Entry) => a.id.localeCompare(b.id);

function entryOf(id: string, where: string): Entry {
  const entry = byId.get(id);
  if (entry === undefined) {
    throw new Error(`${where} shows the status ${id}, which the matrix does not hold`);
  }
  return entry;
}

// Every status an answer shows: itself, the original a boost wraps, and the status a quote embeds.
function shownBy(status: Status): Status[] {
  const quoted = status.quote !== null && "quoted_status" in status.quote ? status.quote.quoted_status : null;
  return [status, ...[status.reblog, quoted].flatMap((inner) => (inner === null ? [] : shownBy(inner)))];
}

function quoteOf(status: Status): { state: string; quotedId: string | null } | null {
  const { quote } = status;
  if (quote === null) {
    return null;
  }
  return {
    state: quote.state,
    quotedId: "quoted_status" in quote ? (quote.quoted_status?.id ?? null) : quote.quoted_status_id,
  };
}

// Holds what an answer shows to the oracle: the viewer may read each status in it, a boost wraps its original, and a
// quote embeds the quoted status exactly when the viewer may read that too.
function expectAgreement(viewer: Viewer, statuses: readonly Status[], where: string): void {
  for (const shown of statuses.flatMap(shownBy)) {
    const entry = entryOf(shown.id, where);
    expect(mayRead(viewer, entry), `${where} shows ${entry.name}`).toBe(true);
    expect(shown.visibility, entry.name).toBe(entry.visibility);
    expect(shown.reblog?.id ?? null, entry.name).toBe(entry.boostOf?.id ?? null);
    expect(shown.media_attachments.map((media) => media.id)).toEqual(entry.mediaId === null ? [] : [entry.mediaId]);
    const quoted = entry.quoteOf;
    const expected =
      quoted === null
        ? null
        : mayRead(viewer, quoted)
          ? { state: "accepted", quotedId: quoted.id }
          : { state: "unauthorized", quotedId: null };
    expect(quoteOf(shown), `${where}: the quote of ${entry.name}`).toEqual(expected);
  }
}

// The matrix's statuses a list answers with, each held to the oracle.
async function listed(path: string, viewer: Viewer): Promise<string[]> {
  const statuses = await get<Status[]>(path, viewer ?? undefined);
  expectAgreement(viewer, statuses, path);
  return names(statuses.map((status) => entryOf(status.id, path)));
}

// What a surface that places `placed` shows a viewer: what of it the viewer may read and, on a timeline that hides,
// has not set aside.
const expected = (viewer: Viewer, placed: (entry: Entry) => boolean, hiding: boolean) =>
  names(entries.filter((entry) => placed(entry) && mayRead(viewer, entry) && !(hiding && hides(viewer, entry))));

type Fields = Partial<Pick<Entry, "replyTo" | "boostOf" | "quoteOf" | "mentionedIds" | "mediaId">>;

// The marker of the status the matrix takes next.
const nextMarker = () => `vm${String(entries.length).padStart(2, "0")}x`;

function keep(name: string, status: Pick<Status, "id" | "uri" | "visibility">, author: Member | null, more: Fields) {
  const entry: Entry = {
    name,
    id: status.id,
    uri: status.uri,
    marker: more.boostOf === undefined ? nextMarker() : null,
    authorId: author?.id ?? rita.id,
    local: author !== null,
    visibility: status.visibility,
    mentionedIds: [],
    replyTo: null,
    boostOf: null,
    quoteOf: null,
    mediaId: null,
    pinned: false,
    ...more,
  };
  entries.push(entry);
  byId.set(entry.id, entry);
  return entry;
}

type Posting = Omit<Fields, "boostOf" | "mentionedIds"> & { mentions?: Member[]; media?: boolean };

async function post(author: Member, name: string, visibility: Visibility, more: Posting = {}): Promise<Entry> {
  const { mentions = [], replyTo = null, quoteOf = null } = more;
  const handles = mentions.map((mentioned) => `@${mentioned.username} `).join("");
  const mediaId = more.media === true ? (await upload(author)).id : null;
  const status = await publish(author, `${handles}${nextMarker()} ${TOKEN} #${TAG}`, visibility, {
    ...(replyTo === null ? {} : { in_reply_to_id: replyTo.id }),
    ...(quoteOf === null ? {} : { quoted_status_id: quoteOf.id }),
    ...(mediaId === null ? {} : { media_ids: [mediaId] }),
  });
  expect(status.mentions.map((mention) => mention.id).toSorted()).toEqual(mentions.map(({ id }) => id).toSorted());
  return keep(name, status, author, {
    replyTo,
    quoteOf,
    mentionedIds: mentions.map((mentioned) => mentioned.id),
    mediaId,
  });
}

async function boost(author: Member, name: string, original: Entry): Promise<Entry> {
  const status = await send<Status>(`/api/v1/statuses/${original.id}/reblog`, author);
  expect(status.reblog?.id).toBe(original.id);
  return keep(name, status, author, { boostOf: original });
}

async function inbox(activity: Doc): Promise<void> {
  const response = await deliverSigned(remote, "rita", { "@context": NOTE_CONTEXT, ...activity });
  expect(response.status, String(activity.id)).toBe(202);
}

type RemotePosting = { mentions?: Member[]; replyTo?: Entry; media?: boolean; reader: Member };

// A note of rita's as her server delivers it, kept as `reader`, who may read it, finds it.
async function ritaPosts(name: string, visibility: Visibility, more: RemotePosting): Promise<Entry> {
  const mentions = more.mentions ?? [];
  const followers = `${actorUri("rita")}/followers`;
  const audience = {
    public: { to: [PUBLIC], cc: [followers] },
    unlisted: { to: [followers], cc: [PUBLIC] },
    private: { to: [followers], cc: [] },
    direct: { to: mentions.map((mentioned) => mentioned.uri), cc: [] },
  }[visibility];
  const uri = `${actorUri("rita")}/statuses/${name}`;
  const note = {
    id: uri,
    type: "Note",
    attributedTo: actorUri("rita"),
    content: `<p>${nextMarker()} ${TOKEN} #${TAG}</p>`,
    published: new Date().toISOString(),
    url: `${REMOTE}/@rita/${name}`,
    ...audience,
    ...(more.replyTo === undefined ? {} : { inReplyTo: more.replyTo.uri }),
    tag: [
      { type: "Hashtag", href: `${REMOTE}/tags/${TAG}`, name: `#${TAG}` },
      ...mentions.map((mentioned) => ({
        type: "Mention",
        href: mentioned.uri,
        name: `@${mentioned.username}@kopje.test`,
      })),
    ],
    attachment:
      more.media === true ? [{ type: "Document", mediaType: "image/png", url: `${REMOTE}/media/${name}.png` }] : [],
  };
  await inbox({ id: `${uri}/activity`, type: "Create", object: note });
  const stored = await store().status(uri, more.reader.id, "uri");
  if (stored === null) {
    throw new Error(`${name} was not kept`);
  }
  expect(stored.visibility, name).toBe(visibility);
  return keep(name, stored, null, {
    replyTo: more.replyTo ?? null,
    mentionedIds: mentions.map((mentioned) => mentioned.id),
    mediaId: stored.media[0]?.id ?? null,
  });
}

const relate = (who: Member, target: { id: string }, step: string) =>
  send<Relationship>(`/api/v1/accounts/${target.id}/${step}`, who);

async function followBen(who: Member): Promise<void> {
  expect((await relate(who, cast.ben, "follow")).following).toBe(true);
  following.add(pair(who.id, cast.ben.id));
}

// A follow of both authors: of alice, who is locked, and of rita, whose server answers when `accepted`.
async function followAuthors(who: Member, accepted: boolean): Promise<void> {
  expect((await relate(who, cast.alice, "follow")).requested).toBe(true);
  expect((await relate(who, rita, "follow")).requested).toBe(true);
  const sent = remote.queued.splice(0).find((message) => message.activity.type === "Follow");
  if (accepted) {
    await send<Relationship>(`/api/v1/follow_requests/${who.id}/authorize`, cast.alice);
    await inbox({ id: `${REMOTE}/activities/accept-${who.username}`, type: "Accept", object: sent?.activity });
  }
  for (const author of [cast.alice, rita]) {
    (accepted ? following : requested).add(pair(who.id, author.id));
  }
}

function sever(a: { id: string }, b: { id: string }): void {
  for (const set of [following, requested]) {
    set.delete(pair(a.id, b.id));
    set.delete(pair(b.id, a.id));
  }
}

// Each of the accounts the viewer follows, on a list of its own.
async function makeList(who: Member): Promise<void> {
  const list = await send<{ id: string }>("/api/v1/lists", who, { title: "Matrix" });
  const account_ids = authors().flatMap((author) => (follows(who, author.id) ? [author.id] : []));
  await send(`/api/v1/lists/${list.id}/accounts`, who, { account_ids });
  listIds.set(who.id, list.id);
}

// The viewer favourites and bookmarks every status it may read, and is refused the others as missing.
async function markAll(who: Member): Promise<void> {
  const marked: Entry[] = [];
  for (const entry of entries.filter((candidate) => candidate.boostOf === null)) {
    const favourite = await call(`/api/v1/statuses/${entry.id}/favourite`, { json: {}, headers: bearer(who) });
    expect(favourite.status, `${who.username} favourites ${entry.name}`).toBe(mayRead(who, entry) ? 200 : 404);
    if (favourite.status === 200) {
      await send<Status>(`/api/v1/statuses/${entry.id}/bookmark`, who);
      marked.push(entry);
    }
  }
  marks.set(who.id, marked);
  for (const list of ["favourites", "bookmarks"]) {
    expect(await listed(`/api/v1/${list}?limit=40`, who), `${who.username}'s ${list}`).toEqual(names(marked));
  }
}

async function seedAccounts(): Promise<void> {
  const made = await Promise.all(ROLES.map((role) => member(role, role === "alice" ? { profile: { locked: 1 } } : {})));
  cast = Object.fromEntries(ROLES.map((role, index) => [role, made[index]])) as Record<Role, Member>;
  addActor(remote, "rita", { indexable: true, manuallyApprovesFollowers: true });
  const found = await get<{ accounts: Account[] }>("/api/v2/search?resolve=true&q=@rita@remote.example", cast.alice);
  rita = { id: found.accounts[0]?.id ?? "", uri: actorUri("rita") };

  for (const role of ROLES.filter((role) => role !== "ben")) {
    await followBen(cast[role]);
  }
  for (const role of ["follower", "formerFollower", "blockedByAuthor", "muterOfAuthor"] as const) {
    await followAuthors(cast[role], true);
  }
  await followAuthors(cast.pendingFollower, false);
  for (const role of ROLES) {
    await makeList(cast[role]);
  }
}

async function seedStatuses(): Promise<void> {
  const { alice, ben, follower, mentionedViewer, blockedByAuthor, blockerOfAuthor, muterOfAuthor } = cast;
  const named = [mentionedViewer, blockedByAuthor, blockerOfAuthor, muterOfAuthor];
  const root = await post(alice, "alice-public", "public", { media: true });
  const unlisted = await post(alice, "alice-unlisted", "unlisted", { media: true });
  const guarded = await post(alice, "alice-private", "private", { media: true });
  await post(alice, "alice-direct", "direct", { mentions: named, media: true });
  await post(alice, "alice-reply-public", "public", { replyTo: root });
  await post(alice, "alice-reply-private", "private", { replyTo: root });
  await post(alice, "alice-reply-direct", "direct", { replyTo: root, mentions: named });
  await post(ben, "ben-reply", "public", { replyTo: root });
  // Asked for as public, a quote of a followers-only status is followers-only (core/visibility.ts quoteVisibility).
  await post(alice, "alice-quote-of-private", "public", { quoteOf: guarded });
  await post(ben, "ben-quote", "public", { quoteOf: root });
  for (const pinned of [root, unlisted]) {
    await send<Status>(`/api/v1/statuses/${pinned.id}/pin`, alice);
    pinned.pinned = true;
  }

  await boost(ben, "ben-boost-public", root);
  await boost(ben, "ben-boost-unlisted", unlisted);
  await boost(alice, "alice-boost-private", guarded);
  const refusedOf = async (who: Member) =>
    (await call(`/api/v1/statuses/${guarded.id}/reblog`, { json: {}, headers: bearer(who) })).status;
  expect([await refusedOf(ben), await refusedOf(follower)]).toEqual([404, 403]);

  const far = await ritaPosts("rita-public", "public", { media: true, reader: follower });
  await ritaPosts("rita-unlisted", "unlisted", { reader: follower });
  await ritaPosts("rita-private", "private", { media: true, reader: follower });
  await ritaPosts("rita-direct", "direct", { mentions: [mentionedViewer, blockedByAuthor], reader: mentionedViewer });
  await ritaPosts("rita-reply-private", "private", { replyTo: far, reader: follower });
  await boost(ben, "ben-boost-rita-public", far);
}

// What ends the right to read: an unfollow, a block by the author, and the viewer's own block, domain block and mute.
async function seedRevocations(): Promise<void> {
  const { alice, formerFollower, blockedByAuthor, blockerOfAuthor, muterOfAuthor } = cast;
  for (const author of [alice, rita]) {
    await relate(formerFollower, author, "unfollow");
    sever(formerFollower, author);
    await relate(muterOfAuthor, author, "mute");
    muting.add(pair(muterOfAuthor.id, author.id));
    blocking.add(pair(author.id, blockedByAuthor.id));
    sever(author, blockedByAuthor);
  }
  await relate(alice, blockedByAuthor, "block");
  await inbox({ id: `${REMOTE}/activities/block-1`, type: "Block", object: blockedByAuthor.uri });
  await relate(blockerOfAuthor, alice, "block");
  blocking.add(pair(blockerOfAuthor.id, alice.id));
  await send("/api/v1/domain_blocks", blockerOfAuthor, { domain: "remote.example" });
  domainBlocking.add(pair(blockerOfAuthor.id, rita.id));
  remote.queued.splice(0);
}

beforeAll(async () => {
  await bootInstance();
  remote = await installRemote();
  await seedAccounts();
  await seedStatuses();
  for (const role of ["follower", "formerFollower", "blockedByAuthor", "muterOfAuthor", "mentionedViewer"] as const) {
    await markAll(cast[role]);
  }
  await seedRevocations();
}, 120_000);

afterAll(teardown);

describe("the matrix as it was seeded", () => {
  it("holds the relations the model says, and each list the accounts its owner still follows", async () => {
    for (const { label, who } of signedIn()) {
      const others = authors().filter((author) => author.id !== who.id);
      const query = others.map((author) => `id[]=${author.id}`).join("&");
      const links = await get<Relationship[]>(`/api/v1/accounts/relationships?${query}`, who);
      const told = links.map((link) => ({
        id: link.id,
        following: link.following,
        requested: link.requested,
        blocking: link.blocking,
        blocked_by: link.blocked_by,
        domain_blocking: link.domain_blocking,
        muting: link.muting,
      }));
      const modelled = others.map((author) => ({
        id: author.id,
        following: following.has(pair(who.id, author.id)),
        requested: requested.has(pair(who.id, author.id)),
        blocking: blocking.has(pair(who.id, author.id)),
        blocked_by: blocking.has(pair(author.id, who.id)),
        domain_blocking: domainBlocking.has(pair(who.id, author.id)),
        muting: muting.has(pair(who.id, author.id)),
      }));
      expect(told, label).toEqual(modelled);

      const members = await get<Account[]>(`/api/v1/lists/${listIds.get(who.id)}/accounts`, who);
      const followed = authors().filter((author) => follows(who, author.id));
      expect(members.map((account) => account.id).toSorted(), label).toEqual(followed.map(({ id }) => id).toSorted());
    }
  });

  it("lets each kind of viewer read of the authors what its role says", () => {
    const readOf = (authorId: string, role: Role | null) =>
      names(
        entries.filter((entry) => entry.authorId === authorId && mayRead(role === null ? null : cast[role], entry)),
      );
    const open = ["alice-public", "alice-reply-public", "alice-unlisted"];
    const guarded = ["alice-boost-private", "alice-private", "alice-quote-of-private", "alice-reply-private"];
    const direct = ["alice-direct", "alice-reply-direct"];
    const roles: [Role | null, string[]][] = [
      ["alice", [...open, ...guarded, ...direct]],
      ["follower", [...open, ...guarded]],
      ["muterOfAuthor", [...open, ...guarded, ...direct]],
      ["mentionedViewer", [...open, ...direct]],
      ["blockerOfAuthor", [...open, ...direct]],
      ["pendingFollower", open],
      ["formerFollower", open],
      ["stranger", open],
      ["ben", open],
      [null, open],
      ["blockedByAuthor", []],
    ];
    for (const [role, readable] of roles) {
      expect(readOf(cast.alice.id, role), String(role)).toEqual(readable.toSorted());
    }
    expect(readOf(rita.id, "blockedByAuthor")).toEqual([]);
    expect(readOf(rita.id, "follower")).toEqual(["rita-private", "rita-public", "rita-reply-private", "rita-unlisted"]);
    expect(readOf(rita.id, "mentionedViewer")).toEqual(["rita-direct", "rita-public", "rita-unlisted"]);
    expect(readOf(rita.id, null)).toEqual(["rita-public", "rita-unlisted"]);
  });
});

describe("a status by its id", () => {
  it("is served, with what it embeds, to exactly those who may read it", async () => {
    for (const { label, who } of viewers()) {
      for (const entry of entries) {
        const path = `/api/v1/statuses/${entry.id}`;
        const response = await call(path, auth(who));
        expect(response.status, `${entry.name} to ${label}`).toBe(mayRead(who, entry) ? 200 : 404);
        if (response.status === 200) {
          expectAgreement(who, [await response.json<Status>()], `${path} to ${label}`);
        }
      }
    }
  }, 60_000);

  it("shows its thread without the statuses the viewer may not read or set aside", async () => {
    const chainOf = (entry: Entry): Entry[] =>
      entry.replyTo === null ? [] : [...chainOf(entry.replyTo), entry.replyTo];
    for (const { label, who } of viewers()) {
      const shown = (list: Entry[]) =>
        list.filter((entry) => mayRead(who, entry) && !setAside(who, entry.authorId, true)).toSorted(older);
      for (const entry of entries.filter((candidate) => candidate.boostOf === null)) {
        const path = `/api/v1/statuses/${entry.id}/context`;
        const response = await call(path, auth(who));
        expect(response.status, `${entry.name} to ${label}`).toBe(mayRead(who, entry) ? 200 : 404);
        if (response.status !== 200) {
          continue;
        }
        const context = await response.json<{ ancestors: Status[]; descendants: Status[] }>();
        expectAgreement(who, [...context.ancestors, ...context.descendants], `${path} to ${label}`);
        const below = entries.filter((candidate) => chainOf(candidate).includes(entry));
        expect(
          { above: context.ancestors.map(({ id }) => id), below: context.descendants.map(({ id }) => id) },
          `${entry.name} to ${label}`,
        ).toEqual({ above: shown(chainOf(entry)).map(({ id }) => id), below: shown(below).map(({ id }) => id) });
      }
    }
  }, 60_000);

  it("lists its quotes, and serves its attachment, to those who may read each", async () => {
    for (const { label, who } of viewers()) {
      for (const target of entries.filter((entry) => entries.some((quoting) => quoting.quoteOf === entry))) {
        const path = `/api/v1/statuses/${target.id}/quotes?limit=40`;
        const response = await call(path, auth(who));
        expect(response.status, `${target.name} to ${label}`).toBe(mayRead(who, target) ? 200 : 404);
        if (response.status === 200) {
          const told = who === null ? isDistributable : (visibility: Visibility) => visibility !== "direct";
          expect(await listed(path, who), `${target.name} to ${label}`).toEqual(
            expected(who, (entry) => entry.quoteOf === target && told(entry.visibility), true),
          );
        }
      }
      for (const entry of entries.filter((candidate) => candidate.mediaId !== null)) {
        const response = await call(`/api/v1/media/${entry.mediaId}`, auth(who));
        const readable = mayRead(who, entry) ? 200 : 404;
        expect(response.status, `the attachment of ${entry.name} to ${label}`).toBe(who === null ? 401 : readable);
      }
    }
  }, 60_000);
});

describe("the timelines", () => {
  it("show on home and on a list what the accounts followed let the viewer read", async () => {
    for (const { label, who } of signedIn()) {
      const home = (entry: Entry) =>
        entry.authorId === who.id || (follows(who, entry.authorId) && entry.visibility !== "direct");
      expect(await listed("/api/v1/timelines/home?limit=40", who), label).toEqual(expected(who, home, true));

      const members = authors().flatMap((author) => (follows(who, author.id) ? [author.id] : []));
      const list: ListRow = {
        id: listIds.get(who.id) ?? "",
        account_id: who.id,
        title: "Matrix",
        replies_policy: "list",
        exclusive: 0,
        member_ids_json: JSON.stringify(members),
        created_at: 0,
      };
      const onList = (entry: Entry) =>
        members.includes(entry.authorId) &&
        entry.visibility !== "direct" &&
        listShows(list, { account_id: entry.authorId, in_reply_to_account_id: entry.replyTo?.authorId ?? null }, (id) =>
          follows(who, id),
        );
      expect(await listed(`/api/v1/timelines/list/${list.id}?limit=40`, who), label).toEqual(
        expected(who, onList, true),
      );
    }
  });

  it("show the public statuses alone on the public and the hashtag timelines", async () => {
    const open = (entry: Entry) => entry.visibility === "public" && entry.boostOf === null;
    for (const { label, who } of viewers()) {
      expect(await listed("/api/v1/timelines/public?limit=40", who), label).toEqual(expected(who, open, true));
      expect(await listed("/api/v1/timelines/public?limit=40&local=true", who), label).toEqual(
        expected(who, (entry) => open(entry) && entry.local, true),
      );
      expect(await listed("/api/v1/timelines/public?limit=40&remote=true", who), label).toEqual(
        expected(who, (entry) => open(entry) && !entry.local, true),
      );
      expect(await listed(`/api/v1/timelines/tag/${TAG}?limit=40`, who), label).toEqual(expected(who, open, true));
    }
  });

  it("show on a profile what the viewer may read of the account, in each of its views", async () => {
    for (const { label, who } of viewers()) {
      for (const author of authors()) {
        const visibilities = profileVisibilities(author.id, who?.id ?? null, follows(who, author.id));
        const own = (entry: Entry) =>
          entry.authorId === author.id && visibilities.includes(entry.visibility) && !blockedBy(author.id, who);
        const views: [string, (entry: Entry) => boolean][] = [
          ["", own],
          ["&only_media=true", (entry) => own(entry) && entry.mediaId !== null],
          ["&pinned=true", (entry) => own(entry) && entry.pinned],
          [`&tagged=${TAG}`, (entry) => own(entry) && entry.boostOf === null],
        ];
        for (const [query, placed] of views) {
          const path = `/api/v1/accounts/${author.id}/statuses?limit=40${query}`;
          expect(await listed(path, who), `${path} to ${label}`).toEqual(expected(who, placed, false));
        }
      }
    }
  }, 60_000);

  it("keep a favourite and a bookmark no longer than the right to read what they mark", async () => {
    for (const { label, who } of signedIn()) {
      const marked = marks.get(who.id) ?? [];
      for (const list of ["favourites", "bookmarks"]) {
        expect(await listed(`/api/v1/${list}?limit=40`, who), `${label}'s ${list}`).toEqual(
          expected(who, (entry) => marked.includes(entry), false),
        );
      }
    }
    const lost = (role: Role) => names((marks.get(cast[role].id) ?? []).filter((entry) => !mayRead(cast[role], entry)));
    expect(lost("formerFollower")).toEqual([
      "alice-private",
      "alice-quote-of-private",
      "alice-reply-private",
      "rita-private",
      "rita-reply-private",
    ]);
    expect(lost("blockedByAuthor")).toEqual(
      names(entries.filter((entry) => entry.boostOf === null && entry.authorId !== cast.ben.id)),
    );
    expect(lost("follower")).toEqual([]);
  });
});

describe("search, notifications and conversations", () => {
  it("find by its text a local account's public statuses and the viewer's own, and any status by its URL", async () => {
    for (const { label, who } of viewers()) {
      const byText = (entry: Entry) =>
        entry.local &&
        entry.boostOf === null &&
        (entry.authorId === who?.id || entry.visibility === "public") &&
        !setAside(who, entry.authorId, false);
      const found = await get<{ statuses: Status[] }>(
        `/api/v2/search?type=statuses&limit=40&q=${TOKEN}`,
        who ?? undefined,
      );
      expectAgreement(who, found.statuses, `the search of ${label}`);
      expect(names(found.statuses.map((status) => entryOf(status.id, "search"))), label).toEqual(
        expected(who, byText, false),
      );
      for (const entry of entries) {
        const path = `/api/v2/search?type=statuses&q=${encodeURIComponent(entry.uri)}`;
        const { statuses } = await get<{ statuses: Status[] }>(path, who ?? undefined);
        expectAgreement(who, statuses, `${path} to ${label}`);
        const findable = mayRead(who, entry) && !setAside(who, entry.authorId, false);
        expect(
          statuses.map((status) => status.id),
          `${entry.name} to ${label}`,
        ).toEqual(findable ? [entry.id] : []);
      }
    }
  }, 60_000);

  it("tell of a status only while its reader may read it", async () => {
    for (const { label, who } of signedIn()) {
      // A block, of an account or of its domain, takes the blocked account out of the blocker's notifications.
      const mentions = expected(
        who,
        (entry) => entry.mentionedIds.includes(who.id) && !setAside(who, entry.authorId, false),
        false,
      );
      const told = await get<Notification[]>("/api/v1/notifications?limit=80", who);
      expectAgreement(
        who,
        told.flatMap((entry) => entry.status ?? []),
        `the notifications of ${label}`,
      );
      const mentioned = told.filter((entry) => entry.type === "mention").map((entry) => entry.status?.id ?? "");
      expect(names(mentioned.map((id) => entryOf(id, "notifications"))), label).toEqual(mentions);

      const grouped = await get<GroupedNotifications>("/api/v2/notifications?limit=80", who);
      expectAgreement(who, grouped.statuses, `the grouped notifications of ${label}`);
      const groups = grouped.notification_groups.filter((group) => group.type === "mention");
      expect(names(groups.map((group) => entryOf(group.status_id ?? "", "notification groups"))), label).toEqual(
        mentions,
      );
      for (const group of grouped.notification_groups) {
        expect(group.status_id === undefined || grouped.statuses.some((status) => status.id === group.status_id)).toBe(
          true,
        );
      }
    }
  });

  it("show the latest status of a conversation only to a participant who may still read it", async () => {
    const direct = entries.filter((entry) => entry.visibility === "direct");
    const participantsOf = (entry: Entry) => [entry.authorId, ...entry.mentionedIds].toSorted().join(",");
    for (const { label, who } of signedIn()) {
      const mine = direct.filter((entry) => participantsOf(entry).split(",").includes(who.id));
      const latest = [...new Set(mine.map(participantsOf))].map(
        (group) =>
          mine
            .filter((entry) => participantsOf(entry) === group)
            .toSorted(older)
            .at(-1) as Entry,
      );
      const conversations = await get<Conversation[]>("/api/v1/conversations?limit=40", who);
      const shown = conversations.flatMap((conversation) => conversation.last_status ?? []);
      expectAgreement(who, shown, `the conversations of ${label}`);
      expect(conversations, label).toHaveLength(latest.length);
      expect(names(shown.map((status) => entryOf(status.id, "conversations"))), label).toEqual(
        names(latest.filter((entry) => mayRead(who, entry))),
      );
    }
  });
});

describe("the pages and documents anyone may fetch", () => {
  const hiddenMarkers = () => entries.filter((entry) => entry.marker !== null && !mayRead(null, entry));
  const handleOf = (entry: Entry) => (entry.authorId === cast.ben.id ? cast.ben : cast.alice).username;

  function expectNothingHidden(text: string, where: string): void {
    for (const entry of hiddenMarkers()) {
      expect(text.includes(entry.marker ?? ""), `${where} shows ${entry.name}`).toBe(false);
    }
  }

  it("show on the web pages what an anonymous viewer may read, whoever is signed in", async () => {
    for (const session of [{}, { jar: cast.follower.jar }, { jar: cast.alice.jar }]) {
      for (const author of [cast.alice, cast.ben]) {
        const tabs = ["", "/with_replies", "/media", `/tagged/${TAG}`];
        for (const path of [...tabs.map((tab) => `/@${author.username}${tab}`), `/tags/${TAG}`]) {
          const page = await call(path, session);
          expect(page.status, path).toBe(200);
          expectNothingHidden(await page.text(), path);
        }
        const all = await (await call(`/@${author.username}/with_replies`, session)).text();
        for (const entry of entries.filter((candidate) => candidate.authorId === author.id)) {
          const original = entry.boostOf ?? entry;
          expect(all.includes(original.marker ?? "no marker"), `${entry.name} on /@${author.username}`).toBe(
            mayRead(null, entry),
          );
        }
      }
      for (const entry of entries) {
        const served = entry.local && entry.boostOf === null && mayRead(null, entry);
        for (const path of [`/@${handleOf(entry)}/${entry.id}`, `/@${handleOf(entry)}/${entry.id}/embed`]) {
          const page = await call(path, session);
          expect(page.status, `${path} (${entry.name})`).toBe(served ? 200 : 404);
          const text = await page.text();
          expectNothingHidden(text, path);
          expect(text.includes(entry.marker ?? "no marker"), `${path} (${entry.name})`).toBe(served);
        }
      }
    }
  }, 60_000);

  it("serve as unsigned ActivityPub a public or unlisted note alone, and list no other in the outbox", async () => {
    for (const entry of entries) {
      const served = entry.local && entry.boostOf === null && mayRead(null, entry);
      const path = `/ap/users/${handleOf(entry)}/statuses/${entry.id}`;
      const response = await call(path, { headers: AP_JSON });
      expect(response.status, `${path} (${entry.name})`).toBe(served ? 200 : 404);
      const text = await response.text();
      expectNothingHidden(text, path);
      if (served) {
        expect(JSON.parse(text) as Doc, entry.name).toMatchObject({ id: entry.uri, type: "Note" });
      }
    }
    for (const author of [cast.alice, cast.ben]) {
      const path = `/ap/users/${author.username}/outbox?page=true`;
      const response = await call(path, { headers: AP_JSON });
      const text = await response.text();
      expectNothingHidden(text, path);
      const { orderedItems } = JSON.parse(text) as {
        orderedItems: { id: string; type: string; object: Doc | string }[];
      };
      const listedUris = orderedItems.map((item) =>
        typeof item.object === "string" ? item.id : String(item.object.id),
      );
      const open = entries.filter(
        (entry) => entry.authorId === author.id && isDistributable(entry.visibility) && mayRead(null, entry),
      );
      expect(listedUris.toSorted(), path).toEqual(open.map((entry) => entry.uri).toSorted());
      for (const item of orderedItems) {
        expect(item.type, path).toBe(typeof item.object === "string" ? "Announce" : "Create");
      }
    }
  });
});

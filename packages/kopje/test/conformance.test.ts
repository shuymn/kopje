import { type DocumentLoader, preloadedContexts } from "@fedify/fedify/runtime";
import { Note, Question } from "@fedify/vocab";
import { runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { MediaRow, StatusRecord } from "../src/core/model";
import { pollOf } from "../src/core/poll";
import { clampedQuotePolicy } from "../src/core/quotes";
import { currentMentions, type StoredEmoji } from "../src/core/stored";
import { API_VISIBILITIES } from "../src/core/visibility";
import type { DeliveryMessage } from "../src/federation/delivery";
import { noteDocument } from "../src/federation/documents";
import { remoteNoteOf } from "../src/federation/notes";
import type { Account, Notification, Relationship, Status, StatusEdit } from "../src/mastodon/types";
import { mediaUrl } from "../src/platform/media-files";
import { sanitizeRemoteContent } from "../src/security/html";
import {
  actorUri,
  addActor,
  deliverSigned,
  drain,
  installRemote,
  PUBLIC,
  REMOTE,
  type Remote,
} from "./federation-support";
import {
  AS,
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
import { call, ORIGIN } from "./support";

// The conformance suite. First the payloads other implementations really send, with the terms and contexts they
// spell them in, read through the inbox and told back through the Mastodon API (whose answers test/contracts.ts
// holds to their wire contract). Then the URLs other servers and clients keep for good: discovery, the ActivityPub
// documents and inboxes, each with its media type, its CORS answer and its errors.

const SECURITY = "https://w3id.org/security/v1";
const TOOT = "http://joinmastodon.org/ns#";
const FEP_044F = "https://w3id.org/fep/044f#";
const AP_JSON = { accept: "application/activity+json" };
const AP_TYPE = "application/activity+json";
const BROWSER = { origin: "https://elk.zone" };

// Misskey's context (misskey-dev/misskey ApRendererService), by which it spells its own terms.
const MISSKEY_CONTEXT = [
  AS,
  SECURITY,
  {
    Key: "sec:Key",
    manuallyApprovesFollowers: "as:manuallyApprovesFollowers",
    sensitive: "as:sensitive",
    Hashtag: "as:Hashtag",
    quoteUrl: "as:quoteUrl",
    toot: TOOT,
    Emoji: "toot:Emoji",
    featured: "toot:featured",
    discoverable: "toot:discoverable",
    schema: "http://schema.org#",
    PropertyValue: "schema:PropertyValue",
    value: "schema:value",
    misskey: "https://misskey-hub.net/ns#",
    _misskey_content: "misskey:_misskey_content",
    _misskey_quote: "misskey:_misskey_quote",
    _misskey_summary: "misskey:_misskey_summary",
    isCat: "misskey:isCat",
  },
];

// The terms Mastodon adds to its documents, among them FEP-044f's for quotes.
const MASTODON_CONTEXT = [
  AS,
  SECURITY,
  {
    manuallyApprovesFollowers: "as:manuallyApprovesFollowers",
    sensitive: "as:sensitive",
    Hashtag: "as:Hashtag",
    movedTo: { "@id": "as:movedTo", "@type": "@id" },
    alsoKnownAs: { "@id": "as:alsoKnownAs", "@type": "@id" },
    toot: TOOT,
    Emoji: "toot:Emoji",
    discoverable: "toot:discoverable",
    indexable: "toot:indexable",
    votersCount: "toot:votersCount",
    schema: "http://schema.org#",
    PropertyValue: "schema:PropertyValue",
    value: "schema:value",
    QuoteRequest: `${FEP_044F}QuoteRequest`,
    quote: { "@id": `${FEP_044F}quote`, "@type": "@id" },
    quoteAuthorization: { "@id": `${FEP_044F}quoteAuthorization`, "@type": "@id" },
  },
];

// Pleroma and Akkoma name a context of their own server's beside the standard one.
const LITEPUB = `${REMOTE}/schemas/litepub-0.1.jsonld`;
const LITEPUB_CONTEXT = [AS, LITEPUB, { "@language": "und" }];

let remote: Remote;
let alice: Member;
let ben: Member;

const sent = (): DeliveryMessage[] =>
  (remote.queued.splice(0) as unknown[]).filter((body): body is DeliveryMessage => (body as Doc).kind === "ap-deliver");

async function inbox(name: string, activity: Doc, context: unknown = MASTODON_CONTEXT): Promise<void> {
  const response = await deliverSigned(remote, name, { "@context": context, ...activity });
  expect(response.status, String(activity.id)).toBe(202);
}

const noteUri = (name: string, slug: string) => `${actorUri(name)}/statuses/${slug}`;

function noteOf(name: string, slug: string, more: Doc = {}): Doc & { id: string } {
  return {
    id: noteUri(name, slug),
    type: "Note",
    attributedTo: actorUri(name),
    content: `<p>Note ${slug} of ${name}</p>`,
    published: "2026-12-10T00:00:00Z",
    url: `${REMOTE}/@${name}/${slug}`,
    to: [PUBLIC],
    cc: [`${actorUri(name)}/followers`],
    ...more,
  };
}

const create = (name: string, note: Doc & { id: string }, context?: unknown) =>
  inbox(name, { id: `${note.id}/activity`, type: "Create", to: note.to, cc: note.cc, object: note }, context);

const searchOf = (uri: string, who: Member) =>
  get<{ statuses: Status[] }>(`/api/v2/search?type=statuses&q=${encodeURIComponent(uri)}`, who);

// The status CoreStore keeps for a URI, as `who` reads it through the API.
async function kept(uri: string, who: Member = alice): Promise<Status> {
  const { statuses } = await searchOf(uri, who);
  expect(statuses, uri).toHaveLength(1);
  return statuses[0] as Status;
}

const accountOf = (handle: string) => get<Account>(`/api/v1/accounts/lookup?acct=${handle}@remote.example`, alice);

// The actor follows alice and alice follows the actor back, so its notes are kept and its followers-only ones read.
async function befriend(name: string, username = name): Promise<Account> {
  await inbox(name, { id: `${REMOTE}/activities/follow-${name}`, type: "Follow", object: alice.uri });
  const account = await accountOf(username);
  await send<Relationship>(`/api/v1/accounts/${account.id}/follow`, alice);
  const follow = sent().find((message) => message.activity.type === "Follow");
  await inbox(name, { id: `${REMOTE}/activities/accept-${name}`, type: "Accept", object: follow?.activity });
  sent();
  return account;
}

beforeAll(async () => {
  await bootInstance();
  remote = await installRemote();
  alice = await member("alice", { exact: true, profile: { display_name: "Alice" } });
  ben = await member("ben", { exact: true });
});

afterAll(teardown);

describe("what Misskey sends", () => {
  const MIKA = "9mk0actor";
  const mikaNote = (slug: string, text: string, more: Doc = {}): Doc & { id: string } => ({
    id: `${REMOTE}/notes/${slug}`,
    type: "Note",
    attributedTo: actorUri(MIKA),
    content: `<p><span>${text}</span></p>`,
    _misskey_content: text,
    source: { content: text, mediaType: "text/x.misskeymarkdown" },
    published: "2026-12-10T00:00:00.000Z",
    to: [PUBLIC],
    cc: [`${actorUri(MIKA)}/followers`],
    inReplyTo: null,
    attachment: [],
    sensitive: false,
    tag: [],
    ...more,
  });
  let mika: Account;

  beforeAll(async () => {
    // Misskey names an actor by an id, not by its username.
    addActor(remote, MIKA, {
      "@context": MISSKEY_CONTEXT,
      preferredUsername: "mika",
      name: "Mika :blobcat:",
      url: `${REMOTE}/@mika`,
      _misskey_summary: "MFM **bio**",
      isCat: true,
      discoverable: true,
      tag: [],
    });
    mika = await befriend(MIKA, "mika");
  });

  it("keeps a note that names no url, with its custom emoji and its attachment without dimensions", async () => {
    const webp = `${REMOTE}/files/webpublic-1.webp`;
    const note = mikaNote("9mk1", "Hello :blobcat: from Misskey", {
      attachment: [{ type: "Document", mediaType: "image/webp", url: webp, name: null, sensitive: false }],
      tag: [
        {
          id: `${REMOTE}/emojis/blobcat`,
          type: "Emoji",
          name: ":blobcat:",
          icon: { type: "Image", mediaType: "image/webp", url: `${REMOTE}/files/blobcat.webp` },
        },
      ],
    });
    expect(note).not.toHaveProperty("url");
    await create(MIKA, note, MISSKEY_CONTEXT);

    const status = await kept(note.id);
    expect(status).toMatchObject({
      uri: note.id,
      url: note.id,
      visibility: "public",
      content: "<p><span>Hello :blobcat: from Misskey</span></p>",
      account: { id: mika.id, acct: "mika@remote.example", username: "mika", url: `${REMOTE}/@mika` },
      emojis: [{ shortcode: "blobcat", url: `${REMOTE}/files/blobcat.webp`, visible_in_picker: false }],
    });
    expect(status.media_attachments).toEqual([
      {
        id: expect.any(String),
        type: "image",
        url: webp,
        preview_url: webp,
        remote_url: webp,
        preview_remote_url: null,
        text_url: null,
        meta: {},
        description: null,
        blurhash: null,
      },
    ]);
    // Each answer below passes through test/contracts.ts, where a status that is no boost carries an http(s) url.
    expect((await get<Status>(`/api/v1/statuses/${status.id}`)).url).toBe(note.id);
    const pictured = await get<Status[]>(`/api/v1/accounts/${mika.id}/statuses?only_media=true`);
    expect(pictured.map(({ id, url }) => ({ id, url }))).toEqual([{ id: status.id, url: note.id }]);
    expect((await get<Status[]>("/api/v1/timelines/home", alice)).map(({ url }) => url)).toContain(note.id);
  });

  it("rules a quote Misskey names by quoteUrl and _misskey_quote by the quoted status's own policy", async () => {
    const target = await publish(alice, "Quote me from Misskey");
    const guarded = await publish(alice, "Not for quoting", { quote_approval_policy: "nobody" });
    sent();
    const quoting = (slug: string, quoted: Status) =>
      mikaNote(slug, `Agreed\n\nRE: ${quoted.url}`, { _misskey_quote: quoted.uri, quoteUrl: quoted.uri });
    await create(MIKA, quoting("9mk2", target), MISSKEY_CONTEXT);
    await create(MIKA, quoting("9mk3", guarded), MISSKEY_CONTEXT);
    await drain(remote);

    const accepted = await kept(`${REMOTE}/notes/9mk2`);
    expect(accepted.quote).toMatchObject({ state: "accepted", quoted_status: { id: target.id, quotes_count: 1 } });
    expect(accepted.url).toBe(accepted.uri);
    expect(await get<Status[]>(`/api/v1/statuses/${target.id}/quotes`)).toMatchObject([{ id: accepted.id }]);
    const told = await get<Notification[]>("/api/v1/notifications?types[]=quote", alice);
    expect(told).toMatchObject([{ account: { id: mika.id }, status: { id: accepted.id } }]);
    expect((await kept(`${REMOTE}/notes/9mk3`)).quote).toEqual({ state: "rejected", quoted_status: null });
    // Misskey sends no QuoteRequest and reads no stamp: nothing is answered.
    expect(sent().map((message) => message.activity.type)).toEqual([]);
  });
});

describe("what Mastodon sends", () => {
  const choice = (name: string, totalItems: number) => ({
    type: "Note",
    name,
    replies: { type: "Collection", totalItems },
  });
  const linked =
    '<a href="https://mona.example" target="_blank" rel="nofollow noopener noreferrer me" translate="no">' +
    '<span class="invisible">https://</span><span class="">mona.example</span><span class="invisible"></span></a>';
  let mona: Account;

  beforeAll(async () => {
    addActor(remote, "mona", {
      "@context": MASTODON_CONTEXT,
      discoverable: true,
      indexable: true,
      published: "2020-01-01T00:00:00Z",
      attachment: [
        { type: "PropertyValue", name: "Site", value: linked },
        { type: "PropertyValue", name: "Pronouns", value: "she/her<script>alert(1)</script>" },
      ],
    });
    addActor(remote, "gary", { "@context": MASTODON_CONTEXT });
    mona = await befriend("mona");
  });

  it("reads an actor's PropertyValue fields as sanitized profile fields", () => {
    expect(mona).toMatchObject({
      acct: "mona@remote.example",
      discoverable: true,
      indexable: true,
      created_at: "2020-01-01T00:00:00.000Z",
      fields: [
        {
          name: "Site",
          value:
            '<a href="https://mona.example" translate="no" rel="nofollow noopener" target="_blank">' +
            '<span class="invisible">https://</span><span>mona.example</span><span class="invisible"></span></a>',
          verified_at: null,
        },
        { name: "Pronouns", value: "she/her", verified_at: null },
      ],
    });
  });

  it("reads a Question's choices, and an Update that brings its tallies without an edit", async () => {
    const asked = (tallies: Doc) => ({
      ...noteOf("mona", "poll-1", { type: "Question", endTime: "2099-01-01T00:00:00Z" }),
      ...tallies,
    });
    await create("mona", asked({ oneOf: [choice("Tea", 3), choice("Coffee", 1)], votersCount: 4 }));
    const first = await kept(noteUri("mona", "poll-1"));
    expect(first.poll).toMatchObject({
      multiple: false,
      expired: false,
      expires_at: "2099-01-01T00:00:00.000Z",
      votes_count: 4,
      voters_count: 4,
      options: [
        { title: "Tea", votes_count: 3 },
        { title: "Coffee", votes_count: 1 },
      ],
      voted: false,
    });

    const retallied = asked({ oneOf: [choice("Tea", 7), choice("Coffee", 5)], votersCount: 12 });
    await inbox("mona", { id: `${retallied.id}#updates/1`, type: "Update", object: retallied });
    const second = await kept(noteUri("mona", "poll-1"));
    expect(second).toMatchObject({ id: first.id, edited_at: null, poll: { votes_count: 12, voters_count: 12 } });

    const several = { ...noteOf("mona", "poll-2", { type: "Question" }), anyOf: [choice("A", 2), choice("B", 0)] };
    await create("mona", several);
    expect((await kept(several.id)).poll).toMatchObject({ multiple: true, expires_at: null, voters_count: null });
  });

  it("applies an Update of a note that names a later `updated`, and keeps both versions", async () => {
    const note = noteOf("mona", "edited", { content: "<p>First wording</p>" });
    await create("mona", note);
    const revised = { ...note, content: "<p>Second wording</p>", updated: "2026-12-11T00:00:00Z" };
    await inbox("mona", { id: `${note.id}#updates/1`, type: "Update", object: revised });
    const status = await kept(note.id);
    expect(status).toMatchObject({
      content: "<p>Second wording</p>",
      created_at: "2026-12-10T00:00:00.000Z",
      edited_at: "2026-12-11T00:00:00.000Z",
    });
    const history = await get<StatusEdit[]>(`/api/v1/statuses/${status.id}/history`);
    expect(history.map((version) => version.content)).toEqual(["<p>First wording</p>", "<p>Second wording</p>"]);
  });

  it("applies a first edit told in the second the note was written in, and takes a new tally of it as no edit", async () => {
    const historyOf = async (status: Status) =>
      (await get<StatusEdit[]>(`/api/v1/statuses/${status.id}/history`)).map((version) => version.content);
    const note = noteOf("mona", "quick-edit", { content: "<p>A tpyo</p>" });
    await create("mona", note);
    expect((await kept(note.id)).edited_at).toBeNull();
    const revised = { ...note, content: "<p>A typo</p>", updated: note.published };
    await inbox("mona", { id: `${note.id}#updates/1`, type: "Update", object: revised });
    const edited = await kept(note.id);
    expect(edited).toMatchObject({
      content: "<p>A typo</p>",
      created_at: "2026-12-10T00:00:00.000Z",
      edited_at: "2026-12-10T00:00:00.000Z",
    });
    await inbox("mona", { id: `${note.id}#updates/2`, type: "Update", object: revised });
    await inbox("mona", { id: `${note.id}#updates/3`, type: "Update", object: note });
    expect(await historyOf(edited)).toEqual(["<p>A tpyo</p>", "<p>A typo</p>"]);
    expect((await kept(note.id)).content).toBe("<p>A typo</p>");

    const asked = (content: string, tea: number, more: Doc = {}) => ({
      ...noteOf("mona", "quick-poll", { type: "Question", content, endTime: "2099-01-01T00:00:00Z", ...more }),
      oneOf: [choice("Tea", tea), choice("Coffee", 0)],
      votersCount: tea,
    });
    const poll = asked("<p>Tee?</p>", 0);
    await create("mona", poll);
    const reworded = asked("<p>Tea?</p>", 1, { updated: note.published });
    await inbox("mona", { id: `${poll.id}#updates/1`, type: "Update", object: reworded });
    const retallied = asked("<p>Tea?</p>", 5, { updated: note.published });
    await inbox("mona", { id: `${poll.id}#updates/2`, type: "Update", object: retallied });
    const status = await kept(poll.id);
    expect(status).toMatchObject({
      content: "<p>Tea?</p>",
      edited_at: "2026-12-10T00:00:00.000Z",
      poll: { votes_count: 5, voters_count: 5 },
    });
    expect(await historyOf(status)).toEqual(["<p>Tee?</p>", "<p>Tea?</p>"]);
  });

  it("answers a QuoteRequest with a stamp it serves, whatever id the request has", async () => {
    const target = await publish(alice, "Ask me first");
    sent();
    const quote = noteOf("mona", "quoting", { quote: target.uri, _misskey_quote: target.uri, quoteUri: target.uri });
    const requestId = `${actorUri("mona")}/quote_requests/0b6c1c2e`;
    await inbox("mona", { id: requestId, type: "QuoteRequest", object: target.uri, instrument: quote });

    const [accept] = sent().filter((message) => message.activity.type === "Accept");
    expect(accept).toMatchObject({
      inboxUrl: `${actorUri("mona")}/inbox`,
      activity: { actor: alice.uri, object: { id: requestId, type: "QuoteRequest", object: target.uri } },
    });
    const stampUri = String(accept?.activity.result);
    expect(stampUri).toMatch(new RegExp(`^${alice.uri}/quote_authorizations/[0-9a-f]+$`));
    const stamp = await call(stampUri.replace(ORIGIN, ""), { headers: AP_JSON });
    expect(await stamp.json()).toMatchObject({
      id: stampUri,
      type: "QuoteAuthorization",
      attributedTo: alice.uri,
      interactingObject: quote.id,
      interactionTarget: target.uri,
    });
    expect((await kept(quote.id)).quote).toMatchObject({ state: "accepted", quoted_status: { id: target.id } });
  });

  it("verifies the stamp of a quote between two other accounts, and revokes the quote when the stamp is deleted", async () => {
    const quoted = noteOf("gary", "quoted");
    remote.documents.set(quoted.id, { "@context": MASTODON_CONTEXT, ...quoted });
    const quote = noteOf("mona", "stamped", { quote: quoted.id, _misskey_quote: quoted.id, quoteUri: quoted.id });
    const stampUri = `${actorUri("gary")}/quote_authorizations/1`;
    remote.documents.set(stampUri, {
      "@context": [AS, { QuoteAuthorization: `${FEP_044F}QuoteAuthorization` }],
      id: stampUri,
      type: "QuoteAuthorization",
      attributedTo: actorUri("gary"),
      interactingObject: quote.id,
      interactionTarget: quoted.id,
    });
    await create("mona", { ...quote, quoteAuthorization: stampUri });
    expect((await kept(quote.id)).quote).toEqual({ state: "pending", quoted_status: null });
    expect(await drain(remote)).toMatchObject({ retried: 0 });
    expect((await kept(quote.id)).quote).toMatchObject({
      state: "accepted",
      quoted_status: { uri: quoted.id, quotes_count: 1 },
    });

    const revocation = {
      id: `${stampUri}#delete`,
      type: "Delete",
      object: { id: stampUri, type: "QuoteAuthorization" },
    };
    await inbox("mona", { ...revocation, id: `${actorUri("mona")}#delete-of-another's-stamp` });
    expect((await kept(quote.id)).quote).toMatchObject({ state: "accepted" });
    await inbox("gary", revocation);
    expect((await kept(quote.id)).quote).toEqual({ state: "revoked", quoted_status: null });
    expect((await kept(quoted.id)).quotes_count).toBe(0);
  });

  it("moves a follower with a Move only once the new account names the old one in alsoKnownAs", async () => {
    const move = (id: string) =>
      inbox("mona", {
        id: `${REMOTE}/activities/${id}`,
        type: "Move",
        object: actorUri("mona"),
        target: actorUri("mona2"),
      });
    addActor(remote, "mona2", { "@context": MASTODON_CONTEXT });
    sent();
    await move("move-unconfirmed");
    expect(sent()).toEqual([]);

    addActor(remote, "mona2", { "@context": MASTODON_CONTEXT, alsoKnownAs: [actorUri("mona")] });
    await move("move-confirmed");
    const told = sent().map((message) => `${String(message.activity.type)} ${message.inboxUrl}`);
    expect(told.toSorted()).toEqual([`Follow ${actorUri("mona2")}/inbox`, `Undo ${actorUri("mona")}/inbox`]);
    const moved = await get<Account>(`/api/v1/accounts/${mona.id}`, alice);
    expect(moved.moved).toMatchObject({ acct: "mona2@remote.example" });
    const [link] = await get<Relationship[]>(`/api/v1/accounts/relationships?id[]=${moved.moved?.id}`, alice);
    expect(link).toMatchObject({ following: false, requested: true });
  });
});

describe("what GoToSocial, Akkoma and Pleroma send", () => {
  beforeAll(async () => {
    addActor(remote, "akko", { "@context": LITEPUB_CONTEXT });
    // The context document a Pleroma or an Akkoma server serves for its own terms.
    remote.documents.set(LITEPUB, {
      "@context": [
        AS,
        SECURITY,
        {
          litepub: "http://litepub.social/ns#",
          ostatus: "http://ostatus.org#",
          sensitive: "as:sensitive",
          Hashtag: "as:Hashtag",
          directMessage: "litepub:directMessage",
          conversation: { "@id": "ostatus:conversation", "@type": "@id" },
        },
      ],
    });
    await befriend("akko");
  });

  it("reads the audience from where the followers and the public collection stand, however Public is spelled", async () => {
    const followers = `${actorUri("akko")}/followers`;
    const mention = { type: "Mention", href: alice.uri, name: "@alice@kopje.test" };
    const audiences: [string, Doc][] = [
      ["public", { to: [PUBLIC], cc: [followers] }],
      ["public", { to: ["as:Public"], cc: [followers] }],
      ["public", { to: PUBLIC, cc: followers }],
      ["unlisted", { to: [followers], cc: [PUBLIC] }],
      ["unlisted", { to: [followers], cc: ["as:Public"] }],
      ["private", { to: [followers], cc: [] }],
      ["private", { to: [followers, alice.uri], cc: [], tag: [mention] }],
      ["direct", { to: [alice.uri], cc: [], tag: [mention] }],
    ];
    for (const [index, [visibility, audience]] of audiences.entries()) {
      const note = noteOf("akko", `audience-${index}`, { ...audience, directMessage: visibility === "direct" });
      await create("akko", note, LITEPUB_CONTEXT);
      expect((await kept(note.id)).visibility, JSON.stringify(audience)).toBe(visibility);
      const open = visibility === "public" || visibility === "unlisted";
      expect((await searchOf(note.id, ben)).statuses.length, JSON.stringify(audience)).toBe(open ? 1 : 0);
    }
  });

  it("reads the language of a contentMap and a summary as the content warning", async () => {
    const mapped = noteOf("akko", "mapped", {
      content: "<p>こんにちは</p>",
      contentMap: { ja: "<p>こんにちは</p>" },
      summary: "ネタバレ <b>注意</b>",
      sensitive: true,
      conversation: `tag:remote.example,2026:objectId=1:objectType=Conversation`,
    });
    await create("akko", mapped, LITEPUB_CONTEXT);
    expect(await kept(mapped.id)).toMatchObject({
      content: "<p>こんにちは</p>",
      language: "ja",
      spoiler_text: "ネタバレ 注意",
      sensitive: true,
    });

    // Without a map the language is unknown, though the context's @language tags every string as undetermined.
    const plain = noteOf("akko", "plain", { content: "<p>No map</p>", summary: "", sensitive: false });
    await create("akko", plain, LITEPUB_CONTEXT);
    expect(await kept(plain.id)).toMatchObject({ language: null, spoiler_text: "", sensitive: false });
    const only = noteOf("akko", "only-map", { content: undefined, contentMap: { de: "<p>Nur die Karte</p>" } });
    await create("akko", only, LITEPUB_CONTEXT);
    expect(await kept(only.id)).toMatchObject({ content: "<p>Nur die Karte</p>", language: "de" });
  });

  it("deletes a note named by a Tombstone or by its URI, for its author alone", async () => {
    const forms: [string, (uri: string) => unknown][] = [
      ["tombstone", (uri) => ({ id: uri, type: "Tombstone" })],
      [
        "tombstone-with-dates",
        (uri) => ({ id: uri, type: "Tombstone", formerType: "Note", deleted: "2026-12-12T00:00:00Z" }),
      ],
      ["uri", (uri) => uri],
    ];
    for (const [slug, named] of forms) {
      const note = noteOf("akko", `deleted-${slug}`);
      await create("akko", note, LITEPUB_CONTEXT);
      const { id } = await kept(note.id);
      const deletion = { type: "Delete", to: [PUBLIC], object: named(note.id) };
      await inbox("mona", { ...deletion, id: `${REMOTE}/activities/forged-delete-${slug}` });
      expect((await call(`/api/v1/statuses/${id}`)).status, slug).toBe(200);
      await inbox("akko", { ...deletion, id: `${REMOTE}/activities/delete-${slug}` }, LITEPUB_CONTEXT);
      expect((await call(`/api/v1/statuses/${id}`)).status, slug).toBe(404);
      await create("akko", note, LITEPUB_CONTEXT);
      expect((await searchOf(note.id, alice)).statuses, slug).toEqual([]);
    }
  });
});

describe("the URLs other servers and clients keep", () => {
  const LEGACY_URI = `${ORIGIN}/ap/o/0f8fad5b-d9cb-469f-a165-70867728950e`;
  const collection = (id: string) => ({ "@context": AS, id, type: "OrderedCollection" });
  let listed: Status;
  let legacy: Status;
  let guarded: Status;
  let stampPath: string;

  type Row = {
    path: string;
    status: number;
    type?: string;
    cors?: boolean;
    accept?: string;
    body?: Doc;
    text?: string;
  };

  beforeAll(async () => {
    listed = await publish(alice, "Listed for good", "public");
    guarded = await publish(alice, "For followers", "private");
    const written = await publish(alice, "Written in Kopje 0.10", "public");
    // A status imported from Kopje 0.10 keeps the URI that version gave it (docs/migration-guide.md).
    await runInDurableObject(store(), (_, state) => {
      state.storage.sql.exec("UPDATE statuses SET uri = ? WHERE id = ?", LEGACY_URI, written.id);
    });
    legacy = await get<Status>(`/api/v1/statuses/${written.id}`);
    const quoting = await publish(ben, "Stamped", { quoted_status_id: listed.id });
    const note = await (await call(`/ap/users/ben/statuses/${quoting.id}`, { headers: AP_JSON })).json<Doc>();
    stampPath = String(note.quoteAuthorization).replace(ORIGIN, "");
    sent();
  });

  it("answers discovery and the ActivityPub documents with their types, CORS and errors", async () => {
    const acct = encodeURIComponent("acct:alice@kopje.test");
    const jrd = { subject: "acct:alice@kopje.test", aliases: [`${ORIGIN}/@alice`, alice.uri] };
    const state = await store().instance();
    const rows: Row[] = [
      {
        path: `/.well-known/webfinger?resource=${acct}`,
        status: 200,
        type: "application/jrd+json",
        cors: true,
        body: jrd,
      },
      {
        path: `/.well-known/webfinger?resource=${encodeURIComponent(alice.uri)}`,
        status: 200,
        type: "application/jrd+json",
        cors: true,
        body: { ...jrd, links: expect.arrayContaining([{ rel: "self", type: AP_TYPE, href: alice.uri }]) },
      },
      { path: "/.well-known/webfinger", status: 400, cors: true },
      { path: "/.well-known/webfinger?resource=", status: 400, cors: true },
      {
        path: `/.well-known/webfinger?resource=${encodeURIComponent("acct:nobody@kopje.test")}`,
        status: 404,
        cors: true,
      },
      {
        path: `/.well-known/webfinger?resource=${encodeURIComponent("acct:alice@other.example")}`,
        status: 404,
        cors: true,
      },
      {
        path: "/.well-known/host-meta",
        status: 200,
        type: "application/xrd+xml",
        cors: true,
        text: `<Link rel="lrdd" template="${ORIGIN}/.well-known/webfinger?resource={uri}"/>`,
      },
      {
        path: "/.well-known/nodeinfo",
        status: 200,
        type: "application/json",
        cors: true,
        body: { links: [{ rel: "http://nodeinfo.diaspora.software/ns/schema/2.1", href: `${ORIGIN}/nodeinfo/2.1` }] },
      },
      {
        path: "/nodeinfo/2.1",
        status: 200,
        type: 'application/json; profile="http://nodeinfo.diaspora.software/ns/schema/2.1#"',
        cors: true,
        body: {
          version: "2.1",
          software: { name: "kopje", version: expect.stringMatching(/^\d+\.\d+\.\d+/) },
          protocols: ["activitypub"],
          openRegistrations: false,
          usage: { users: { total: state.members.length }, localPosts: state.statuses },
        },
      },
      {
        path: "/.well-known/oauth-authorization-server",
        status: 200,
        type: "application/json",
        cors: true,
        body: {
          issuer: ORIGIN,
          authorization_endpoint: `${ORIGIN}/oauth/authorize`,
          token_endpoint: `${ORIGIN}/oauth/token`,
          revocation_endpoint: `${ORIGIN}/oauth/revoke`,
          app_registration_endpoint: `${ORIGIN}/api/v1/apps`,
        },
      },
      {
        path: "/ap/actor",
        status: 200,
        type: AP_TYPE,
        body: { id: `${ORIGIN}/ap/actor`, type: "Application", inbox: `${ORIGIN}/ap/inbox` },
      },
      {
        path: "/ap/users/alice",
        status: 200,
        type: AP_TYPE,
        cors: true,
        body: {
          id: alice.uri,
          type: "Person",
          preferredUsername: "alice",
          inbox: `${alice.uri}/inbox`,
          outbox: `${alice.uri}/outbox`,
          followers: `${alice.uri}/followers`,
          following: `${alice.uri}/following`,
          endpoints: { sharedInbox: `${ORIGIN}/ap/inbox` },
          publicKey: { id: `${alice.uri}#main-key`, owner: alice.uri },
        },
      },
      { path: "/@alice", status: 200, type: AP_TYPE, body: { id: alice.uri, type: "Person" } },
      { path: "/@alice", status: 200, type: "text/html", accept: "text/html" },
      { path: "/ap/users/nobody", status: 404, cors: true },
      {
        path: "/ap/users/alice/outbox",
        status: 200,
        type: AP_TYPE,
        body: { ...collection(`${alice.uri}/outbox`), first: `${alice.uri}/outbox?page=true` },
      },
      {
        path: "/ap/users/alice/outbox?page=true",
        status: 200,
        type: AP_TYPE,
        body: { id: `${alice.uri}/outbox?page=true`, type: "OrderedCollectionPage", partOf: `${alice.uri}/outbox` },
      },
      { path: "/ap/users/alice/followers", status: 200, type: AP_TYPE, body: collection(`${alice.uri}/followers`) },
      { path: "/ap/users/alice/following", status: 200, type: AP_TYPE, body: collection(`${alice.uri}/following`) },
      {
        path: `/ap/users/alice/statuses/${listed.id}`,
        status: 200,
        type: AP_TYPE,
        body: { id: listed.uri, type: "Note", attributedTo: alice.uri, url: listed.url },
      },
      { path: `/@alice/${listed.id}`, status: 200, type: AP_TYPE, body: { id: listed.uri, type: "Note" } },
      { path: `/ap/users/alice/statuses/${guarded.id}`, status: 404 },
      { path: `/ap/users/ben/statuses/${listed.id}`, status: 404 },
      { path: "/ap/users/alice/statuses/1", status: 404 },
      {
        path: stampPath,
        status: 200,
        type: AP_TYPE,
        body: {
          id: `${ORIGIN}${stampPath}`,
          type: "QuoteAuthorization",
          attributedTo: alice.uri,
          interactionTarget: listed.uri,
        },
      },
      { path: "/ap/users/alice/quote_authorizations/0", status: 404 },
      { path: stampPath.replace("/alice/", "/ben/"), status: 404 },
      {
        path: new URL(LEGACY_URI).pathname,
        status: 200,
        type: AP_TYPE,
        body: { id: LEGACY_URI, type: "Note", attributedTo: alice.uri, url: legacy.url },
      },
      { path: "/ap/o/00000000-0000-0000-0000-000000000000", status: 404 },
    ];
    for (const row of rows) {
      const where = `${row.accept ?? AP_TYPE} ${row.path}`;
      const response = await call(row.path, { headers: { ...BROWSER, accept: row.accept ?? AP_TYPE } });
      expect(response.status, where).toBe(row.status);
      expect(response.headers.get("access-control-allow-origin"), where).toBe(row.cors === true ? "*" : null);
      if (row.type !== undefined) {
        expect(response.headers.get("content-type"), where).toContain(row.type);
      }
      const text = await response.text();
      if (row.body !== undefined) {
        expect(JSON.parse(text) as Doc, where).toMatchObject(row.body);
      }
      expect(text, where).toContain(row.text ?? "");
    }
  });

  it("counts on NodeInfo what the instance holds now", async () => {
    type NodeInfo = { usage: { users: { total: number }; localPosts: number } };
    const before = await get<NodeInfo>("/nodeinfo/2.1");
    await publish(ben, "One more");
    await member("newcomer");
    const after = await get<NodeInfo>("/nodeinfo/2.1");
    expect(after.usage.localPosts).toBe(before.usage.localPosts + 1);
    expect(after.usage.users.total).toBe(before.usage.users.total + 1);
  });

  it("pages the outbox and the follow collections by the ids it names", async () => {
    addActor(remote, "fran");
    await inbox("fran", { id: `${REMOTE}/activities/follow-fran`, type: "Follow", object: alice.uri });
    const fetched = async (path: string) => (await call(path, { headers: AP_JSON })).json<Doc>();
    const outbox = await fetched("/ap/users/alice/outbox");
    const page = await fetched(String(outbox.first).replace(ORIGIN, ""));
    const items = page.orderedItems as { type: string; object: Doc }[];
    expect(items.map((item) => item.object.id)).toEqual(expect.arrayContaining([listed.uri, LEGACY_URI]));
    expect(items.map((item) => item.object.id)).not.toContain(guarded.uri);
    expect(items.every((item) => item.type === "Create")).toBe(true);

    const followers = await fetched("/ap/users/alice/followers");
    expect(followers.totalItems).toBeGreaterThanOrEqual(1);
    const members = await fetched(String(followers.first).replace(ORIGIN, ""));
    expect(members.orderedItems).toContain(actorUri("fran"));
  });

  it("takes a signed activity at each inbox it ever named, and none unsigned", async () => {
    addActor(remote, "ines");
    const unsigned = { "@context": AS, type: "Follow", actor: actorUri("ines"), object: alice.uri };
    for (const [index, path] of ["/inbox", "/ap/inbox", "/ap/users/alice/inbox"].entries()) {
      const id = `${REMOTE}/activities/inbox-${index}`;
      const refused = await call(path, {
        json: { ...unsigned, id },
        headers: { "content-type": AP_TYPE },
        origin: null,
      });
      expect(refused.status, path).toBe(401);
      const like = { id, type: "Like", object: listed.uri };
      expect((await deliverSigned(remote, "ines", like, path)).status, path).toBe(202);
    }
    expect((await call("/ap/users/nobody/inbox", { json: unsigned, origin: null })).status).toBe(404);
    expect((await get<Status>(`/api/v1/statuses/${listed.id}`)).favourites_count).toBe(1);
  });

  it("keeps a status of Kopje 0.10 under the URI that version gave it", async () => {
    expect(legacy).toMatchObject({ uri: LEGACY_URI, url: `${ORIGIN}/@alice/${legacy.id}` });
    expect(await searchOf(LEGACY_URI, ben)).toMatchObject({ statuses: [{ id: legacy.id }] });
    // Other servers still name it by that URI: in a reply, a Like and a boost.
    addActor(remote, "olga");
    const mention = { type: "Mention", href: alice.uri, name: "@alice@kopje.test" };
    const reply = noteOf("olga", "reply-to-legacy", { inReplyTo: LEGACY_URI, tag: [mention] });
    await create("olga", reply);
    await inbox("olga", { id: `${REMOTE}/activities/like-legacy`, type: "Like", object: LEGACY_URI });
    expect(await kept(reply.id)).toMatchObject({ in_reply_to_id: legacy.id, in_reply_to_account_id: alice.id });
    expect(await get<Status>(`/api/v1/statuses/${legacy.id}`)).toMatchObject({ replies_count: 1, favourites_count: 1 });
  });
});

describe("a note as Kopje writes it, read back as another server's", () => {
  const BLURHASH = "LEHV6nWB2yk8pyo0adR*.7kCMdnj";
  const EDITED_AFTER_MS = 90_250;
  // The contexts @fedify/vocab ships, and nothing from any network.
  const loader: DocumentLoader = (url) => {
    const context = preloadedContexts[url];
    return context === undefined
      ? Promise.reject(new Error(`${url} is no preloaded context`))
      : Promise.resolve({ contextUrl: null, document: context, documentUrl: url });
  };
  let records: { name: string; record: StatusRecord }[];

  const recordOf = async (status: Status): Promise<StatusRecord> => {
    const record = await store().status(status.id, alice.id);
    expect(record, status.id).not.toBeNull();
    return record as StatusRecord;
  };

  async function readBack(record: StatusRecord) {
    const document = JSON.parse(JSON.stringify(noteDocument(record))) as Doc;
    const options = { documentLoader: loader, contextLoader: loader };
    const note =
      document.type === "Question"
        ? await Question.fromJsonLd(document, options)
        : await Note.fromJsonLd(document, options);
    const followersUri = `${record.account.uri}/followers`;
    return remoteNoteOf(note, { loader, domain: "kopje.test", followersUri, at: 0, source: document });
  }

  function mediaAsRead(media: MediaRow) {
    const { original, focus } = JSON.parse(media.meta_json) as {
      original: { width: number; height: number };
      focus: { x: number; y: number };
    };
    const { width, height } = original;
    return {
      type: media.type,
      mime_type: media.mime_type,
      remote_url: mediaUrl("kopje.test", media.storage_key),
      description: media.description,
      blurhash: media.blurhash,
      meta_json: JSON.stringify({
        original: { width, height, size: `${width}x${height}`, aspect: width / height },
        focus,
      }),
    };
  }

  // What a poll tells another server: its choices with their counts, its end, and how many voted.
  function tallyOf(pollJson: string | null | undefined) {
    const poll = pollOf({ poll_json: pollJson ?? null });
    const { options, expires_at, multiple, voters_count } = poll ?? {};
    return poll === null ? null : { options, expires_at, multiple, voters_count };
  }

  const emojisOf = (emojisJson: string | undefined) =>
    (JSON.parse(emojisJson ?? "[]") as StoredEmoji[]).map(({ shortcode, url }) => ({ shortcode, url }));

  function approversOf(record: StatusRecord) {
    const actor = record.account.uri;
    const named = { public: PUBLIC, followers: `${actor}/followers`, nobody: actor }[record.quote_policy] ?? actor;
    return named === PUBLIC ? { everyone: true, collections: [] } : { everyone: false, collections: [named] };
  }

  beforeAll(async () => {
    const media = await upload(alice, { description: "A cat on a wall", focus: "0.5,-0.25" });
    const written = await publish(alice, "こんにちは @ben #Kopje <3", {
      language: "ja",
      spoiler_text: "挨拶 & more",
      media_ids: [media.id],
      quote_approval_policy: "followers",
    });
    const reply = await publish(alice, "A reply without a language", { in_reply_to_id: written.id });
    const poll = { options: ["Tea", "Coffee"], expires_in: 3600, multiple: true };
    const asked = await publish(alice, "Tea or coffee?", { poll });
    const quoting = await publish(alice, "Quoting my own", { quoted_status_id: written.id });
    sent();

    const base = await recordOf(written);
    const emoji = mediaUrl("kopje.test", base.media[0]?.storage_key ?? null) ?? "";
    const silent = {
      id: "0",
      username: "gone",
      url: `${REMOTE}/@gone`,
      acct: "gone@remote.example",
      uri: actorUri("gone"),
    };
    const dressed: StatusRecord = {
      ...base,
      edited_at: base.created_at + EDITED_AFTER_MS,
      mentions_json: JSON.stringify([...currentMentions(base.mentions_json), { ...silent, silent: true }]),
      emojis_json: JSON.stringify([{ shortcode: "kopje", url: emoji, static_url: emoji, visible_in_picker: true }]),
      media: base.media.map((row) => ({ ...row, blurhash: BLURHASH })),
    };
    records = [
      ...API_VISIBILITIES.map((visibility) => ({
        name: visibility,
        record: { ...dressed, visibility, quote_policy: clampedQuotePolicy(dressed.quote_policy, visibility) },
      })),
      { name: "a reply that names no language", record: { ...(await recordOf(reply)), language: null } },
      { name: "a poll", record: await recordOf(asked) },
      { name: "a quote", record: await recordOf(quoting) },
    ];
  });

  it("covers a language and none, every visibility, an edit, media, mentions, tags, emojis, a poll and a quote", () => {
    const [dressed] = records.map(({ record }) => record);
    expect(dressed).toMatchObject({ language: "ja", sensitive: 1, spoiler_text: "挨拶 & more" });
    expect(dressed?.edited_at).toBe((dressed?.created_at ?? 0) + EDITED_AFTER_MS);
    expect(JSON.parse(dressed?.mentions_json ?? "[]")).toMatchObject([{ id: ben.id }, { silent: true }]);
    expect(JSON.parse(dressed?.tags_json ?? "[]")).toMatchObject([{ name: "kopje" }]);
    expect(dressed?.media).toMatchObject([{ description: "A cat on a wall", blurhash: BLURHASH }]);
    expect(JSON.parse(dressed?.media[0]?.meta_json ?? "{}")).toMatchObject({ focus: { x: 0.5, y: -0.25 } });
    const byName = Object.fromEntries(records.map(({ name, record }) => [name, record]));
    expect(byName["a reply that names no language"]).toMatchObject({ language: null, in_reply_to_uri: dressed?.uri });
    expect(pollOf(byName["a poll"] as StatusRecord)).toMatchObject({ multiple: true });
    expect(byName["a quote"]).toMatchObject({ quote_uri: dressed?.uri, quote_state: "accepted" });
    expect(byName["a quote"]?.quote_approval_uri).not.toBeNull();
    expect(emojisOf(dressed?.emojis_json)).toHaveLength(1);
    const html = dressed?.content_html;
    expect(noteDocument(dressed as StatusRecord)).toMatchObject({ content: html, contentMap: { ja: html } });
    expect(noteDocument(byName["a reply that names no language"] as StatusRecord)).not.toHaveProperty("contentMap");
  });

  it("loses nothing of the status between the document and the note read from it", async () => {
    for (const { name, record } of records) {
      const read = await readBack(record);
      const { emojis_json: emojis, poll_json: poll, ...status } = read?.status ?? {};
      expect(status, name).toEqual({
        uri: record.uri,
        url: record.url,
        in_reply_to_uri: record.in_reply_to_uri,
        replies_uri: record.replies_uri,
        content_html: sanitizeRemoteContent(record.content_html),
        spoiler_text: record.spoiler_text,
        visibility: record.visibility,
        sensitive: record.sensitive,
        language: record.language,
        tags_json: record.tags_json,
        created_at: record.created_at,
        edited_at: record.edited_at,
      });
      expect(emojisOf(emojis), name).toEqual(emojisOf(record.emojis_json));
      expect(tallyOf(poll), name).toEqual(tallyOf(record.poll_json));
      expect(read?.tags, name).toEqual((JSON.parse(record.tags_json) as { name: string }[]).map((tag) => tag.name));
      expect(read?.mentionUris, name).toEqual(currentMentions(record.mentions_json).map((mention) => mention.uri));
      expect(read?.media, name).toEqual(record.media.map(mediaAsRead));
      expect(read?.quote, name).toEqual({
        uri: record.quote_uri,
        stampUri: record.quote_approval_uri,
        approvers: approversOf(record),
      });
    }
  });
});

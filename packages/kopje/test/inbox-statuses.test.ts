import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { Db } from "../src/db/sql";
import { type InboundActivity, PURGE_BATCH, receiveActivity } from "../src/domain/inbox";
import {
  MAX_STATUS_MEDIA,
  MAX_STATUS_TAGS,
  storeRemoteStatus,
  updateRemoteStatus,
  webfingerUrl,
} from "../src/domain/remote-statuses";
import { MAX_STATUS_MENTION_ROWS } from "../src/domain/status-bounds";
import { getTag } from "../src/domain/tags";
import { tagTimeline } from "../src/domain/timelines";
import { REQUEST_MAX_BYTES } from "../src/federation/loader";
import { parseRemoteStatus } from "../src/federation/remote-status";
import { handleQueue } from "../src/jobs/queue";
import { MAX_JSON_DEPTH } from "../src/platform/json-bounds";
import { MAX_MEDIA_DESCRIPTION_LENGTH } from "../src/platform/stored-bounds";
import { REMOTE_HTML_RAW_LIMIT } from "../src/security/html";
import { seedAccount, sql } from "./api-helpers";
import { harness, inboxDeps, NOW } from "./app-helpers";
import { MASTODON_47_FORWARDED_CONTEXT, mastodonSigned } from "./author-proof-helpers";
import { fixtureKeyGen } from "./federation-helpers";
import { BUILD } from "./helpers";
import {
  AP,
  LOCAL,
  MASTODON,
  mastodonActor,
  MISSKEY,
  MISSKEY_CONTEXT,
  misskeyActor,
  serveWebFinger,
  signedInit,
  type TestActor,
} from "./inbox-helpers";
import {
  ACCOUNT_SEARCHES,
  accountId,
  type Acct,
  ALICE,
  ALICE_URI,
  announce,
  AS,
  create,
  DAVE,
  DAVE_URI,
  followed,
  like,
  localStatus,
  mastodonNote,
  misskeyNote,
  nextId,
  notifications,
  OTHER,
  PUBLIC,
  remove,
  type Setup,
  setup,
  statuses,
  statusRow,
  undo,
  update,
} from "./inbox-status-helpers";
import { observedSql, plannedRun, remoteAccounts, rowsRead, scansOf, staleStatistics } from "./read-helpers";
import { byText } from "./sort";
import { block, domainBlock, mute } from "./status-helpers";
import { blurhashOf } from "./stored-bounds-fixtures";

// Inbound statuses, favourites and boosts, end to end through the app: signed activities from synthetic Mastodon- and
// Misskey-shaped servers, the Store's rows, and what local users see through the API. Test names cite the invariants
// (docs/threat-model.md); the threat model's inbound negative cases owned here are unauthorized Update and Delete,
// duplicate and reordered Delete and Create, Announce of private and unlisted objects, and fetches of private and
// unlisted objects.

describe("Create (Mastodon and Misskey)", () => {
  it("stores a public Note of a followed account as Mastodon does, and shows it in the follower’s home", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    const parent = mastodonNote(bob);
    await t.post(bob, create(bob, parent));
    const note = mastodonNote(bob, {
      inReplyTo: parent.id,
      published: "2026-10-11T12:05:00Z",
      summary: "cw",
      sensitive: true,
      content: '<p>hi <a href="https://kopje.test/@alice" class="u-url mention">@alice</a> #Cats</p>',
      contentMap: { "ja-JP": "<p>hi</p>" },
      cc: [`${bob.uri}/followers`, ALICE_URI],
      tag: [
        { type: "Mention", href: ALICE_URI, name: "@alice" },
        { type: "Hashtag", href: `${MASTODON}/tags/cats`, name: "#Cats" },
        { type: "Emoji", name: ":blob:", icon: { type: "Image", url: `${MASTODON}/emoji/blob.png` } },
      ],
      attachment: [
        {
          type: "Document",
          mediaType: "image/png",
          url: `${MASTODON}/system/media/1.png`,
          name: "a cat",
          blurhash: "UBL_:rOpGG-oBUNG,qRj2so|=eE1w^n4S5NH",
          icon: { type: "Image", mediaType: "image/png", url: `${MASTODON}/system/media/1-small.png` },
          focalPoint: [0.5, -0.25],
          width: 640,
          height: 480,
        },
        { type: "Document", mediaType: "video/mp4", url: `${MASTODON}/system/media/2.mp4`, name: null },
      ],
    });
    expect(await t.post(bob, create(bob, note))).toBe(202);

    const parentRow = (await statusRow(t.store, parent.id))!;
    const row = (await statusRow(t.store, note.id))!;
    expect(row).toMatchObject({
      url: note.url,
      content: (note.content as string).replace(
        'class="u-url mention"',
        'class="u-url mention" rel="nofollow noopener" target="_blank"',
      ),
      spoiler_text: "cw",
      sensitive: 1,
      language: "ja",
      visibility: "public",
      published_at: "2026-10-11T12:05:00.000Z",
      edited_at: null,
      in_reply_to_uri: parent.id,
      in_reply_to_id: parentRow.id,
      in_reply_to_account_id: bobId,
    });
    // The raw object is kept whole.
    expect(JSON.parse(row.raw)).toEqual(note);
    expect((await statusRow(t.store, parent.id))?.replies_count).toBe(1);
    expect(await sql(t.store, "SELECT name FROM status_tags WHERE status_id = ?", row.id)).toEqual([{ name: "cats" }]);
    expect(await sql(t.store, "SELECT account_id, silent FROM status_mentions WHERE status_id = ?", row.id)).toEqual([
      { account_id: ALICE, silent: 0 },
    ]);
    expect(
      await sql(
        t.store,
        `SELECT type, url, preview_url, description, meta, focus_x, focus_y, blurhash, file_token
				FROM media_attachments WHERE status_id = ? ORDER BY position`,
        row.id,
      ),
    ).toEqual([
      {
        type: "image",
        url: `${MASTODON}/system/media/1.png`,
        preview_url: `${MASTODON}/system/media/1-small.png`,
        description: "a cat",
        meta: '{"original":{"width":640,"height":480}}',
        focus_x: 0.5,
        focus_y: -0.25,
        blurhash: "UBL_:rOpGG-oBUNG,qRj2so|=eE1w^n4S5NH",
        file_token: null,
      },
      {
        type: "video",
        url: `${MASTODON}/system/media/2.mp4`,
        preview_url: null,
        description: "",
        meta: null,
        focus_x: 0,
        focus_y: 0,
        blurhash: null,
        file_token: null,
      },
    ]);
    expect(await notifications(t.store)).toEqual([{ account_id: ALICE, type: "mention" }]);
    // Unknown mentions and parents are never fetched on the inbox path.
    expect(t.web.fetched.filter((url) => url.includes("/statuses/"))).toEqual([]);

    const home = await t.api<{ uri: string; media_attachments: Record<string, unknown>[] }[]>("/api/v1/timelines/home");
    expect(home.body.map((s) => s.uri)).toEqual([note.id, parent.id]);
    // Regression witness: a remote attachment shows its remote URLs and the blurhash it was sent with, as Mastodon's
    // REST::MediaAttachmentSerializer; text_url is null (MD-6).
    expect(home.body[0]?.media_attachments).toMatchObject([
      {
        url: `${MASTODON}/system/media/1.png`,
        preview_url: `${MASTODON}/system/media/1-small.png`,
        remote_url: `${MASTODON}/system/media/1.png`,
        preview_remote_url: `${MASTODON}/system/media/1-small.png`,
        text_url: null,
        blurhash: "UBL_:rOpGG-oBUNG,qRj2so|=eE1w^n4S5NH",
        meta: { original: { width: 640, height: 480 }, focus: { x: 0.5, y: -0.25 } },
      },
      {
        url: `${MASTODON}/system/media/2.mp4`,
        // A video without an icon: the plain poster, never the video itself (presentedPreview).
        preview_url: "https://kopje.test/assets/video-poster.png",
        remote_url: `${MASTODON}/system/media/2.mp4`,
        preview_remote_url: null,
        text_url: null,
        blurhash: null,
      },
    ]);
  });

  it("sanitizes content by allowlist with http(s) links only, and keeps only http(s) media (HTML-1, HTML-3)", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob, {
      content:
        '<p onclick="x()">hi<script>alert(1)</script><img src=x onerror=alert(1)><a href="javascript:alert(1)">bad</a> <a href="https://ok.example/" style="color:red">ok</a></p><iframe src="https://evil.example"></iframe>',
      url: "javascript:alert(1)",
      attachment: [
        { type: "Document", mediaType: "image/png", url: "javascript:alert(1)" },
        { type: "Document", mediaType: "image/png", url: "data:image/png;base64,AAAA" },
        { type: "Document", mediaType: "text/html", url: "https://ok.example/page", icon: "javascript:x" },
        { type: "Link", href: "https://ok.example/card" },
      ],
    });
    await t.post(bob, create(bob, note));
    const row = (await statusRow(t.store, note.id))!;
    expect(row.content).toBe(
      '<p>hi<a rel="nofollow noopener" target="_blank">bad</a> <a href="https://ok.example/" rel="nofollow noopener" target="_blank">ok</a></p>',
    );
    expect(row.url).toBeNull();
    expect(
      await sql(t.store, "SELECT type, url, preview_url FROM media_attachments WHERE status_id = ?", row.id),
    ).toEqual([{ type: "unknown", url: "https://ok.example/page", preview_url: null }]);
    const shown = await t.api<{ url: string }>(`/api/v1/statuses/${row.id}`);
    // The API falls back to the uri for a status without a usable url.
    expect(shown.body.url).toBe(note.id);
  });

  it("reads an attachment with a blank href as media, as Mastodon's present? does", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    for (const [i, href] of (["", "  ", null, [], {}, false] as unknown[]).entries()) {
      const url = `${MASTODON}/m/blank-${i}.png`;
      const note = mastodonNote(bob, { attachment: [{ type: "Document", mediaType: "image/png", url, href }] });
      expect(parseRemoteStatus(note)!.cardLink, JSON.stringify(href)).toBeNull();
      expect(await t.post(bob, create(bob, note))).toBe(202);
      const row = (await statusRow(t.store, note.id))!;
      expect(await sql(t.store, "SELECT url FROM media_attachments WHERE status_id = ?", row.id)).toEqual([{ url }]);
    }
  });

  it("skips an attachment whose href is present but not a string, and stores the status", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    // Mastodon's Addressable raises a TypeError on each, failing the activity (docs/mastodon-deviations.md).
    const hrefs = [{ a: 1 }, 5, true, ["https://b.example/"]];
    const note = mastodonNote(bob, {
      content: '<p><a href="https://a.example/">a</a></p>',
      attachment: hrefs.map((href, i) => ({
        type: "Document",
        mediaType: "image/png",
        url: `${MASTODON}/m/${i}.png`,
        href,
      })),
    });
    expect(parseRemoteStatus(note)).toMatchObject({ media: [], cardLink: null });
    expect(await t.post(bob, create(bob, note))).toBe(202);
    const row = (await statusRow(t.store, note.id))!;
    expect(await sql(t.store, "SELECT count(*) AS n FROM media_attachments WHERE status_id = ?", row.id)).toEqual([
      { n: 0 },
    ]);
    // Neither media nor a link: the content's anchor is the card's.
    expect(await sql(t.store, "SELECT url FROM status_cards WHERE status_id = ?", row.id)).toEqual([
      { url: "https://a.example/" },
    ]);
  });

  it("converts an Article as Mastodon does: the name as a heading, the summary, and a link", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const article = mastodonNote(bob, {
      type: "Article",
      name: "A <i>title</i>",
      summary: "<p>The summary</p>",
      content: "<p>The long body</p>",
      url: `${MASTODON}/articles/1`,
    });
    await t.post(bob, create(bob, article));
    expect(await statusRow(t.store, article.id)).toMatchObject({
      content:
        '<p><strong>A <i>title</i></strong></p>\n\n<p>The summary</p>\n\n<a href="https://mastodon.example/articles/1" rel="nofollow noopener" target="_blank">https://mastodon.example/articles/1</a>',
      spoiler_text: "",
    });
    // Types Mastodon neither stores nor converts are not stored.
    await t.post(bob, create(bob, mastodonNote(bob, { type: "Collection" })));
    expect(await statuses(t.store)).toHaveLength(1);
  });

  // StatusParser#text, #spoiler_text and #title read the plain value only when it is present? (railsBlank: U+0085 is
  // blank, U+FEFF is not), else the language map's first value.
  it("reads blank content as absent", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const stored = async (fields: Record<string, unknown>) => {
      const note = mastodonNote(bob, fields);
      expect(await t.post(bob, create(bob, note))).toBe(202);
      const row = (await statusRow(t.store, note.id))!;
      return { content: row.content, spoiler_text: row.spoiler_text };
    };
    expect(
      await stored({
        content: " \t\u0085\u3000",
        contentMap: { en: "<p>hello</p>" },
        summary: " ",
        summaryMap: { en: "warned" },
      }),
    ).toEqual({ content: "<p>hello</p>", spoiler_text: "warned" });
    expect(await stored({ content: "\n", contentMap: undefined, summary: "\u00a0" })).toEqual({
      content: "",
      spoiler_text: "",
    });
    // U+FEFF is not blank: the plain value is read.
    expect(await stored({ content: "\ufeff", contentMap: { en: "<p>map</p>" } })).toEqual({
      content: "\ufeff",
      spoiler_text: "",
    });
    // A converted object's blank name is no heading.
    const article = mastodonNote(bob, { type: "Article", name: "  ", content: "<p>body</p>", url: `${MASTODON}/a/2` });
    expect(await t.post(bob, create(bob, article))).toBe(202);
    expect((await statusRow(t.store, article.id))!.content).toBe(
      `<a href="${MASTODON}/a/2" rel="nofollow noopener" target="_blank">${MASTODON}/a/2</a>`,
    );
  });

  // RES-2: the blank test (railsBlank) reads the plain value before any cut, so it runs over a whole fetched document.
  it("judges blank content within a generous time at the fetch cap", () => {
    const content = `${" ".repeat(REQUEST_MAX_BYTES - 1)}x`;
    const started = performance.now();
    const parsed = parseRemoteStatus({ id: `${MASTODON}/notes/blank`, type: "Note", attributedTo: MASTODON, content });
    expect(performance.now() - started).toBeLessThan(1000);
    // Not blank: the plain value is read (the sanitizer then keeps its leading part).
    expect(parsed?.content).not.toBe("");
  });

  it("keeps a Misskey note whole in raw (_misskey_content, _misskey_quote, quoteUrl) and stores its HTML", async () => {
    const t = await setup();
    const neko = await misskeyActor(t.web, "9abcdefghi", "neko");
    await followed(t, neko);
    const note = misskeyNote(neko);
    expect(await t.post(neko, create(neko, note, MISSKEY_CONTEXT))).toBe(202);
    const row = (await statusRow(t.store, note.id))!;
    expect(row.content).toBe("<p><span>にゃーん $[x2 big]</span></p>");
    expect(
      await sql(
        t.store,
        `SELECT json_extract(raw, '$._misskey_content') AS mfm, json_extract(raw, '$._misskey_quote') AS quote,
					json_extract(raw, '$.quoteUrl') AS quote_url FROM statuses WHERE uri = ?`,
        note.id,
      ),
    ).toEqual([
      { mfm: "にゃーん $[x2 big]", quote: `${MISSKEY}/notes/9quoted`, quote_url: `${MISSKEY}/notes/9quoted` },
    ]);
    // A legacy quote (no `quote` property): stored pending, never shown, its verification left to a job round.
    expect(t.web.fetched).not.toContain(`${MISSKEY}/notes/9quoted`);
    expect(
      await sql(t.store, "SELECT quoted_uri, state, legacy, verify_after FROM quotes WHERE status_id = ?", row.id),
    ).toEqual([{ quoted_uri: `${MISSKEY}/notes/9quoted`, state: "pending", legacy: 1, verify_after: NOW }]);
  });

  it("VIS-2: a Misskey specified note is limited: silent recipients see it as private, nobody else does", async () => {
    const t = await setup();
    const neko = await misskeyActor(t.web, "9abcdefghi", "neko");
    const note = misskeyNote(neko, { to: [ALICE_URI], cc: [], _misskey_quote: undefined, quoteUrl: undefined });
    expect(await t.post(neko, create(neko, note, MISSKEY_CONTEXT))).toBe(202);
    const row = (await statusRow(t.store, note.id))!;
    expect(row.visibility).toBe("limited");
    expect(await sql(t.store, "SELECT account_id, silent FROM status_mentions WHERE status_id = ?", row.id)).toEqual([
      { account_id: ALICE, silent: 1 },
    ]);
    // VIS-7: silent recipients are not notified and not listed as mentions.
    expect(await notifications(t.store)).toEqual([]);
    const seen = await t.api<{ visibility: string; mentions: unknown[] }>(`/api/v1/statuses/${row.id}`);
    expect(seen.body).toMatchObject({ visibility: "private", mentions: [] });
    expect((await t.api(`/api/v1/statuses/${row.id}`, "dave")).status).toBe(404);

    // Delivered again to dave's personal inbox: dave joins the audience as a silent recipient (Mastodon's
    // postprocess_audience_and_deliver), and the status stays limited.
    expect(await t.post(neko, create(neko, note, MISSKEY_CONTEXT), { path: "/ap/users/dave/inbox" })).toBe(202);
    expect((await t.api(`/api/v1/statuses/${row.id}`, "dave")).status).toBe(200);
    expect((await statusRow(t.store, note.id))?.visibility).toBe("limited");
  });

  it("a bot's mention and follow follow for_bots", async () => {
    const t = await setup();
    const robo = await mastodonActor(t.web, "robo", { extra: { type: "Service" } });
    // Public, addressing alice in cc: neither a private nor a limited mention.
    const note = () =>
      mastodonNote(robo, {
        cc: [`${robo.uri}/followers`, ALICE_URI],
        tag: [{ type: "Mention", href: ALICE_URI, name: "@alice" }],
      });
    const rows = () =>
      sql<{ type: string; filtered: number }>(
        t.store,
        "SELECT type, filtered FROM notifications WHERE account_id = ? ORDER BY id",
        ALICE,
      );
    const setBots = async (choice: string) => {
      const response = await t.request("/api/v2/notifications/policy", {
        method: "PUT",
        headers: { authorization: `Bearer ${t.tokens.alice}`, "content-type": "application/json" },
        body: JSON.stringify({ for_bots: choice }),
      });
      expect(response.status).toBe(200);
    };
    await t.post(robo, create(robo, note()));
    expect(await sql(t.store, "SELECT actor_type FROM accounts WHERE uri = ?", robo.uri)).toEqual([
      { actor_type: "Service" },
    ]);
    // Accepted by default.
    expect(await rows()).toEqual([{ type: "mention", filtered: 0 }]);
    await setBots("filter");
    await t.post(robo, create(robo, note()));
    await t.post(robo, {
      "@context": AS,
      id: `${robo.uri}#follows/${nextId()}`,
      type: "Follow",
      actor: robo.uri,
      object: ALICE_URI,
    });
    expect(await rows()).toEqual([
      { type: "mention", filtered: 0 },
      { type: "mention", filtered: 1 },
      { type: "follow", filtered: 1 },
    ]);
    await setBots("drop");
    await t.post(robo, create(robo, note()));
    expect(await rows()).toHaveLength(3);
  });

  it("a direct note mentions its recipients and notifies them; a direct note to nobody local is not stored", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const direct = mastodonNote(bob, {
      to: [ALICE_URI],
      cc: [],
      tag: [{ type: "Mention", href: ALICE_URI, name: "@alice" }],
    });
    await t.post(bob, create(bob, direct));
    expect((await statusRow(t.store, direct.id))?.visibility).toBe("direct");
    expect(await notifications(t.store)).toEqual([{ account_id: ALICE, type: "mention" }]);
    // Tagging a local account it does not address relates it no more (Create#related_to_local_activity?).
    const stray = mastodonNote(bob, {
      to: [`${OTHER}/users/x`],
      cc: [],
      tag: [{ type: "Mention", href: ALICE_URI, name: "@alice" }],
    });
    await t.post(bob, create(bob, stray));
    // A public post of an account nobody here follows, addressed to nobody here, is not stored either.
    await t.post(bob, create(bob, mastodonNote(bob)));
    expect((await statuses(t.store)).map((s) => s.uri)).toEqual([direct.id]);
    expect(await notifications(t.store)).toEqual([{ account_id: ALICE, type: "mention" }]);
  });

  it("links a reply that arrived before its parent once the parent arrives, without fetching it", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    const parent = mastodonNote(bob);
    const reply = mastodonNote(bob, { inReplyTo: parent.id });
    await t.post(bob, create(bob, reply));
    expect(await statusRow(t.store, reply.id)).toMatchObject({ in_reply_to_uri: parent.id, in_reply_to_id: null });
    expect(t.web.fetched).not.toContain(parent.id);
    await t.post(bob, create(bob, parent));
    const parentRow = (await statusRow(t.store, parent.id))!;
    expect(await statusRow(t.store, reply.id)).toMatchObject({
      in_reply_to_id: parentRow.id,
      in_reply_to_account_id: bobId,
    });
    expect((await statusRow(t.store, parent.id))?.replies_count).toBe(1);
  });

  it("notifies followers who asked for posts, and stores a reply to a local status from anyone", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    await sql(t.store, "UPDATE follows SET notify = 1 WHERE account_id = ? AND target_account_id = ?", ALICE, bobId);
    await t.post(bob, create(bob, mastodonNote(bob)));
    expect(await notifications(t.store)).toEqual([{ account_id: ALICE, type: "status" }]);
    // A reply to a status never stored has no known partner: no post notification, as home leaves it out.
    const orphan = mastodonNote(bob, { inReplyTo: `${OTHER}/notes/unknown` });
    await t.post(bob, create(bob, orphan));
    expect(await statusRow(t.store, orphan.id)).toMatchObject({ in_reply_to_id: null, in_reply_to_account_id: null });
    expect(await notifications(t.store)).toEqual([{ account_id: ALICE, type: "status" }]);

    const local = await localStatus(t, { status: "hello", visibility: "public" }, "dave");
    const erin = await mastodonActor(t.web, "erin", { origin: OTHER, key: 3 });
    const reply = mastodonNote(erin, { inReplyTo: local.uri });
    await t.post(erin, create(erin, reply));
    expect(await statusRow(t.store, reply.id)).toMatchObject({
      in_reply_to_id: local.id,
      in_reply_to_account_id: DAVE,
    });
  });

  it("a private or direct reply to a local status, by an account nobody here follows and addressing nobody here, is not stored", async () => {
    const t = await setup();
    const local = await localStatus(t, { status: "hello", visibility: "public" }, "dave");
    const erin = await mastodonActor(t.web, "erin", { origin: OTHER, key: 3 });
    // Mastodon 4.5.21's related_to_local_activity? by visibility (create.rb:421-431): a reply to a local status counts
    // for a public or unlisted status alone.
    const privateReply = mastodonNote(erin, { inReplyTo: local.uri, to: [`${erin.uri}/followers`], cc: [] });
    const directReply = mastodonNote(erin, { inReplyTo: local.uri, to: [`${OTHER}/users/x`], cc: [] });
    for (const note of [privateReply, directReply]) {
      expect(await t.post(erin, create(erin, note))).toBe(202);
      expect(await statusRow(t.store, note.id)).toBeUndefined();
    }
    // The same reply, public, is stored: the rule reached the parent.
    const publicReply = mastodonNote(erin, { inReplyTo: local.uri });
    expect(await t.post(erin, create(erin, publicReply))).toBe(202);
    expect(await statusRow(t.store, publicReply.id)).toMatchObject({ in_reply_to_id: local.id, visibility: "public" });
  });

  it("fetches the object of a Create given by id only, from the actor’s origin only", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob);
    t.web.serve(note.id, { "@context": AS, ...note });
    expect(await t.post(bob, { ...create(bob, note), object: note.id })).toBe(202);
    expect(await statusRow(t.store, note.id)).toBeDefined();
    const foreign = `${OTHER}/notes/1`;
    t.web.serve(foreign, { "@context": AS, ...mastodonNote(bob), id: foreign });
    expect(await t.post(bob, { ...create(bob, note), id: `${bob.uri}#c2`, object: foreign })).toBe(202);
    expect(t.web.fetched).not.toContain(foreign);
  });
});

describe("ID-7: duplicate and reordered Create and Delete", () => {
  it("applies a duplicate Create once: one status, one mention notification", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const note = mastodonNote(bob, {
      to: [ALICE_URI],
      cc: [],
      tag: [{ type: "Mention", href: ALICE_URI, name: "@alice" }],
    });
    await t.post(bob, create(bob, note));
    await t.post(bob, create(bob, note));
    expect(await statuses(t.store)).toHaveLength(1);
    expect(await notifications(t.store)).toEqual([{ account_id: ALICE, type: "mention" }]);
  });

  it("keeps a Delete that arrived first, so the Create never applies; a replayed Create after a Delete neither", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const early = mastodonNote(bob);
    expect(await t.post(bob, remove(bob, early.id))).toBe(202);
    expect(await t.post(bob, create(bob, early))).toBe(202);
    const late = mastodonNote(bob);
    await t.post(bob, create(bob, late));
    await t.post(bob, remove(bob, late.id));
    await t.post(bob, create(bob, late));
    await t.post(bob, remove(bob, late.id));
    expect(await statuses(t.store)).toEqual([]);
  });

  it("a Delete of an unknown object of the actor’s origin is recorded; of another origin, nothing", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    await t.post(bob, remove(bob, `${bob.uri}/statuses/unknown`));
    await t.post(bob, remove(bob, `${OTHER}/notes/1`));
    expect(await sql(t.store, "SELECT target_uri FROM inbound_retractions")).toEqual([
      { target_uri: `${bob.uri}/statuses/unknown` },
    ]);
  });
});

describe("Update of a status (ID-6, ID-7, VIS-2)", () => {
  it("records the edit in the history, and ignores an Update that is not newer (reordering)", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const local = await localStatus(t, { status: "boost me", visibility: "public" }, "alice");
    const note = mastodonNote(bob);
    await t.post(bob, create(bob, note));
    const row = (await statusRow(t.store, note.id))!;
    // alice boosts it, so she hears of the edit.
    await t.request(`/api/v1/statuses/${row.id}/reblog`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.tokens.alice}` },
    });
    void local;
    const newer = update(bob, { ...note, content: "<p>edited</p>", summary: "cw" }, "2026-10-11T13:00:00Z");
    const older = update(bob, { ...note, content: "<p>older</p>" }, "2026-10-11T12:30:00Z");
    expect(await t.post(bob, newer)).toBe(202);
    expect(await t.post(bob, older)).toBe(202);
    expect(await t.post(bob, newer)).toBe(202);
    expect(await statusRow(t.store, note.id)).toMatchObject({
      content: "<p>edited</p>",
      spoiler_text: "cw",
      edited_at: "2026-10-11T13:00:00.000Z",
    });
    expect(
      await sql(
        t.store,
        "SELECT content, spoiler_text, created_at FROM status_edits WHERE status_id = ? ORDER BY id",
        row.id,
      ),
    ).toEqual([
      { content: note.content, spoiler_text: "", created_at: "2026-10-11T12:00:00.000Z" },
      { content: "<p>edited</p>", spoiler_text: "cw", created_at: "2026-10-11T13:00:00.000Z" },
    ]);
    expect(await notifications(t.store)).toContainEqual({ account_id: ALICE, type: "update" });
    const history = await t.api<unknown[]>(`/api/v1/statuses/${row.id}/history`);
    expect(history.body).toHaveLength(2);
  });

  it("creates an unknown recent status from its Update (Create and Update out of order), not an old one", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const recent = mastodonNote(bob);
    await t.post(bob, update(bob, recent, "2026-10-11T13:00:00Z"));
    const old = mastodonNote(bob, { published: "2026-10-01T00:00:00Z" });
    await t.post(bob, update(bob, old, "2026-10-11T13:00:00Z"));
    expect((await statuses(t.store)).map((s) => s.uri)).toEqual([recent.id]);
  });

  it("never widens a private audience: a mention added by an edit adds no recipient (VIS-2)", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob, { to: [`${bob.uri}/followers`], cc: [] });
    await t.post(bob, create(bob, note));
    const row = (await statusRow(t.store, note.id))!;
    expect(row.visibility).toBe("private");
    const edit = update(
      bob,
      {
        ...note,
        to: [PUBLIC],
        cc: [DAVE_URI],
        content: "<p>now @dave</p>",
        tag: [{ type: "Mention", href: DAVE_URI, name: "@dave" }],
      },
      "2026-10-11T13:00:00Z",
    );
    await t.post(bob, edit);
    expect(await statusRow(t.store, note.id)).toMatchObject({ visibility: "private", content: "<p>now @dave</p>" });
    expect(await sql(t.store, "SELECT * FROM status_mentions WHERE status_id = ?", row.id)).toEqual([]);
    expect((await t.api(`/api/v1/statuses/${row.id}`, "dave")).status).toBe(404);

    // A public status takes the new mention, as Mastodon does.
    const open = mastodonNote(bob);
    await t.post(bob, create(bob, open));
    await t.post(bob, update(bob, { ...open, tag: [{ type: "Mention", href: DAVE_URI }] }, "2026-10-11T13:00:00Z"));
    const openRow = (await statusRow(t.store, open.id))!;
    expect(
      await sql(t.store, "SELECT account_id, silent FROM status_mentions WHERE status_id = ?", openRow.id),
    ).toEqual([{ account_id: DAVE, silent: 0 }]);
  });

  it("shows a remote attachment's focus only once a focalPoint was sent, 0,0 included, and keeps it through an Update without one", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const image = (n: number, focalPoint?: unknown) => ({
      type: "Document",
      mediaType: "image/png",
      url: `${MASTODON}/system/media/focus-${n}.png`,
      width: 640,
      height: 480,
      ...(focalPoint === undefined ? {} : { focalPoint }),
    });
    const note = mastodonNote(bob, { attachment: [image(1), image(2, [0, 0])] });
    expect(await t.post(bob, create(bob, note))).toBe(202);
    const row = (await statusRow(t.store, note.id))!;
    const stored = () =>
      sql(
        t.store,
        "SELECT focus_x, focus_y, focus_given FROM media_attachments WHERE status_id = ? ORDER BY position",
        row.id,
      );
    const shown = async () => {
      const status = await t.api<{ media_attachments: { meta: { focus?: unknown } | null }[] }>(
        `/api/v1/statuses/${row.id}`,
      );
      return status.body.media_attachments.map((m) => m.meta?.focus);
    };
    // Mastodon's Create sets `focus: attachment_parser.focus`, and MediaAttachment#focus= keeps none for a missing one.
    expect(await stored()).toEqual([
      { focus_x: 0, focus_y: 0, focus_given: 0 },
      { focus_x: 0, focus_y: 0, focus_given: 1 },
    ]);
    expect(await shown()).toEqual([undefined, { x: 0, y: 0 }]);

    // An Update without a focalPoint keeps the focus each attachment shows (ProcessStatusUpdateService sets
    // `focus = nil`, which changes nothing).
    await t.post(bob, update(bob, { ...note, attachment: [image(1), image(2)] }, "2026-10-11T13:00:00Z"));
    expect(await stored()).toEqual([
      { focus_x: 0, focus_y: 0, focus_given: 0 },
      { focus_x: 0, focus_y: 0, focus_given: 1 },
    ]);
    expect(await shown()).toEqual([undefined, { x: 0, y: 0 }]);

    // One with a focalPoint sets it, on an attachment that showed none too.
    await t.post(
      bob,
      update(bob, { ...note, attachment: [image(1, [0, 0]), image(2, [0.5, -0.25])] }, "2026-10-11T14:00:00Z"),
    );
    expect(await stored()).toEqual([
      { focus_x: 0, focus_y: 0, focus_given: 1 },
      { focus_x: 0.5, focus_y: -0.25, focus_given: 1 },
    ]);
    expect(await shown()).toEqual([
      { x: 0, y: 0 },
      { x: 0.5, y: -0.25 },
    ]);

    // An Update without a focalPoint after a point that is not 0,0 keeps that point too.
    await t.post(bob, update(bob, { ...note, attachment: [image(1), image(2)] }, "2026-10-11T15:00:00Z"));
    expect(await stored()).toEqual([
      { focus_x: 0, focus_y: 0, focus_given: 1 },
      { focus_x: 0.5, focus_y: -0.25, focus_given: 1 },
    ]);
    expect(await shown()).toEqual([
      { x: 0, y: 0 },
      { x: 0.5, y: -0.25 },
    ]);

    // So does one whose focalPoint gives none: a blank string, or an entry Ruby's to_f cannot cast, on which Mastodon
    // fails the whole Update. The Update itself is applied.
    await t.post(
      bob,
      update(
        bob,
        { ...note, content: "<p>edited</p>", attachment: [image(1, ""), image(2, [true, 0])] },
        "2026-10-11T16:00:00Z",
      ),
    );
    expect(await statusRow(t.store, note.id)).toMatchObject({ content: "<p>edited</p>" });
    expect(await stored()).toEqual([
      { focus_x: 0, focus_y: 0, focus_given: 1 },
      { focus_x: 0.5, focus_y: -0.25, focus_given: 1 },
    ]);

    // One that casts, to 0,0 here, replaces it.
    await t.post(bob, update(bob, { ...note, attachment: [image(1), image(2, ["a", "b"])] }, "2026-10-11T17:00:00Z"));
    expect(await stored()).toEqual([
      { focus_x: 0, focus_y: 0, focus_given: 1 },
      { focus_x: 0, focus_y: 0, focus_given: 1 },
    ]);
    expect(await shown()).toEqual([
      { x: 0, y: 0 },
      { x: 0, y: 0 },
    ]);
  });

  // MediaAttachment#focus= (Mastodon 4.7.5) ignores a blank focalPoint, and casts an array's or a comma-split string's
  // elements with Ruby's to_f, unclamped; Kopje clamps each to -1..1 and reads what to_f cannot cast as none
  // (docs/mastodon-deviations.md, "Media"). `focus`: what Kopje reads, null for none. RAW_1E400 marks the array
  // [1e400, 0.5], spliced into the JSON text since JSON.stringify writes no number past the double range.
  const RAW_1E400 = "raw 1e400";
  it.each<{ focalPoint: unknown; focus: { x: number; y: number } | null }>(
    [
      { focalPoint: ["0", "0"], focus: { x: 0, y: 0 } },
      { focalPoint: [2, 0], focus: { x: 1, y: 0 } },
      { focalPoint: [-3, "-2"], focus: { x: -1, y: -1 } },
      { focalPoint: ["a", "b"], focus: { x: 0, y: 0 } },
      { focalPoint: ["  .5tail", "1e5"], focus: { x: 0.5, y: 1 } },
      // Mastodon stores a missing second coordinate as null.
      { focalPoint: [0.5], focus: { x: 0.5, y: 0 } },
      { focalPoint: "0.5,-0.25", focus: { x: 0.5, y: -0.25 } },
      { focalPoint: "0.5,", focus: { x: 0.5, y: 0 } },
      { focalPoint: "0.5", focus: { x: 0.5, y: 0 } },
      { focalPoint: "1.1foo,-2,-0.8", focus: { x: 1, y: -1 } },
      { focalPoint: [null, 0.5], focus: { x: 0, y: 0.5 } },
      { focalPoint: ["Infinity", "NaN"], focus: { x: 0, y: 0 } },
      { focalPoint: ["0x1A", 0], focus: { x: 0, y: 0 } },
      // Past the double range, as a string or a number: Mastodon stores Infinity, written as null.
      { focalPoint: ["1e400", 0], focus: { x: 0, y: 0 } },
      { focalPoint: RAW_1E400, focus: { x: 0, y: 0.5 } },
      // parseFloat stops at the underscore, where Ruby's to_f reads 0.15.
      { focalPoint: ["0.1_5", 0], focus: { x: 0.1, y: 0 } },
      // Entries past the second are not read; Mastodon casts them too, and fails on one it cannot cast.
      { focalPoint: [0, 0, true], focus: { x: 0, y: 0 } },
      // Ruby's to_f raises on these entries, and Mastodon fails the whole activity.
      { focalPoint: [true, 0], focus: null },
      { focalPoint: [0, false], focus: null },
      { focalPoint: [{}, 0], focus: null },
      { focalPoint: [[0.5], 0], focus: null },
      // Blank: Mastodon changes nothing.
      { focalPoint: undefined, focus: null },
      { focalPoint: null, focus: null },
      { focalPoint: false, focus: null },
      { focalPoint: "", focus: null },
      { focalPoint: " \u0085", focus: null },
      { focalPoint: [], focus: null },
      { focalPoint: {}, focus: null },
      // Neither an array nor a string: Mastodon fails the whole activity.
      { focalPoint: true, focus: null },
      { focalPoint: 5, focus: null },
      { focalPoint: { x: 0.5, y: 0.5 }, focus: null },
    ].map((row) => ({
      ...row,
      sent: row.focalPoint === RAW_1E400 ? "[1e400,0.5]" : (JSON.stringify(row.focalPoint) ?? "none"),
    })),
  )("reads a remote focalPoint of $sent as $focus, in a Create and in an Update", async ({ focalPoint, focus }) => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const image = (n: number, point: unknown) => ({
      type: "Document",
      mediaType: "image/png",
      url: `${MASTODON}/system/media/cast-${n}.png`,
      width: 640,
      height: 480,
      ...(point === undefined ? {} : { focalPoint: point }),
    });
    const body = (activity: unknown) => JSON.stringify(activity).replace(`"${RAW_1E400}"`, "[1e400,0.5]");
    const read = async (uri: string) => {
      const row = (await statusRow(t.store, uri))!;
      const status = await t.api<{ media_attachments: { meta: { focus?: unknown } | null }[] }>(
        `/api/v1/statuses/${row.id}`,
      );
      return {
        stored: await sql(
          t.store,
          "SELECT focus_x, focus_y, focus_given FROM media_attachments WHERE status_id = ?",
          row.id,
        ),
        shown: status.body.media_attachments.map((m) => m.meta?.focus),
      };
    };

    const created = mastodonNote(bob, { attachment: [image(1, focalPoint)] });
    expect(await t.post(bob, body(create(bob, created)))).toBe(202);
    expect(await read(created.id)).toEqual({
      stored: [
        focus === null
          ? { focus_x: 0, focus_y: 0, focus_given: 0 }
          : { focus_x: focus.x, focus_y: focus.y, focus_given: 1 },
      ],
      shown: [focus ?? undefined],
    });

    // An Update replaces the stored focus with what it reads, and keeps it when it reads none.
    const updated = mastodonNote(bob, { attachment: [image(2, [-0.75, 0.25])] });
    expect(await t.post(bob, create(bob, updated))).toBe(202);
    const edit = update(
      bob,
      { ...updated, content: "<p>edited</p>", attachment: [image(2, focalPoint)] },
      "2026-10-11T13:00:00Z",
    );
    expect(await t.post(bob, body(edit))).toBe(202);
    expect(await statusRow(t.store, updated.id)).toMatchObject({ content: "<p>edited</p>" });
    const kept = focus ?? { x: -0.75, y: 0.25 };
    expect(await read(updated.id)).toEqual({
      stored: [{ focus_x: kept.x, focus_y: kept.y, focus_given: 1 }],
      shown: [kept],
    });
  });

  it("reads an LD-signed Create's focalPoint in the shape it was sent, a string as a string", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const image = (n: number, focalPoint: unknown) => ({
      type: "Document",
      mediaType: "image/png",
      url: `${MASTODON}/system/media/signed-${n}.png`,
      width: 640,
      height: 480,
      focalPoint,
    });
    const note = mastodonNote(bob, { attachment: [image(1, "0.5,-0.25"), image(2, [null, 0.5])] });
    const signed = await mastodonSigned(create(bob, note, MASTODON_47_FORWARDED_CONTEXT), bob);
    expect(signed.signature).toBeDefined();
    expect(await t.post(bob, signed)).toBe(202);
    const row = (await statusRow(t.store, note.id))!;
    // Mastodon compacts such a body under its @list term, so that it reads ["0.5,-0.25"] as (0.5, null) and [0.5] (its
    // null dropped) as (0.5, null).
    expect(
      await sql(
        t.store,
        "SELECT focus_x, focus_y, focus_given FROM media_attachments WHERE status_id = ? ORDER BY position",
        row.id,
      ),
    ).toEqual([
      { focus_x: 0.5, focus_y: -0.25, focus_given: 1 },
      { focus_x: 0, focus_y: 0.5, focus_given: 1 },
    ]);
    const status = await t.api<{ media_attachments: { meta: { focus?: unknown } | null }[] }>(
      `/api/v1/statuses/${row.id}`,
    );
    expect(status.body.media_attachments.map((m) => m.meta?.focus)).toEqual([
      { x: 0.5, y: -0.25 },
      { x: 0, y: 0.5 },
    ]);
  });

  it("shows the focalPoint of a remote attachment sent without its sizes as its whole meta", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const video = (n: number) => ({
      type: "Document",
      mediaType: "video/mp4",
      url: `${MASTODON}/system/media/v-${n}.mp4`,
    });
    const note = mastodonNote(bob, { attachment: [video(1), { ...video(2), focalPoint: [0.25, 0.5] }] });
    expect(await t.post(bob, create(bob, note))).toBe(202);
    const row = (await statusRow(t.store, note.id))!;
    const status = await t.api<{ media_attachments: { meta: unknown }[] }>(`/api/v1/statuses/${row.id}`);
    // MediaAttachment#focus= writes the focus into whatever meta the file has, none here.
    expect(status.body.media_attachments.map((m) => m.meta)).toEqual([null, { focus: { x: 0.25, y: 0.5 } }]);
  });

  it("stores each declared fact on its own, whatever the type", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    // Each Document with the meta stored for it, by SQL: REST could hide a stored field.
    const cases: { document: Record<string, unknown>; type: string; meta: unknown }[] = [
      { document: { mediaType: "video/mp4", width: 640 }, type: "video", meta: { original: { width: 640 } } },
      { document: { mediaType: "video/mp4", height: 480 }, type: "video", meta: { original: { height: 480 } } },
      {
        document: { mediaType: "audio/mpeg", duration: "PT1500.5S" },
        type: "audio",
        meta: { original: { duration: 1500.5 } },
      },
      {
        document: { mediaType: "image/png", width: 640, height: 480, duration: "PT8.0S" },
        type: "image",
        meta: { original: { width: 640, height: 480, duration: 8 } },
      },
      // No mediaType: an unknown file (mediaType), its duration kept.
      { document: { mediaType: null, duration: "PT8.0S" }, type: "unknown", meta: { original: { duration: 8 } } },
      {
        document: { mediaType: "video/mp4", width: 1920, height: 1080, duration: "PT29.964S" },
        type: "video",
        meta: { original: { width: 1920, height: 1080, duration: 29.964 } },
      },
      { document: { mediaType: "video/mp4", duration: "PT0S" }, type: "video", meta: { original: { duration: 0 } } },
      {
        document: { mediaType: "audio/mpeg", duration: "P1D" },
        type: "audio",
        meta: { original: { duration: 86400 } },
      },
      // An unreadable fact is none, and the readable ones stay.
      {
        document: { mediaType: "video/mp4", width: 640, height: 0 },
        type: "video",
        meta: { original: { width: 640 } },
      },
      {
        document: { mediaType: "video/mp4", width: 640, height: 100_001 },
        type: "video",
        meta: { original: { width: 640 } },
      },
      {
        document: { mediaType: "video/mp4", width: 640, height: 640.5 },
        type: "video",
        meta: { original: { width: 640 } },
      },
      {
        document: { mediaType: "video/mp4", width: 640, height: "640" },
        type: "video",
        meta: { original: { width: 640 } },
      },
      {
        document: { mediaType: "video/mp4", width: 640, height: 480, duration: "PT1.5M" },
        type: "video",
        meta: { original: { width: 640, height: 480 } },
      },
      { document: { mediaType: "audio/mpeg", duration: "PT1.0e-05S" }, type: "audio", meta: null },
      { document: { mediaType: "video/mp4", duration: 8 }, type: "video", meta: null },
      { document: { mediaType: "video/mp4" }, type: "video", meta: null },
    ];
    const rows: unknown[] = [];
    for (let at = 0; at < cases.length; at += MAX_STATUS_MEDIA) {
      const chunk = cases.slice(at, at + MAX_STATUS_MEDIA);
      const note = mastodonNote(bob, {
        attachment: chunk.map(({ document }, n) => ({
          type: "Document",
          url: `${MASTODON}/system/media/facts-${at + n}`,
          ...document,
        })),
      });
      expect(await t.post(bob, create(bob, note))).toBe(202);
      const row = (await statusRow(t.store, note.id))!;
      const stored = await sql<{ type: string; meta: string | null }>(
        t.store,
        "SELECT type, meta FROM media_attachments WHERE status_id = ? ORDER BY position",
        row.id,
      );
      rows.push(...stored.map((m) => ({ type: m.type, meta: m.meta === null ? null : JSON.parse(m.meta) })));
    }
    expect(rows).toEqual(cases.map(({ type, meta }) => ({ type, meta })));
  });

  it("an explicit Update reassigns the declared facts; one not newer leaves them, and none records an edit", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const video = (facts: Record<string, unknown>, focalPoint?: unknown) => ({
      type: "Document",
      mediaType: "video/mp4",
      url: `${MASTODON}/system/media/reassigned.mp4`,
      ...facts,
      ...(focalPoint === undefined ? {} : { focalPoint }),
    });
    const note = mastodonNote(bob, {
      attachment: [video({ width: 1920, height: 1080, duration: "PT8.0S" }, [0.5, -0.25])],
    });
    expect(await t.post(bob, create(bob, note))).toBe(202);
    const row = (await statusRow(t.store, note.id))!;
    const state = async () => ({
      media: (
        await sql<{ meta: string | null; focus_x: number; focus_y: number; focus_given: number }>(
          t.store,
          "SELECT meta, focus_x, focus_y, focus_given FROM media_attachments WHERE status_id = ?",
          row.id,
        )
      ).map((m) => ({ ...m, meta: m.meta === null ? null : JSON.parse(m.meta) })),
      edits: (
        await sql<{ n: number }>(t.store, "SELECT count(*) AS n FROM status_edits WHERE status_id = ?", row.id)
      )[0]!.n,
    });
    const focus = { focus_x: 0.5, focus_y: -0.25, focus_given: 1 };
    const expected = (meta: unknown) => ({ media: [{ meta, ...focus }], edits: 0 });
    expect(await state()).toEqual(expected({ original: { width: 1920, height: 1080, duration: 8 } }));

    // Each newer version declares the facts anew, without a focalPoint, which keeps the focus.
    const edit = (facts: Record<string, unknown>, updated: string) =>
      update(bob, { ...note, attachment: [video(facts)] }, updated);
    expect(await t.post(bob, edit({ width: 1920, height: 1080, duration: "PT10.0S" }, "2026-10-11T13:00:00Z"))).toBe(
      202,
    );
    expect(await state()).toEqual(expected({ original: { width: 1920, height: 1080, duration: 10 } }));
    expect(await t.post(bob, edit({ width: 1920, height: 1080 }, "2026-10-11T14:00:00Z"))).toBe(202);
    expect(await state()).toEqual(expected({ original: { width: 1920, height: 1080 } }));
    expect(await t.post(bob, edit({ width: 1920 }, "2026-10-11T14:30:00Z"))).toBe(202);
    expect(await state()).toEqual(expected({ original: { width: 1920 } }));
    expect(await t.post(bob, edit({}, "2026-10-11T15:00:00Z"))).toBe(202);
    expect(await state()).toEqual(expected(null));

    // The same version again (its own activity id), and an older one: the media stay as they are.
    const same = edit({ width: 1920, height: 1080, duration: "PT5.0S" }, "2026-10-11T15:00:00Z");
    expect(await t.post(bob, { ...same, id: `${same.id}-again` })).toBe(202);
    expect(await state()).toEqual(expected(null));
    expect(await t.post(bob, edit({ width: 1920, height: 1080, duration: "PT9.0S" }, "2026-10-11T12:30:00Z"))).toBe(
      202,
    );
    expect(await state()).toEqual(expected(null));
  });

  it("shows a remote row with a file of its own (an import's) as a local one, before and after a newer Update", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const image = (n: number, facts: Record<string, unknown>) => ({
      type: "Document",
      mediaType: "image/png",
      url: `${MASTODON}/system/media/imported-${n}.png`,
      ...facts,
    });
    const facts = { width: 640, height: 480, duration: "PT8.0S" };
    const note = mastodonNote(bob, { attachment: [image(1, facts), image(2, facts)] });
    expect(await t.post(bob, create(bob, note))).toBe(202);
    const row = (await statusRow(t.store, note.id))!;
    // As only a dump import makes one: the first row holds a file token.
    await sql(
      t.store,
      "UPDATE media_attachments SET file_token = ? WHERE status_id = ? AND position = 0",
      `token-${"0".repeat(17)}-remote0123456789abc`,
      row.id,
    );
    const [tokened, tokenless] = (
      await sql<{ id: string }>(
        t.store,
        "SELECT id FROM media_attachments WHERE status_id = ? ORDER BY position",
        row.id,
      )
    ).map((m) => m.id);
    const shown = async () => {
      const status = await t.api<{ media_attachments: { id: string; meta: unknown }[] }>(`/api/v1/statuses/${row.id}`);
      return Object.fromEntries(status.body.media_attachments.map((m) => [m.id, m.meta]));
    };
    const edges = { width: 640, height: 480, size: "640x480", aspect: 640 / 480 };
    const before = await shown();
    expect([before[tokened!], before[tokenless!]]).toEqual([
      { original: edges },
      { original: { ...edges, duration: 8 } },
    ]);

    // A newer version without the duration: the tokenless row drops it, and the tokened one, which the Update neither
    // matches nor removes, still shows none.
    const edit = update(
      bob,
      { ...note, attachment: [image(1, { width: 640, height: 480 }), image(2, { width: 640, height: 480 })] },
      "2026-10-11T13:00:00Z",
    );
    expect(await t.post(bob, edit)).toBe(202);
    const after = await shown();
    expect([after[tokened!], after[tokenless!]]).toEqual([{ original: edges }, { original: edges }]);
  });

  it("ID-6: another actor of the same origin cannot update a status; nobody remote updates a local one (ID-3)", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const carol = await mastodonActor(t.web, "carol", { key: 2 });
    await followed(t, bob);
    await followed(t, carol);
    const note = mastodonNote(bob);
    await t.post(bob, create(bob, note));
    const forged = update(carol, { ...note, content: "<p>pwned</p>" }, "2026-10-11T13:00:00Z");
    expect(await t.post(carol, forged)).toBe(202);
    const asCarol = update(
      carol,
      { ...note, attributedTo: carol.uri, content: "<p>pwned</p>" },
      "2026-10-11T13:00:00Z",
    );
    expect(await t.post(carol, asCarol)).toBe(202);
    expect((await statusRow(t.store, note.id))?.content).toBe(note.content);

    const local = await localStatus(t, { status: "mine", visibility: "public" });
    const localUpdate = update(bob, { ...note, id: local.uri, content: "<p>pwned</p>" }, "2026-10-11T13:00:00Z");
    expect(await t.post(bob, localUpdate)).toBe(202);
    expect((await sql(t.store, "SELECT content, edited_at FROM statuses WHERE id = ?", local.id))[0]).toEqual({
      content: "<p>mine</p>",
      edited_at: null,
    });
    expect(await sql(t.store, "SELECT * FROM status_edits")).toEqual([]);
  });
});

describe("a mention a remote Create tags but does not address (the limited accounts condition, VIS-23)", () => {
  // bob tags alice in a public status, leaving her out of to and cc, as a Mastodon 4.6 server does for a recipient of
  // an account it limits (ActivityPub::TagManager#to and #cc).
  const tagging = (bob: TestActor, extra: Record<string, unknown> = {}) =>
    mastodonNote(bob, {
      content: '<p><a href="https://kopje.test/@alice" class="u-url mention">@alice</a> hi</p>',
      tag: [{ type: "Mention", href: ALICE_URI, name: "@alice" }],
      ...extra,
    });
  const mentions = (t: Setup) =>
    sql<{ account_id: string; filtered: number }>(
      t.store,
      "SELECT account_id, filtered FROM notifications WHERE type = 'mention' ORDER BY id",
    );
  const setPolicy = async (t: Setup, as: "alice" | "dave", policy: Record<string, string>) => {
    const response = await t.request("/api/v2/notifications/policy", {
      method: "PUT",
      headers: { authorization: `Bearer ${t.tokens[as]}`, "content-type": "application/json" },
      body: JSON.stringify(policy),
    });
    expect(response.status).toBe(200);
  };
  // dave follows bob, which relates bob's public statuses to this instance; alice does not.
  async function world() {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob, DAVE);
    return { t, bob, bobId };
  }
  // The runs of the policy statement (notify's, notificationPolicySql) among the statements of `fn`.
  const policyRuns = (t: Setup, fn: (db: Db) => unknown) =>
    runInDurableObject(t.store, (_instance, state) => {
      let runs = 0;
      const counting = observedSql(state.storage.sql, (_rows, query) => {
        runs += query.includes("main.notification_permissions") ? 1 : 0;
      });
      fn(new Db(counting));
      return runs;
    });

  it("filters a tagged, unaddressed mention by default and opens a request", async () => {
    const { t, bob, bobId } = await world();
    const note = tagging(bob);
    expect(await t.post(bob, create(bob, note))).toBe(202);
    const row = (await statusRow(t.store, note.id))!;
    expect(await mentions(t)).toEqual([{ account_id: ALICE, filtered: 1 }]);
    expect(await sql(t.store, "SELECT account_id, silent FROM status_mentions WHERE status_id = ?", row.id)).toEqual([
      { account_id: ALICE, silent: 0 },
    ]);
    const requests = await t.api<{ account: { id: string }; notifications_count: string }[]>(
      "/api/v1/notifications/requests",
    );
    expect(requests.body.map((r) => [r.account.id, r.notifications_count])).toEqual([[bobId, "1"]]);
    // A mention, not a silent one: alice sees the status (R2), and the notification when she asks for filtered ones.
    expect((await t.api(`/api/v1/statuses/${row.id}`)).status).toBe(200);
    const listed = await t.api<{ type: string; status: { id: string } }[]>(
      "/api/v1/notifications?include_filtered=true",
    );
    expect(listed.body.map((n) => [n.type, n.status.id])).toEqual([["mention", row.id]]);
    expect((await t.api<unknown[]>("/api/v1/notifications")).body).toEqual([]);
  });

  it("shows it under accept for limited accounts, drops it under drop, and shows it once alice follows bob", async () => {
    const { t, bob, bobId } = await world();
    await setPolicy(t, "alice", { for_limited_accounts: "drop" });
    await t.post(bob, create(bob, tagging(bob)));
    expect(await mentions(t)).toEqual([]);
    await setPolicy(t, "alice", { for_limited_accounts: "accept" });
    await t.post(bob, create(bob, tagging(bob)));
    expect(await mentions(t)).toEqual([{ account_id: ALICE, filtered: 0 }]);
    // Following the author lets it through whatever the choice, as every condition of that group.
    await sql(
      t.store,
      "INSERT INTO follows (account_id, target_account_id, state) VALUES (?, ?, 'accepted')",
      ALICE,
      bobId,
    );
    for (const choice of ["drop", "filter"]) {
      await setPolicy(t, "alice", { for_limited_accounts: choice });
      await t.post(bob, create(bob, tagging(bob)));
      expect((await mentions(t)).at(-1), choice).toEqual({ account_id: ALICE, filtered: 0 });
    }
    expect(await mentions(t)).toHaveLength(3);
  });

  it("is not limited when it arrives at alice's own inbox", async () => {
    const { t, bob } = await world();
    expect(await t.post(bob, create(bob, tagging(bob)), { path: "/ap/users/alice/inbox" })).toBe(202);
    expect(await mentions(t)).toEqual([{ account_id: ALICE, filtered: 0 }]);
  });

  it("is not limited when it addresses alice in cc", async () => {
    const { t, bob } = await world();
    await t.post(bob, create(bob, tagging(bob, { cc: [`${bob.uri}/followers`, ALICE_URI] })));
    expect(await mentions(t)).toEqual([{ account_id: ALICE, filtered: 0 }]);
  });

  it("is limited for the tagged account, not for the owner of the inbox it came to", async () => {
    // No follower here: the delivery to dave's inbox relates the status.
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const note = tagging(bob, {
      tag: [
        { type: "Mention", href: ALICE_URI, name: "@alice" },
        { type: "Mention", href: DAVE_URI, name: "@dave" },
      ],
    });
    expect(await t.post(bob, create(bob, note), { path: "/ap/users/dave/inbox" })).toBe(202);
    expect(await mentions(t)).toEqual([
      { account_id: ALICE, filtered: 1 },
      { account_id: DAVE, filtered: 0 },
    ]);
  });

  it("notifies no remote account", async () => {
    const { t, bob, bobId } = await world();
    const remote = `${OTHER}/users/x`;
    await sql(
      t.store,
      "INSERT INTO accounts (id, uri, username, domain) VALUES ('900000000000000001', ?, 'x', 'other.example')",
      remote,
    );
    const note = tagging(bob, {
      tag: [
        { type: "Mention", href: ALICE_URI, name: "@alice" },
        { type: "Mention", href: remote, name: "@x@other.example" },
      ],
    });
    const input = parseRemoteStatus(note)!;
    const author = { id: bobId, uri: bob.uri };
    const runs = await policyRuns(t, (db) =>
      storeRemoteStatus(db, author, input, { now: NOW, origin: LOCAL, deliveredTo: null, fetched: false }),
    );
    const row = (await statusRow(t.store, note.id))!;
    expect(
      await sql(
        t.store,
        "SELECT account_id FROM status_mentions WHERE status_id = ? AND silent = 0 ORDER BY account_id",
        row.id,
      ),
    ).toEqual([{ account_id: ALICE }, { account_id: "900000000000000001" }]);
    // alice's notification alone, its policy read once: no policy read for the remote account.
    expect([runs, await mentions(t)]).toEqual([1, [{ account_id: ALICE, filtered: 1 }]]);
  });

  it("an edit notifies a newly tagged account as an ordinary mention, and nobody it notified already", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const bobId = await followed(t, bob);
    const note = mastodonNote(bob);
    await t.post(bob, create(bob, note));
    // The edit tags dave, who does not follow bob, and leaves him out of to and cc.
    const tagged = {
      ...note,
      content: '<p>now <a href="https://kopje.test/@dave" class="u-url mention">@dave</a></p>',
      tag: [{ type: "Mention", href: DAVE_URI, name: "@dave" }],
    };
    const author = { id: bobId, uri: bob.uri };
    const ctx = { now: NOW, storeNow: NOW, origin: LOCAL, deliveredTo: null, fetched: false };
    const edit = (updated: string) => (db: Db) =>
      updateRemoteStatus(db, author, parseRemoteStatus({ ...tagged, updated })!, ctx);
    expect(await policyRuns(t, edit("2026-10-11T13:00:00Z"))).toBe(1);
    expect(await mentions(t)).toEqual([{ account_id: DAVE, filtered: 0 }]);
    // A later version with the same text is not significant: no update fan-out, so no notify and no policy read.
    expect(await policyRuns(t, edit("2026-10-11T14:00:00Z"))).toBe(0);
    expect(await mentions(t)).toEqual([{ account_id: DAVE, filtered: 0 }]);
    // The later edit was taken (its version recorded).
    expect(await sql(t.store, "SELECT remote_version FROM statuses WHERE uri = ?", note.id)).toEqual([
      { remote_version: "2026-10-11T14:00:00.000Z" },
    ]);
  });
});

describe("hashtags a hashtag timeline lists (status_tags.public)", () => {
  it("marks the hashtags of a public status only, on Create and on Update", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const tag = (name: string) => ({ type: "Hashtag", name: `#${name}` });
    const open = mastodonNote(bob, { tag: [tag("cats")] });
    const unlisted = mastodonNote(bob, { to: [`${bob.uri}/followers`], cc: [PUBLIC], tag: [tag("cats")] });
    const followers = mastodonNote(bob, { to: [`${bob.uri}/followers`], cc: [], tag: [tag("cats")] });
    for (const note of [open, unlisted, followers]) {
      expect(await t.post(bob, create(bob, note))).toBe(202);
    }
    const rows = async () =>
      sql(
        t.store,
        `SELECT s.uri, s.visibility, t.name, t.public FROM status_tags t JOIN statuses s ON s.id = t.status_id
				ORDER BY s.uri, t.name`,
      );
    const expected = (names: string[]) =>
      [
        { uri: open.id, visibility: "public", public: 1 },
        { uri: unlisted.id, visibility: "unlisted", public: 0 },
        { uri: followers.id, visibility: "private", public: 0 },
      ]
        .flatMap((row) => names.map((name) => ({ ...row, name })))
        .toSorted((a, b) => (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : a.name < b.name ? -1 : 1));
    expect(await rows()).toEqual(expected(["cats"]));

    // An Update rewrites the hashtags; the status keeps its visibility, so its hashtags keep the mark.
    for (const note of [open, unlisted, followers]) {
      const edited = { ...note, tag: [tag("cats"), tag("dogs")] };
      expect(await t.post(bob, update(bob, edited, "2026-10-11T13:00:00Z"))).toBe(202);
    }
    expect(await rows()).toEqual(expected(["cats", "dogs"]));
  });
});

describe("mentions home's mentions stream reads (status_mentions.requires_mention, author_id)", () => {
  it("marks the mentions of direct and limited statuses only, with their author, however they are written", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const neko = await misskeyActor(t.web, "9abcdefghi", "neko");
    const mention = (uri: string, name: string) => ({ type: "Mention", href: uri, name });
    // Remote Creates: public with a mention, direct to alice, followers-only addressing dave, and a Misskey specified
    // note (limited) to alice, delivered again to dave's personal inbox (a silent recipient added).
    const open = mastodonNote(bob, { cc: [`${bob.uri}/followers`, ALICE_URI], tag: [mention(ALICE_URI, "@alice")] });
    const direct = mastodonNote(bob, { to: [ALICE_URI], cc: [], tag: [mention(ALICE_URI, "@alice")] });
    const followers = mastodonNote(bob, { to: [`${bob.uri}/followers`], cc: [DAVE_URI] });
    for (const note of [open, direct, followers]) {
      expect(await t.post(bob, create(bob, note))).toBe(202);
    }
    const specified = misskeyNote(neko, { to: [ALICE_URI], cc: [], _misskey_quote: undefined, quoteUrl: undefined });
    expect(await t.post(neko, create(neko, specified, MISSKEY_CONTEXT))).toBe(202);
    expect(await t.post(neko, create(neko, specified, MISSKEY_CONTEXT), { path: "/ap/users/dave/inbox" })).toBe(202);
    // A remote Update that mentions dave as well.
    const edited = { ...open, tag: [mention(ALICE_URI, "@alice"), mention(DAVE_URI, "@dave")] };
    expect(await t.post(bob, update(bob, edited, "2026-10-11T13:00:00Z"))).toBe(202);
    // A boost addressed to alice.
    const local = await localStatus(t, { status: "public post", visibility: "public" }, "dave");
    expect(await t.post(bob, announce(bob, local.uri, { to: [`${bob.uri}/followers`], cc: [ALICE_URI] }))).toBe(202);
    // Local posts: public and direct, each mentioning dave.
    await localStatus(t, { status: "@dave hello", visibility: "public" });
    await localStatus(t, { status: "@dave psst", visibility: "direct" });

    const rows = await sql(
      t.store,
      `SELECT s.visibility, m.requires_mention, m.author_id IS s.account_id AS by_author
			FROM status_mentions m JOIN statuses s ON s.id = m.status_id ORDER BY s.visibility, m.requires_mention`,
    );
    // Every kind of write was made, and each row is marked exactly when its status needs a mention to be seen.
    expect(new Set(rows.map((row) => row.visibility))).toEqual(new Set(["public", "private", "direct", "limited"]));
    expect(
      rows.filter(
        (row) => row.requires_mention !== (row.visibility === "direct" || row.visibility === "limited" ? 1 : 0),
      ),
    ).toEqual([]);
    expect(rows.filter((row) => row.requires_mention === 1)).toHaveLength(4);
    // Each names its status's author.
    expect(rows.filter((row) => row.by_author !== 1)).toEqual([]);
  });
});

describe("Delete of a status (ID-6, RES-6)", () => {
  it("deletes the author’s status with its children, and nothing of anyone else’s (ID-6, ID-3)", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const carol = await mastodonActor(t.web, "carol", { key: 2 });
    await followed(t, bob);
    await followed(t, carol);
    const note = mastodonNote(bob, {
      cc: [`${bob.uri}/followers`, ALICE_URI],
      tag: [
        { type: "Mention", href: ALICE_URI },
        { type: "Hashtag", name: "#x" },
      ],
      attachment: [{ type: "Document", mediaType: "image/png", url: `${MASTODON}/m.png` }],
    });
    await t.post(bob, create(bob, note));
    const local = await localStatus(t, { status: "mine", visibility: "public" });

    expect(await t.post(carol, remove(carol, note.id))).toBe(202);
    expect(await t.post(bob, remove(bob, local.uri))).toBe(202);
    expect((await statuses(t.store)).map((s) => s.uri).toSorted()).toEqual([local.uri, note.id].toSorted());
    // A refused Delete records no retraction (ID-7).
    expect(await sql(t.store, "SELECT * FROM inbound_retractions")).toEqual([]);

    expect(await t.post(bob, remove(bob, note.id))).toBe(202);
    expect((await statuses(t.store)).map((s) => s.uri)).toEqual([local.uri]);
    for (const table of ["status_mentions", "status_tags", "media_attachments", "notifications"]) {
      expect(await sql(t.store, `SELECT * FROM ${table}`), table).toEqual([]);
    }
  });

  it("deletes a status with many children in bounded batches, hidden at once and finished on the Queue", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const names = ["cats", ...Array.from({ length: 19 }, (_, i) => `t${i}`)];
    const note = mastodonNote(bob, { tag: names.map((name) => ({ type: "Hashtag", name: `#${name}` })) });
    await t.post(bob, create(bob, note));
    const row = (await statusRow(t.store, note.id))!;
    const boosts = PURGE_BATCH + 50;
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
			INSERT INTO accounts (id, uri, username, domain) SELECT printf('4%017d', i), 'https://many.example/u/' || i, 'u' || i,
				'many.example' FROM n`,
      boosts,
    );
    await sql(
      t.store,
      `INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, published_at)
			SELECT printf('5%017d', CAST(substr(id, 2) AS INTEGER)), 'https://many.example/b/' || id, id, ?, 'public',
				'2026-10-11T13:00:00.000Z' FROM accounts WHERE domain = 'many.example'`,
      row.id,
    );
    expect(await t.post(bob, remove(bob, note.id))).toBe(202);
    const hidden = (await statusRow(t.store, note.id))!;
    expect(hidden).toMatchObject({ visibility: "direct", content: "" });
    expect((await t.api(`/api/v1/statuses/${row.id}`)).status).toBe(404);
    expect(t.queue.pending.map((m) => m.body)).toContainEqual({ kind: "inbound-jobs" });
    // Its hashtags leave the tag reads with it, the ones a later batch removes included.
    const marks = await sql<{ public: number; n: number }>(
      t.store,
      "SELECT public, count(*) AS n FROM status_tags WHERE status_id = ? GROUP BY public",
      row.id,
    );
    expect(marks).toEqual([{ public: 0, n: expect.any(Number) }]);

    const deps = inboxDeps(() => t.store, t.web.loader);
    const env = { ...t.env, MAINTENANCE: "off" } as Env;
    await t.queue.deliver((batch) => handleQueue(batch, env, deps));
    await t.queue.deliver((batch) => handleQueue(batch, env, deps));
    expect(await statuses(t.store)).toEqual([]);
    expect(await sql(t.store, "SELECT done_at IS NOT NULL AS done FROM inbound_jobs WHERE kind = 'delete'")).toEqual([
      { done: 1 },
    ]);
  });

  it("takes the hashtags of statuses still being deleted out of tag reads at once (RES-7)", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    // Each with more hashtags than a batch has rows left once the boosts it removes are counted; the one read sorts
    // last, so a batch's removal of hashtags reaches it last.
    const tags = [...Array.from({ length: 19 }, (_, i) => `t${i}`), "zebra"].map((name) => ({
      type: "Hashtag",
      name: `#${name}`,
    }));
    const notes = Array.from({ length: 20 }, () => mastodonNote(bob, { tag: tags }));
    for (const note of notes) {
      await t.post(bob, create(bob, note));
    }
    // Each with more boosts than a batch removes, so every deletion is still pending after its Delete.
    await sql(
      t.store,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
			INSERT INTO accounts (id, uri, username, domain) SELECT printf('4%017d', i), 'https://many.example/u/' || i, 'u' || i,
				'many.example' FROM n`,
      PURGE_BATCH + 10,
    );
    await sql(
      t.store,
      `INSERT INTO statuses (id, uri, account_id, reblog_of_id, visibility, published_at)
			SELECT printf('5%04d%013d', o.rowid % 10000, CAST(substr(a.id, 2) AS INTEGER)), o.uri || '/b/' || a.id, a.id, o.id,
				'public', '2026-10-11T13:00:00.000Z'
			FROM statuses o CROSS JOIN accounts a WHERE o.reblog_of_id IS NULL AND a.domain = 'many.example'`,
    );
    const reads = async () => ({
      timeline: await rowsRead({ store: t.store }, tagTimeline, {
        credential: null,
        now: NOW,
        page: { limit: 20 },
        local: false,
        remote: false,
        onlyMedia: false,
        present: { origin: "https://kopje.test" },
        tag: "zebra",
        any: [],
        all: [],
        none: [],
      }),
      history: await rowsRead({ store: t.store }, getTag, {
        credential: null,
        name: "zebra",
        now: Date.parse("2026-10-11T18:00:00.000Z"),
        present: { origin: "https://kopje.test" },
      }),
    });
    for (const note of notes) {
      expect(await t.post(bob, remove(bob, note.id))).toBe(202);
    }
    expect(await sql(t.store, "SELECT count(*) AS n FROM statuses WHERE reblog_of_id IS NULL")).toEqual([{ n: 20 }]);
    expect(
      await sql(t.store, "SELECT public, count(*) AS n FROM status_tags WHERE name = 'zebra' GROUP BY public"),
    ).toEqual([{ public: 0, n: 20 }]);
    const pending = await reads();

    const deps = inboxDeps(() => t.store, t.web.loader);
    const env = { ...t.env, MAINTENANCE: "off" } as Env;
    for (let round = 0; round < 50 && (await statuses(t.store)).length > 0; round++) {
      await t.queue.deliver((batch) => handleQueue(batch, env, deps));
    }
    expect(await statuses(t.store)).toEqual([]);
    const finished = await reads();
    expect(pending.timeline).toBeLessThanOrEqual(finished.timeline + 5);
    expect(pending.history).toBeLessThanOrEqual(finished.history + 5);
  }, 60_000);
});

describe("Like and reactions (Mastodon and Misskey)", () => {
  it("stores a Like of a local status as a favourite, once, and notifies the author; Undo removes it", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const local = await localStatus(t, { status: "like me", visibility: "public" });
    const liked = like(bob, local.uri);
    expect(await t.post(bob, liked)).toBe(202);
    expect(await t.post(bob, liked)).toBe(202);
    const bobId = (await accountId(t.store, bob.uri))!;
    expect(await sql(t.store, "SELECT account_id, uri FROM favourites")).toEqual([{ account_id: bobId, uri: null }]);
    expect(await sql(t.store, "SELECT uri FROM favourite_likes")).toEqual([{ uri: liked.id }]);
    expect((await statusRow(t.store, local.uri))?.favourites_count).toBe(1);
    expect(await notifications(t.store)).toEqual([{ account_id: ALICE, type: "favourite" }]);

    expect(await t.post(bob, undo(bob, { id: liked.id, type: "Like", actor: bob.uri, object: local.uri }))).toBe(202);
    expect(await sql(t.store, "SELECT * FROM favourites")).toEqual([]);
    expect(await notifications(t.store)).toEqual([]);
    expect((await statusRow(t.store, local.uri))?.favourites_count).toBe(0);
    // A replay of the undone Like does not restore it (ID-7).
    expect(await t.post(bob, liked)).toBe(202);
    expect(await sql(t.store, "SELECT * FROM favourites")).toEqual([]);
  });

  it("receives Misskey reactions and EmojiReact as favourites, without the emoji", async () => {
    const t = await setup();
    const neko = await misskeyActor(t.web, "9abcdefghi", "neko");
    const bob = await mastodonActor(t.web, "bob");
    const local = await localStatus(t, { status: "react to me", visibility: "public" });
    const reaction = {
      ...like(neko, local.uri),
      "@context": MISSKEY_CONTEXT,
      content: ":blobcat:",
      _misskey_reaction: ":blobcat:",
      tag: [
        {
          id: `${MISSKEY}/emojis/blobcat`,
          type: "Emoji",
          name: ":blobcat:",
          icon: { type: "Image", url: `${MISSKEY}/e/b.png` },
        },
      ],
    };
    expect(await t.post(neko, reaction)).toBe(202);
    const emojiReact = { ...like(bob, local.uri), type: "EmojiReact", content: "🍮" };
    expect(await t.post(bob, emojiReact)).toBe(202);
    expect((await statusRow(t.store, local.uri))?.favourites_count).toBe(2);
    expect(await sql(t.store, "SELECT uri FROM favourite_likes ORDER BY id")).toEqual([
      { uri: reaction.id },
      { uri: emojiReact.id },
    ]);
    // Misskey undoes a reaction by the Like's id.
    expect(await t.post(neko, undo(neko, reaction.id))).toBe(202);
    expect(await sql(t.store, "SELECT uri FROM favourite_likes")).toEqual([{ uri: emojiReact.id }]);
    expect((await statusRow(t.store, local.uri))?.favourites_count).toBe(1);
  });

  it("ID-6, ID-7: keeps an Undo that arrived before its Like, and ignores Likes of remote, unknown or hidden statuses (VIS-1)", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const local = await localStatus(t, { status: "early", visibility: "public" });
    const early = like(bob, local.uri);
    await t.post(bob, undo(bob, { id: early.id, type: "Like", actor: bob.uri, object: local.uri }));
    await t.post(bob, early);
    // VIS-1: a private status the actor may not see.
    const secret = await localStatus(t, { status: "followers only", visibility: "private" });
    await t.post(bob, like(bob, secret.uri));
    await t.post(bob, like(bob, `${LOCAL}/ap/o/unknown`));
    const carol = await mastodonActor(t.web, "carol", { key: 2 });
    await followed(t, carol);
    const remote = mastodonNote(carol);
    await t.post(carol, create(carol, remote));
    await t.post(bob, like(bob, remote.id));
    expect(await sql(t.store, "SELECT * FROM favourites")).toEqual([]);
    expect(await notifications(t.store)).toEqual([]);
  });

  it("VIS-13, VIS-15: ignores a Like by an actor the author blocks or whose domain the author blocks", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const carol = await mastodonActor(t.web, "carol", { key: 2 });
    const erin = await mastodonActor(t.web, "erin", { origin: OTHER, key: 3 });
    const local = await localStatus(t, { status: "not for them", visibility: "unlisted" });
    // Bob's first activity stores his account, for alice to block.
    await t.post(bob, like(bob, `${LOCAL}/ap/o/unknown`));
    await block(t.store, ALICE, (await accountId(t.store, bob.uri))!);
    await domainBlock(t.store, ALICE, new URL(carol.uri).host);
    for (const actor of [bob, carol]) {
      expect(await t.post(actor, like(actor, local.uri))).toBe(202);
    }
    expect(await sql(t.store, "SELECT * FROM favourites")).toEqual([]);
    expect((await statusRow(t.store, local.uri))?.favourites_count).toBe(0);
    // An actor on another domain still may.
    expect(await t.post(erin, like(erin, local.uri))).toBe(202);
    const erinId = (await accountId(t.store, erin.uri))!;
    expect(await sql(t.store, "SELECT account_id FROM favourites")).toEqual([{ account_id: erinId }]);
    expect(await notifications(t.store)).toEqual([{ account_id: ALICE, type: "favourite" }]);
  });
});

describe("Announce (VIS-6, NET-4)", () => {
  it("stores a boost of a local status and notifies its author; Undo and Delete of the Announce remove it", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const local = await localStatus(t, { status: "boost me", visibility: "public" });
    const boost = announce(bob, local.uri);
    expect(await t.post(bob, boost)).toBe(202);
    expect(await t.post(bob, boost)).toBe(202);
    const bobId = (await accountId(t.store, bob.uri))!;
    // The boost's id comes from its published time, which is before the local status's.
    expect(await statuses(t.store)).toEqual([
      { uri: boost.id, visibility: "public", reblog_of_id: local.id },
      { uri: local.uri, visibility: "public", reblog_of_id: null },
    ]);
    expect((await statusRow(t.store, local.uri))?.reblogs_count).toBe(1);
    expect(await notifications(t.store)).toEqual([{ account_id: ALICE, type: "reblog" }]);
    const by = await t.api<{ id: string }[]>(`/api/v1/statuses/${local.id}/reblogged_by`);
    expect(by.body.map((a) => a.id)).toEqual([bobId]);

    await t.post(bob, undo(bob, { id: boost.id, type: "Announce", actor: bob.uri, object: local.uri }));
    expect((await statuses(t.store)).map((s) => s.uri)).toEqual([local.uri]);
    expect(await notifications(t.store)).toEqual([]);
    expect(await t.post(bob, boost)).toBe(202);
    expect((await statuses(t.store)).map((s) => s.uri)).toEqual([local.uri]);

    const again = announce(bob, local.uri);
    await t.post(bob, again);
    await t.post(bob, remove(bob, again.id));
    expect((await statuses(t.store)).map((s) => s.uri)).toEqual([local.uri]);
    expect((await statusRow(t.store, local.uri))?.reblogs_count).toBe(0);
  });

  it("fetches an unknown original within the budget, signed by the instance actor (NET-4), with its author", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const erin = await mastodonActor(t.web, "erin", { origin: OTHER, key: 3 });
    const original = mastodonNote(erin);
    t.web.serve(original.id, { "@context": AS, ...original });
    t.web.fetched.length = 0;
    t.web.signers.length = 0;
    const boost = announce(bob, original.id);
    expect(await t.post(bob, boost)).toBe(202);
    // erin's handle is confirmed by WebFinger, unsigned (federation/resolve.ts confirmHandle).
    expect(t.web.fetched).toEqual([original.id, erin.uri, webfingerUrl("erin", "other.example")]);
    expect(t.web.signers).toEqual([`${LOCAL}/actor#main-key`, `${LOCAL}/actor#main-key`, "unsigned"]);
    const originalRow = (await statusRow(t.store, original.id))!;
    expect(await statuses(t.store)).toEqual([
      { uri: original.id, visibility: "public", reblog_of_id: null },
      { uri: boost.id, visibility: "public", reblog_of_id: originalRow.id },
    ]);
    const home = await t.api<{ reblog: { uri: string } | null }[]>("/api/v1/timelines/home");
    expect(home.body.map((s) => s.reblog?.uri)).toEqual([original.id]);
    // A boost of a local follower's personal inbox is fetched with that follower's key.
    const other = mastodonNote(erin);
    t.web.serve(other.id, { "@context": AS, ...other });
    t.web.signers.length = 0;
    await t.post(bob, announce(bob, other.id), { path: "/ap/users/alice/inbox" });
    expect(new Set(t.web.signers)).toEqual(new Set([`${ALICE_URI}#main-key`]));
  });

  it("ID-6, VIS-6: a boost of a private, direct or unfetchable object stores nothing", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const erin = await mastodonActor(t.web, "erin", { origin: OTHER, key: 3 });
    const privateNote = mastodonNote(erin, { to: [`${erin.uri}/followers`], cc: [] });
    const directNote = mastodonNote(erin, { to: [ALICE_URI], cc: [] });
    t.web.serve(privateNote.id, { "@context": AS, ...privateNote });
    t.web.serve(directNote.id, { "@context": AS, ...directNote });
    for (const object of [privateNote.id, directNote.id, `${OTHER}/statuses/gone`]) {
      expect(await t.post(bob, announce(bob, object))).toBe(202);
    }
    // An embedded copy of someone else's object is not trusted: it is fetched like any other.
    await t.post(bob, announce(bob, privateNote.id, { object: { ...privateNote, to: [PUBLIC] } }));
    expect(await statuses(t.store)).toEqual([]);

    // Stored private and limited statuses of others are not boosted either.
    const stored = mastodonNote(erin, { to: [`${erin.uri}/followers`], cc: [] });
    const erinId = await followed(t, erin);
    await t.post(erin, create(erin, stored));
    await t.post(bob, announce(bob, stored.id));
    expect((await statuses(t.store)).map((s) => s.uri)).toEqual([stored.id]);
    void erinId;
  });

  it("VIS-6: a boost of an unlisted object stays out of the public timelines with its original", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const erin = await mastodonActor(t.web, "erin", { origin: OTHER, key: 3 });
    const unlisted = mastodonNote(erin, { to: [`${erin.uri}/followers`], cc: [PUBLIC] });
    t.web.serve(unlisted.id, { "@context": AS, ...unlisted });
    await t.post(bob, announce(bob, unlisted.id));
    expect((await statuses(t.store)).map((s) => s.visibility)).toEqual(["unlisted", "public"]);
    expect((await t.api<unknown[]>("/api/v1/timelines/public", null)).body).toEqual([]);
    expect((await t.api<unknown[]>("/api/v1/timelines/public?remote=true")).body).toEqual([]);
  });

  it("a self-boost embeds its own status; an Announce unrelated to this instance fetches nothing", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const own = mastodonNote(bob, { to: [`${bob.uri}/followers`], cc: [] });
    await t.post(bob, announce(bob, own.id, { object: own, to: [`${bob.uri}/followers`], cc: [] }));
    expect((await statuses(t.store)).map((s) => s.visibility)).toEqual(["private", "private"]);
    const stranger = await mastodonActor(t.web, "stranger", { origin: OTHER, key: 3 });
    const elsewhere = mastodonNote(stranger);
    t.web.serve(elsewhere.id, { "@context": AS, ...elsewhere });
    await t.post(stranger, announce(stranger, elsewhere.id));
    expect(t.web.fetched).not.toContain(elsewhere.id);
    expect(await statuses(t.store)).toHaveLength(2);
  });

  it("VIS-13, VIS-15: ignores a boost by an actor the author blocks or whose domain the author blocks", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const carol = await mastodonActor(t.web, "carol", { key: 2 });
    const erin = await mastodonActor(t.web, "erin", { origin: OTHER, key: 3 });
    const local = await localStatus(t, { status: "not for them", visibility: "public" });
    // Bob's first activity stores his account, for alice to block.
    await t.post(bob, like(bob, `${LOCAL}/ap/o/unknown`));
    await block(t.store, ALICE, (await accountId(t.store, bob.uri))!);
    await domainBlock(t.store, ALICE, new URL(carol.uri).host);
    for (const actor of [bob, carol]) {
      expect(await t.post(actor, announce(actor, local.uri))).toBe(202);
    }
    expect((await statuses(t.store)).map((s) => s.uri)).toEqual([local.uri]);
    expect((await statusRow(t.store, local.uri))?.reblogs_count).toBe(0);
    // An actor on another domain still may.
    const boost = announce(erin, local.uri);
    expect(await t.post(erin, boost)).toBe(202);
    expect((await statuses(t.store)).map((s) => s.uri)).toEqual([boost.id, local.uri]);
    expect(await notifications(t.store)).toEqual([{ account_id: ALICE, type: "reblog" }]);
  });
});

describe("search with resolve=true (NET-4, VIS-1)", () => {
  it("answers 401 without a token and fetches nothing", async () => {
    const t = await setup();
    const response = await t.request(`/api/v2/search?resolve=true&q=${encodeURIComponent(`${MASTODON}/users/bob`)}`);
    expect(response.status).toBe(401);
    expect(t.web.fetched).toEqual([]);
  });

  it("resolves a status URL as the instance actor, stores it with its author, and returns it", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const note = mastodonNote(bob, { content: "<p>found <script>x</script></p>" });
    t.web.serve(note.id, { "@context": AS, ...note });
    const found = await t.api<{ statuses: { uri: string; content: string; account: { acct: string } }[] }>(
      `/api/v2/search?resolve=true&q=${encodeURIComponent(note.id)}`,
    );
    expect(found.body.statuses).toMatchObject([
      { uri: note.id, content: "<p>found </p>", account: { acct: "bob@mastodon.example" } },
    ]);
    // Every fetch is the instance actor's but the unsigned WebFinger confirming bob's handle.
    expect(new Set(t.web.signers)).toEqual(new Set([`${LOCAL}/actor#main-key`, "unsigned"]));
    expect(t.web.fetched.filter((_, i) => t.web.signers[i] === "unsigned")).toEqual([
      webfingerUrl("bob", "mastodon.example"),
    ]);
    // Stored, and outside the public timelines' rules as any fetched status; not notified, since it mentions no local
    // account (and was published more than the real-time window before it arrived).
    expect(await notifications(t.store)).toEqual([]);
    // A second search answers from the Store's row.
    const again = await t.api<{ statuses: { id: string }[] }>(
      `/api/v2/search?resolve=true&q=${encodeURIComponent(note.id)}`,
    );
    expect(again.body.statuses).toHaveLength(1);
    expect(await statuses(t.store)).toHaveLength(1);
  });

  it("a fetched private object is shown only to those who may see it; an unlisted one stays unlisted", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const privateNote = mastodonNote(bob, { to: [`${bob.uri}/followers`], cc: [] });
    const unlisted = mastodonNote(bob, { to: [`${bob.uri}/followers`], cc: [PUBLIC] });
    t.web.serve(privateNote.id, { "@context": AS, ...privateNote });
    t.web.serve(unlisted.id, { "@context": AS, ...unlisted });
    const hidden = await t.api<{ statuses: unknown[] }>(
      `/api/v2/search?resolve=true&q=${encodeURIComponent(privateNote.id)}`,
    );
    expect(hidden.body.statuses).toEqual([]);
    const bobId = (await accountId(t.store, bob.uri))!;
    await sql(
      t.store,
      "INSERT INTO follows (account_id, target_account_id, state) VALUES (?, ?, 'accepted')",
      ALICE,
      bobId,
    );
    const shown = await t.api<{ statuses: { visibility: string }[] }>(
      `/api/v2/search?resolve=true&q=${encodeURIComponent(privateNote.id)}`,
    );
    expect(shown.body.statuses).toMatchObject([{ visibility: "private" }]);
    const dave = await t.api<{ statuses: unknown[] }>(
      `/api/v2/search?resolve=true&q=${encodeURIComponent(privateNote.id)}`,
      "dave",
    );
    expect(dave.body.statuses).toEqual([]);

    const open = await t.api<{ statuses: { visibility: string }[] }>(
      `/api/v2/search?resolve=true&q=${encodeURIComponent(unlisted.id)}`,
      "dave",
    );
    expect(open.body.statuses).toMatchObject([{ visibility: "unlisted" }]);
    expect((await t.api<unknown[]>("/api/v1/timelines/public", null)).body).toEqual([]);
  });

  it("answers a status by the single-status rule, unless the viewer blocks its author’s domain", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const note = mastodonNote(bob, { content: "<p>found</p>" });
    t.web.serve(note.id, { "@context": AS, ...note });
    const found = async (as: "alice" | "dave" = "alice") =>
      (await t.api<{ statuses: unknown[] }>(`/api/v2/search?resolve=true&q=${encodeURIComponent(note.id)}`, as)).body
        .statuses;
    expect(await found()).toHaveLength(1);
    const bobId = (await accountId(t.store, bob.uri))!;
    // An explicit lookup, like GET /api/v1/statuses/:id: the viewer's own mute or block does not hide it.
    await mute(t.store, ALICE, bobId);
    await block(t.store, ALICE, bobId);
    expect(await found()).toHaveLength(1);
    // The author blocking the viewer does (VIS-1), and so does the viewer's block of the author's domain.
    await sql(t.store, "DELETE FROM blocks");
    await block(t.store, bobId, ALICE);
    expect(await found()).toEqual([]);
    await sql(t.store, "DELETE FROM blocks");
    await domainBlock(t.store, ALICE, new URL(bob.uri).host);
    expect(await found()).toEqual([]);
    expect(await found("dave")).toHaveLength(1);
  });

  it("resolves user@domain through WebFinger and an actor URL, and never fetches a local URL", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    t.web.serve(
      `${MASTODON}/.well-known/webfinger?resource=${encodeURIComponent("acct:bob@mastodon.example")}`,
      {
        subject: "acct:bob@mastodon.example",
        links: [
          { rel: "http://webfinger.net/rel/profile-page", type: "text/html", href: `${MASTODON}/@bob` },
          { rel: "self", type: AP, href: bob.uri },
        ],
      },
      "application/jrd+json",
    );
    const found = await t.api<{ accounts: { acct: string }[] }>(
      "/api/v2/search?resolve=true&q=%40bob%40mastodon.example",
    );
    expect(found.body.accounts.map((a) => a.acct)).toEqual(["bob@mastodon.example"]);
    const erin = await mastodonActor(t.web, "erin", { origin: OTHER, key: 3 });
    const byUrl = await t.api<{ accounts: { acct: string }[] }>(
      `/api/v2/search?resolve=true&type=accounts&q=${encodeURIComponent(erin.uri)}`,
    );
    expect(byUrl.body.accounts.map((a) => a.acct)).toEqual(["erin@other.example"]);

    const local = await localStatus(t, { status: "here", visibility: "public" });
    t.web.fetched.length = 0;
    const own = await t.api<{ statuses: { id: string }[] }>(
      `/api/v2/search?resolve=true&q=${encodeURIComponent(local.uri)}`,
    );
    expect(own.body.statuses.map((s) => s.id)).toEqual([local.id]);
    expect(t.web.fetched).toEqual([]);
  });

  it("a URL query has no following filter (SearchService#perform_accounts_search! is not reached)", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const found = await t.api<{ accounts: { acct: string }[] }>(
      `/api/v2/search?resolve=true&following=true&type=accounts&q=${encodeURIComponent(bob.uri)}`,
    );
    expect(found.body.accounts.map((a) => a.acct)).toEqual(["bob@mastodon.example"]);
  });
});

describe("account search with resolve=true (NET-4, VIS-1)", () => {
  const accts = async (t: Setup, path: string, as: "alice" | "dave" = "alice") => {
    const response = await t.api<Acct[]>(path, as);
    expect([path, response.status]).toEqual([path, 200]);
    return response.body.map((a) => a.acct);
  };

  it("resolves user@domain through WebFinger as the instance actor, and answers it first", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    serveWebFinger(t.web, "acct:bob@mastodon.example", "acct:bob@mastodon.example", bob.uri);
    for (const q of ["bob@mastodon.example", "@bob@mastodon.example"]) {
      expect(await accts(t, `/api/v1/accounts/search?resolve=true&q=${encodeURIComponent(q)}`)).toEqual([
        "bob@mastodon.example",
      ]);
    }
    const signers = t.web.fetched.map((url, i) => [url.includes("/.well-known/webfinger"), t.web.signers[i]]);
    expect(new Set(signers.map(([webfinger, signer]) => `${String(webfinger)} ${signer}`))).toEqual(
      new Set(["true unsigned", `false ${LOCAL}/actor#main-key`]),
    );
    expect(await sql(t.store, "SELECT count(*) AS n FROM accounts WHERE uri = ?", bob.uri)).toEqual([{ n: 1 }]);
    // Stored: the search without resolve finds it.
    t.web.fetched.length = 0;
    expect(await accts(t, "/api/v1/accounts/search?q=bob%40mastodon.example")).toEqual(["bob@mastodon.example"]);
    expect(t.web.fetched).toEqual([]);
  });

  it("fetches nothing without resolve, for a URL, a local address, an offset, a zero limit or a long query", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    serveWebFinger(t.web, "acct:bob@mastodon.example", "acct:bob@mastodon.example", bob.uri);
    await seedAccount(t.store, { username: "carol" });
    const accounts = () => sql(t.store, "SELECT count(*) AS n FROM accounts");
    const before = await accounts();
    const bobQ = encodeURIComponent("bob@mastodon.example");
    for (const params of [`q=${bobQ}`, `resolve=false&q=${bobQ}`, `resolve=0&q=${bobQ}`]) {
      expect(await accts(t, `/api/v1/accounts/search?${params}`)).toEqual([]);
    }
    // Mastodon's v1 search resolves addresses only (username_complete?).
    expect(await accts(t, `/api/v1/accounts/search?resolve=true&q=${encodeURIComponent(bob.uri)}`)).toEqual([]);
    // The instance's own domain: the local account, found without a fetch.
    expect(await accts(t, "/api/v1/accounts/search?resolve=true&q=carol%40kopje.test")).toEqual(["carol"]);
    // No exact match past offset 0; nothing at all past MAX_SEARCH_OFFSET or with limit_param 0.
    for (const params of ["offset=1", "offset=10001", "limit=0", "limit=none"]) {
      expect(await accts(t, `/api/v1/accounts/search?resolve=true&${params}&q=${bobQ}`)).toEqual([]);
    }
    const long = await t.api(`/api/v1/accounts/search?resolve=true&q=${"a".repeat(500)}${bobQ}`);
    expect(long.status).toBe(400);
    expect(t.web.fetched).toEqual([]);
    expect(await accounts()).toEqual(before);
  });

  for (const endpoint of ACCOUNT_SEARCHES) {
    const search = async (t: Setup, params: string, as: "alice" | "dave" = "alice") => {
      const path = endpoint.path(params);
      const response = await t.api(path, as);
      expect([path, response.status]).toEqual([path, 200]);
      return endpoint.accounts(response.body).map((a) => a.acct);
    };

    // alias@alias.example answers with bob's actor, whose stored search text does not hold the alias; two local
    // accounts' display names do, and they rank by their followers.
    async function handoff() {
      const t = await setup();
      const bob = await mastodonActor(t.web, "bob");
      serveWebFinger(t.web, "acct:alias@alias.example", "acct:alias@alias.example", bob.uri);
      serveWebFinger(t.web, "acct:bob@mastodon.example", "acct:bob@mastodon.example", bob.uri);
      await seedAccount(t.store, { username: "fan1", displayName: "alias@alias.example", followersCount: 2 });
      await seedAccount(t.store, { username: "fan2", displayName: "alias@alias.example", followersCount: 1 });
      return { t, bob, q: encodeURIComponent("alias@alias.example") };
    }

    it(`${endpoint.name}: answers the account an address hands off to first, within the limit`, async () => {
      const { t, q } = await handoff();
      expect(await search(t, `q=${q}`)).toEqual(["fan1", "fan2"]);
      expect(t.web.fetched).toEqual([]);
      expect(await search(t, `resolve=true&q=${q}`)).toEqual(["bob@mastodon.example", "fan1", "fan2"]);
      expect(await search(t, `resolve=true&limit=2&q=${q}`)).toEqual(["bob@mastodon.example", "fan1"]);
      expect(await search(t, `resolve=true&limit=1&q=${q}`)).toEqual(["bob@mastodon.example"]);
      // No exact match past offset 0: the search's own results.
      expect(await search(t, `resolve=true&offset=1&q=${q}`)).toEqual(["fan2"]);
    });

    it(`${endpoint.name}: with following=true, answers the resolved account only when followed (exact_match)`, async () => {
      const { t, bob, q } = await handoff();
      const canonical = encodeURIComponent("bob@mastodon.example");
      expect(await search(t, `resolve=true&following=true&q=${q}`)).toEqual([]);
      expect(await search(t, `resolve=true&following=true&q=${canonical}`)).toEqual([]);
      const bobId = (await accountId(t.store, bob.uri))!;
      await sql(
        t.store,
        "INSERT INTO follows (account_id, target_account_id, state) VALUES (?, ?, 'pending')",
        ALICE,
        bobId,
      );
      expect(await search(t, `resolve=true&following=true&q=${q}`)).toEqual([]);
      await sql(t.store, "UPDATE follows SET state = 'accepted'");
      expect(await search(t, `resolve=true&following=true&q=${q}`)).toEqual(["bob@mastodon.example"]);
      expect(await search(t, `resolve=true&following=true&q=${canonical}`)).toEqual(["bob@mastodon.example"]);
    });

    it(`${endpoint.name}: answers the resolved account once when the search also finds it`, async () => {
      const t = await setup();
      const bob = await mastodonActor(t.web, "bob");
      serveWebFinger(t.web, "acct:bob@mastodon.example", "acct:bob@mastodon.example", bob.uri);
      const q = encodeURIComponent("bob@mastodon.example");
      await search(t, `resolve=true&q=${q}`);
      expect(await search(t, `q=${q}`)).toEqual(["bob@mastodon.example"]);
      expect(await search(t, `resolve=true&q=${q}`)).toEqual(["bob@mastodon.example"]);
    });

    it(`${endpoint.name}: stores but does not answer an account on a domain the viewer blocks (R14)`, async () => {
      const t = await setup();
      const bob = await mastodonActor(t.web, "bob");
      serveWebFinger(t.web, "acct:bob@mastodon.example", "acct:bob@mastodon.example", bob.uri);
      await domainBlock(t.store, ALICE, "mastodon.example");
      const q = encodeURIComponent("bob@mastodon.example");
      expect(await search(t, `resolve=true&q=${q}`)).toEqual([]);
      expect(await accountId(t.store, bob.uri)).toBeDefined();
      expect(await search(t, `resolve=true&q=${q}`, "dave")).toEqual(["bob@mastodon.example"]);
    });

    // AUTH-1: the final search judges the token at its own time, after the resolution.
    it(`${endpoint.name}: refuses a token that expired while resolving, the Store entering maintenance`, async () => {
      const clock = { now: NOW };
      const t = await setup(clock);
      const bob = await mastodonActor(t.web, "bob");
      serveWebFinger(t.web, "acct:bob@mastodon.example", "acct:bob@mastodon.example", bob.uri);
      const q = encodeURIComponent("bob@mastodon.example");
      await search(t, `resolve=true&q=${q}`);
      await sql(
        t.store,
        "UPDATE oauth_tokens SET expires_at = ? WHERE account_id = ?",
        new Date(NOW + 60_000).toISOString(),
        ALICE,
      );
      // Maintenance begins once the resolution has passed its gate, so only its storing is refused.
      const held = t.web.hold(bob.uri);
      const response = t.api(endpoint.path(`resolve=true&q=${q}`));
      await held.reached;
      await t.store.setMaintenance(BUILD, true);
      clock.now = NOW + 120_000;
      held.release();
      expect((await response).status).toBe(401);
      expect(t.web.fetched).toContain(bob.uri);
    });
  }

  it("resolves nothing while the Worker is in readonly maintenance without a Store flag (v1)", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    serveWebFinger(t.web, "acct:bob@mastodon.example", "acct:bob@mastodon.example", bob.uri);
    await seedAccount(t.store, { username: "carol", displayName: "bob@mastodon.example" });
    await sql(t.store, "DELETE FROM instance_settings WHERE name = 'instance_actor_key'");
    const maintenance = harness(t.store, { MAINTENANCE: "readonly" }, BUILD, {
      keygen: fixtureKeyGen,
      loader: t.web.loader,
    });
    const response = await maintenance.request("/api/v1/accounts/search?resolve=true&q=bob%40mastodon.example", {
      headers: { authorization: `Bearer ${t.tokens.alice}` },
    });
    expect(response.status).toBe(200);
    expect((await response.json<Acct[]>()).map((a) => a.acct)).toEqual(["carol"]);
    expect(t.web.fetched).toEqual([]);
    expect(await sql(t.store, "SELECT id FROM accounts WHERE domain IS NOT NULL")).toEqual([]);
    expect(await sql(t.store, "SELECT name FROM instance_settings WHERE name = 'instance_actor_key'")).toEqual([]);
  });

  it("answers from local data, fetching nothing, while the Store is in maintenance (v1)", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    serveWebFinger(t.web, "acct:bob@mastodon.example", "acct:bob@mastodon.example", bob.uri);
    await seedAccount(t.store, { username: "bob", domain: "mastodon.example" });
    // Cold: the key would be created on first use; the resolution gate refuses before that.
    await sql(t.store, "DELETE FROM instance_settings WHERE name = 'instance_actor_key'");
    await t.store.setMaintenance(BUILD, true);
    expect(await accts(t, "/api/v1/accounts/search?resolve=true&q=bob%40mastodon.example")).toEqual([
      "bob@mastodon.example",
    ]);
    expect(t.web.fetched).toEqual([]);
    expect(await sql(t.store, "SELECT name FROM instance_settings WHERE name = 'instance_actor_key'")).toEqual([]);
  });
});

describe("bounds (RES-2, RES-4)", () => {
  it("caps the attachments, tags and content one status stores", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const note = mastodonNote(bob, {
      content: `<p>${"x".repeat(REMOTE_HTML_RAW_LIMIT * 2)}</p>`,
      attachment: Array.from({ length: 10 }, (_, i) => ({
        type: "Document",
        mediaType: "image/png",
        url: `${MASTODON}/m/${i}.png`,
      })),
      tag: Array.from({ length: MAX_STATUS_TAGS + 50 }, (_, i) => ({ type: "Hashtag", name: `#tag${i}` })),
    });
    const started = Date.now();
    expect(await t.post(bob, create(bob, note))).toBe(202);
    expect(Date.now() - started).toBeLessThan(5000);
    const row = (await statusRow(t.store, note.id))!;
    expect(row.content.length).toBeLessThanOrEqual(REMOTE_HTML_RAW_LIMIT + 7);
    expect(await sql(t.store, "SELECT count(*) AS n FROM media_attachments")).toEqual([{ n: MAX_STATUS_MEDIA }]);
    expect(await sql(t.store, "SELECT count(*) AS n FROM status_tags")).toEqual([{ n: MAX_STATUS_TAGS }]);
  });

  // The two caps past the parser's (Mastodon 4.5.21 keeps at most 4 on an Update too, mastodon#39978): each is fed
  // an input of 5, bypassing the parser, which hands its input to them uncut.
  const png = (i: number) => ({ type: "Document", mediaType: "image/png", url: `${MASTODON}/m/${i}.png` });
  const fourMedia = (bob: TestActor) =>
    mastodonNote(bob, { published: "2026-10-11T23:00:00Z", attachment: [0, 1, 2, 3].map(png) });
  // The parsed `object` with a 5th attachment after its 4.
  const withFifth = (object: Record<string, unknown>) => {
    const input = parseRemoteStatus(object)!;
    expect(input.media).toHaveLength(MAX_STATUS_MEDIA);
    return { ...input, media: [...input.media, { ...input.media[3]!, url: png(4).url }] };
  };
  const CTX = { now: NOW, storeNow: NOW, origin: LOCAL, deliveredTo: null, fetched: true };

  it("stores at most 4 attachments whatever the input holds", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const author = { id: await followed(t, bob), uri: bob.uri };
    const object = fourMedia(bob);
    const input = withFifth(object);
    expect(input.media).toHaveLength(5);
    const outcome = await runInDurableObject(t.store, (_instance, state) =>
      storeRemoteStatus(new Db(state.storage.sql), author, input, CTX),
    );
    expect(outcome).toMatchObject({ applied: true, reason: "created" });
    expect(
      await sql(
        t.store,
        "SELECT position, url FROM media_attachments WHERE status_id = ? ORDER BY position",
        outcome.statusId!,
      ),
    ).toEqual([0, 1, 2, 3].map((position) => ({ position, url: `${MASTODON}/m/${position}.png` })));
    expect((await statusRow(t.store, object.id))?.id).toBe(outcome.statusId);
  });

  it("an Update that only adds a 5th attachment records no edit", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const author = { id: await followed(t, bob), uri: bob.uri };
    const object = fourMedia(bob);
    expect(await t.post(bob, create(bob, object))).toBe(202);
    const row = (await statusRow(t.store, object.id))!;
    const media = () =>
      sql(t.store, "SELECT id, position, url FROM media_attachments WHERE status_id = ? ORDER BY position", row.id);
    const before = await media();
    expect(before).toHaveLength(MAX_STATUS_MEDIA);
    // A newer version, the same text and the same 4 attachments, then a 5th.
    const input = withFifth({ ...object, updated: "2026-10-11T23:30:00Z" });
    const outcome = await runInDurableObject(t.store, (_instance, state) =>
      updateRemoteStatus(new Db(state.storage.sql), author, input, CTX),
    );
    // The Update was taken (its version recorded), and changed nothing an edit records.
    expect(outcome).toMatchObject({ statusId: row.id });
    expect(await sql(t.store, "SELECT remote_version, edited_at FROM statuses WHERE id = ?", row.id)).toEqual([
      { remote_version: "2026-10-11T23:30:00.000Z", edited_at: null },
    ]);
    expect(await sql(t.store, "SELECT 1 FROM status_edits WHERE status_id = ?", row.id)).toEqual([]);
    expect(await media()).toEqual(before);
  });

  it("refuses an activity or a fetched document past the JSON bounds before reading it", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    let nested: unknown = "deep";
    for (let i = 0; i < MAX_JSON_DEPTH + 5; i++) {
      nested = [nested];
    }
    const deep = mastodonNote(bob, { tag: nested });
    expect(await t.post(bob, create(bob, deep))).toBe(202);
    const wide = mastodonNote(bob, { tag: Array.from({ length: 20_000 }, () => 0) });
    const started = Date.now();
    expect(await t.post(bob, create(bob, wide))).toBe(202);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await statuses(t.store)).toEqual([]);

    // A fetched actor document past the bounds is never handed to JSON-LD.
    const heavy = await mastodonActor(t.web, "heavy", {
      origin: OTHER,
      key: 3,
      extra: { attachment: Array.from({ length: 20_000 }, () => ({ type: "PropertyValue", name: "n", value: "v" })) },
    });
    expect(await t.post(heavy, like(heavy, `${LOCAL}/ap/o/x`))).toBe(401);
  });
});

describe("profile fields of remote accounts (HTML-1, HTML-3)", () => {
  it("shows PropertyValue fields with sanitized values and http(s) links only", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob", {
      extra: {
        attachment: [
          { type: "PropertyValue", name: "Site", value: '<a href="https://example.com" rel="me">example.com</a>' },
          { type: "PropertyValue", name: "Bad", value: '<a href="javascript:alert(1)">x</a><script>y</script>' },
          { type: "IdentityProof", name: "skip", signatureValue: "x" },
        ],
      },
    });
    await followed(t, bob);
    const bobId = (await accountId(t.store, bob.uri))!;
    const shown = await t.api<{ fields: unknown[] }>(`/api/v1/accounts/${bobId}`);
    expect(shown.body.fields).toEqual([
      {
        name: "Site",
        value: '<a href="https://example.com" rel="nofollow noopener" target="_blank">example.com</a>',
        verified_at: null,
      },
      { name: "Bad", value: '<a rel="nofollow noopener" target="_blank">x</a>', verified_at: null },
    ]);
  });

  // Account::Field#sanitize strips each name and value as Ruby's String#strip does (NUL, tab, LF, VT, FF, CR and space)
  // before it is cut, scanned for emoji and shown.
  it("strips remote field names and values as Ruby", async () => {
    const t = await setup();
    const far = {
      id: `${MASTODON}/emojis/far`,
      type: "Emoji",
      name: ":far:",
      updated: "2026-10-01T00:00:00Z",
      icon: { type: "Image", mediaType: "image/png", url: `${MASTODON}/emoji/far.png` },
    };
    const bob = await mastodonActor(t.web, "bob", {
      extra: {
        attachment: [
          { type: "PropertyValue", name: "\t Site \n", value: ' <a href="https://example.com/">example.com</a>\n' },
          { type: "PropertyValue", name: "\u00a0Wide\u3000", value: "\u00a0v\u3000" },
          // 137 code points, which the projection keeps; 259 code units, cut at 255 unless stripped first.
          { type: "PropertyValue", name: `${" ".repeat(10)}${"😀".repeat(122)}:far:`, value: "\u000b\fv\r" },
        ],
        tag: [far],
      },
    });
    const bobId = await followed(t, bob);
    const shown = await t.api<{ fields: { name: string; value: string }[]; emojis: { shortcode: string }[] }>(
      `/api/v1/accounts/${bobId}`,
    );
    expect(shown.body.fields.map(({ name, value }) => [name, value])).toEqual([
      ["Site", '<a href="https://example.com/" rel="nofollow noopener" target="_blank">example.com</a>'],
      ["\u00a0Wide\u3000", "\u00a0v\u3000"],
      [`${"😀".repeat(122)}:far:`, "v"],
    ]);
    // The emoji snapshot scans the same text: :far: is whole only in the stripped name.
    expect(shown.body.emojis.map((emoji) => emoji.shortcode)).toEqual(["far"]);
  });
});

// HTML-1: MASTODON_STRICT keeps lang on every element (`mastodon#39114`); a heading's goes on its strong.
describe("lang in remote HTML (HTML-1)", () => {
  const WITH_LANG =
    '<p lang="ja">a<span lang="en">b</span><b lang="fr">c</b> <a href="https://cards.example/page" lang="es">e</a>' +
    '<ruby lang="zh">f<rt lang="">g</rt></ruby><br lang="en">h</p><h1 lang="ja">t</h1>';
  const STORED =
    '<p lang="ja">a<span lang="en">b</span><b lang="fr">c</b> ' +
    '<a href="https://cards.example/page" lang="es" rel="nofollow noopener" target="_blank">e</a>' +
    '<ruby lang="zh">f<rt lang="">g</rt></ruby><br lang="en">h</p><p><strong lang="ja">t</strong></p>';
  const withoutLang = (html: string) => html.replace(/ lang="[^"]*"/g, "");

  it("keeps it in a status’s content, a bio and a field value, as the API shows them", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob", {
      extra: {
        summary: '<p lang="ja">bio <span lang="en">x</span></p><h2 lang="fr">y</h2>',
        attachment: [{ type: "PropertyValue", name: "Site", value: '<span lang="de">wert</span>' }],
      },
    });
    const bobId = await followed(t, bob);
    const note = mastodonNote(bob, { content: WITH_LANG, contentMap: { en: WITH_LANG } });
    expect(await t.post(bob, create(bob, note))).toBe(202);
    const row = (await statusRow(t.store, note.id))!;
    expect(row.content).toBe(STORED);
    expect((await t.api<{ content: string }>(`/api/v1/statuses/${row.id}`)).body.content).toBe(STORED);
    // A converted Article's HTML keeps it too.
    const article = mastodonNote(bob, {
      type: "Article",
      name: "T",
      summary: '<p lang="ja">summary</p>',
      url: `${MASTODON}/articles/2`,
    });
    expect(await t.post(bob, create(bob, article))).toBe(202);
    expect((await statusRow(t.store, article.id))!.content).toContain('<p lang="ja">summary</p>');
    const shown = await t.api<{ note: string; fields: unknown[] }>(`/api/v1/accounts/${bobId}`);
    expect(shown.body.note).toBe('<p lang="ja">bio <span lang="en">x</span></p><p><strong lang="fr">y</strong></p>');
    expect(shown.body.fields).toEqual([{ name: "Site", value: '<span lang="de">wert</span>', verified_at: null }]);
  });

  // D13 of the design: a status stored before lang was kept holds the earlier sanitizer's output, which is today's
  // output of its source without lang. Its next explicit Update counts as significant once, and never again for the
  // same source. Mastodon compares two renderings under one config and has no such step.
  it("counts one edit for a status stored before lang was kept, and no more", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const earlier = withoutLang(WITH_LANG);
    const note = mastodonNote(bob, { content: earlier, contentMap: { en: earlier } });
    expect(await t.post(bob, create(bob, note))).toBe(202);
    const row = (await statusRow(t.store, note.id))!;
    expect(row.content).toBe(withoutLang(STORED));
    const card = async () => await sql(t.store, "SELECT url, fetched_at FROM status_cards WHERE status_id = ?", row.id);
    const attach = () =>
      sql(
        t.store,
        "UPDATE status_cards SET due_at = NULL, fetched_at = 7, title = 't', attempts = 0 WHERE status_id = ?",
        row.id,
      );
    await attach();
    expect(await card()).toEqual([{ url: "https://cards.example/page", fetched_at: 7 }]);
    // alice boosts it, so she hears of an edit.
    await t.request(`/api/v1/statuses/${row.id}/reblog`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.tokens.alice}` },
    });
    const versions = () => sql(t.store, "SELECT content FROM status_edits WHERE status_id = ? ORDER BY id", row.id);
    const updates = () =>
      sql<{ id: string }>(
        t.store,
        "SELECT CAST(id AS TEXT) AS id FROM notifications WHERE type = 'update' AND account_id = ?",
        ALICE,
      );
    const withLang = { ...note, content: WITH_LANG, contentMap: { en: WITH_LANG } };

    expect(await t.post(bob, update(bob, withLang, "2026-10-11T13:00:00Z"))).toBe(202);
    expect(await statusRow(t.store, note.id)).toMatchObject({
      content: STORED,
      edited_at: "2026-10-11T13:00:00.000Z",
    });
    expect(await versions()).toEqual([{ content: withoutLang(STORED) }, { content: STORED }]);
    const notified = await updates();
    expect(notified).toHaveLength(1);
    expect(await card()).toEqual([{ url: "https://cards.example/page", fetched_at: null }]);

    await attach();
    expect(await t.post(bob, update(bob, withLang, "2026-10-11T14:00:00Z"))).toBe(202);
    expect(await statusRow(t.store, note.id)).toMatchObject({
      content: STORED,
      edited_at: "2026-10-11T13:00:00.000Z",
    });
    expect(await versions()).toEqual([{ content: withoutLang(STORED) }, { content: STORED }]);
    // notify replaces an update notification by a newer id, so the same id shows that the booster was not notified.
    expect(await updates()).toEqual(notified);
    expect(await card()).toEqual([{ url: "https://cards.example/page", fetched_at: 7 }]);
  });
});

// MediaAttachmentParser#description (`mastodon#39590`): first_lang_string of the summary, else the name, present,
// stripped, cut at 10,000 code points (federation/lang-string.ts).
describe("remote attachment descriptions", () => {
  const image = (n: number, extra: Record<string, unknown>) => ({
    type: "Document",
    mediaType: "image/png",
    url: `${MASTODON}/system/media/${n}.png`,
    ...extra,
  });
  const described = [
    image(1, { summary: { "@value": "alt", "@language": "en" } }),
    image(2, { name: ["n"] }),
    image(3, { summary: "  ", name: "n" }),
  ];
  const descriptions = (t: Setup, statusId: string) =>
    sql<{ description: string }>(
      t.store,
      "SELECT description FROM media_attachments WHERE status_id = ? ORDER BY position",
      statusId,
    );

  it("reads them as Mastodon 4.7 does", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const long = "\u{1F600}".repeat(MAX_MEDIA_DESCRIPTION_LENGTH + 1);
    const notes = [
      mastodonNote(bob, { attachment: [...described, image(4, { summary: " a", name: "n" })] }),
      // Ruby's strip keeps a leading NBSP (U+00A0), which JavaScript's trim() would remove.
      mastodonNote(bob, { attachment: [image(5, { summary: long }), image(6, { summary: "\u00a0a", name: "n" })] }),
    ];
    for (const note of notes) {
      expect(await t.post(bob, create(bob, note))).toBe(202);
    }
    const [first, second] = await Promise.all(notes.map(async (note) => (await statusRow(t.store, note.id))!.id));
    expect(await descriptions(t, first!)).toEqual([
      { description: "alt" },
      { description: "n" },
      { description: "n" },
      { description: "a" },
    ]);
    const [cut, nbsp] = await descriptions(t, second!);
    // Cut in code points: an astral character counts once.
    expect([...cut!.description]).toHaveLength(MAX_MEDIA_DESCRIPTION_LENGTH);
    expect(nbsp).toEqual({ description: "\u00a0a" });
  });

  // A status's content, content warning and a converted title keep StatusParser's reading: the property when it is a
  // non-empty string, else the map's first value.
  it("leaves the reading of content and the content warning as it was", () => {
    const input = parseRemoteStatus({
      id: `${MASTODON}/users/bob/statuses/lang`,
      type: "Note",
      attributedTo: `${MASTODON}/users/bob`,
      content: ["x"],
      summary: { "@value": "cw", "@language": "en" },
      to: [PUBLIC],
    })!;
    expect([input.content, input.spoilerText]).toEqual(["", ""]);
  });

  // D13 of the design: a status stored before these readings holds "" for each description above. Its next explicit
  // Update counts as significant once, and never again for the same attachments.
  it("counts one edit for media stored before @value was read, and no more", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const undescribed = described.map((m, i) => image(i + 1, { url: m.url }));
    const note = mastodonNote(bob, { attachment: undescribed });
    expect(await t.post(bob, create(bob, note))).toBe(202);
    const row = (await statusRow(t.store, note.id))!;
    expect(await descriptions(t, row.id)).toEqual([{ description: "" }, { description: "" }, { description: "" }]);
    // A status with media holds no card (R43); an imported attached row stands for one, which a reset removes.
    const attach = () =>
      sql(
        t.store,
        `INSERT INTO status_cards (status_id, url, enqueued_at, generation, title, fetched_at)
				VALUES (?, 'https://cards.example/page', 1, 1, 't', 7)`,
        row.id,
      );
    const card = () => sql(t.store, "SELECT fetched_at FROM status_cards WHERE status_id = ?", row.id);
    await attach();
    await t.request(`/api/v1/statuses/${row.id}/reblog`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.tokens.alice}` },
    });
    const versions = async () =>
      (
        await sql<{ media_json: string }>(
          t.store,
          "SELECT media_json FROM status_edits WHERE status_id = ? ORDER BY id",
          row.id,
        )
      ).map((v) => (JSON.parse(v.media_json) as { description: string | null }[]).map((m) => m.description));
    const updates = () =>
      sql<{ id: string }>(
        t.store,
        "SELECT CAST(id AS TEXT) AS id FROM notifications WHERE type = 'update' AND account_id = ?",
        ALICE,
      );
    const withDescriptions = { ...note, attachment: described };

    expect(await t.post(bob, update(bob, withDescriptions, "2026-10-11T13:00:00Z"))).toBe(202);
    expect(await descriptions(t, row.id)).toEqual([{ description: "alt" }, { description: "n" }, { description: "n" }]);
    // The earlier version shows its descriptions as Mastodon presents an empty one: null.
    expect(await versions()).toEqual([
      [null, null, null],
      ["alt", "n", "n"],
    ]);
    const notified = await updates();
    expect(notified).toHaveLength(1);
    expect(await card()).toEqual([]);

    await attach();
    expect(await t.post(bob, update(bob, withDescriptions, "2026-10-11T14:00:00Z"))).toBe(202);
    expect(await statusRow(t.store, note.id)).toMatchObject({ edited_at: "2026-10-11T13:00:00.000Z" });
    expect(await versions()).toEqual([
      [null, null, null],
      ["alt", "n", "n"],
    ]);
    // notify replaces an update notification by a newer id, so the same id shows that the booster was not notified.
    expect(await updates()).toEqual(notified);
    expect(await card()).toEqual([{ fetched_at: 7 }]);
  });
});

describe("WEB-5: responses declare their type", () => {
  it("sends nosniff on API, federation, inbox and error responses", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    const responses = [
      await t.request("/api/v1/timelines/home", { headers: { authorization: `Bearer ${t.tokens.alice}` } }),
      await t.request("/api/v1/statuses/1"),
      await t.request("/ap/users/alice", { headers: { accept: AP } }),
      await t.request("/inbox", await signedInit(bob, "/inbox", like(bob, `${LOCAL}/ap/o/x`))),
      await t.request("/nowhere"),
    ];
    expect(responses.map((r) => r.headers.get("x-content-type-options"))).toEqual(Array(5).fill("nosniff"));
    expect(responses[0]?.headers.get("content-type")).toMatch(/^application\/json/);
    expect(responses[2]?.headers.get("content-type")).toMatch(/^application\/activity\+json/);
  });
});

describe("inbound addressing with stale statistics (RES-7)", () => {
  it("finds the addressed accounts by URI, from the activity's URIs, the accounts grown after ANALYZE", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const originals = [await localStatus(t, { status: "one" }), await localStatus(t, { status: "two" })];
    const addressed = [PUBLIC, `${bob.uri}/followers`, ALICE_URI, DAVE_URI];
    const receive = (activity: InboundActivity) =>
      plannedRun({ store: t.store }, /uri IN \(SELECT value FROM json_each/, receiveActivity, {
        now: NOW,
        storeNow: NOW,
        origin: LOCAL,
        actorUri: bob.uri,
        actor: null,
        actorRevision: null,
        activity,
      });
    const run = async (original: { uri: string }) => {
      const note = mastodonNote(bob, {
        to: addressed.slice(0, 1),
        cc: addressed.slice(1),
        tag: [{ type: "Mention", href: ALICE_URI, name: "@alice" }],
      });
      return [
        await receive({ type: "Create", id: `${note.id}/activity`, object: parseRemoteStatus(note)! }),
        await receive({
          type: "Announce",
          id: `${bob.uri}/statuses/${nextId()}/activity`,
          object: original.uri,
          embedded: null,
          to: addressed.slice(0, 1),
          cc: addressed.slice(1),
          published: null,
          raw: "{}",
        }),
      ];
    };
    const { before, after } = await staleStatistics(
      { store: t.store },
      {
        capture: (phase) => (phase === "before" ? run(originals[0]!) : run(originals[1]!)),
        grow: async () => {
          await remoteAccounts({ store: t.store }, 100, 200);
        },
      },
    );
    for (const [i, { result, plans }] of after.entries()) {
      expect(result).toMatchObject({ applied: true });
      expect(plans).toHaveLength(1);
      const { plan, rows } = plans[0]!;
      expect(
        plan.filter((detail) =>
          /^SEARCH (a|accounts) USING (COVERING )?INDEX sqlite_autoindex_accounts_2 \(uri=\?\)$/.test(detail),
        ),
      ).toHaveLength(1);
      expect(scansOf(plan, ["a", "accounts"])).toEqual([]);
      expect(rows).toBe(before[i]!.plans[0]!.rows);
    }
  }, 60_000);

  it("keeps the local addressees, then the lowest ids, as silent mentions of a boost past the cap", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const original = await localStatus(t, { status: "boost me" });
    const base = 500000000000000000n;
    await remoteAccounts({ store: t.store }, 1, MAX_STATUS_MENTION_ROWS + 50, base);
    const remotes = (
      await sql<{ uri: string }>(t.store, "SELECT uri FROM accounts WHERE id >= ? ORDER BY id", String(base))
    ).map((row) => row.uri);
    expect(remotes).toHaveLength(MAX_STATUS_MENTION_ROWS + 50);
    const boost = `${bob.uri}/statuses/${nextId()}/activity`;
    const result = await runInDurableObject(t.store, (_instance, state) =>
      receiveActivity.run(state.storage.sql, {
        now: NOW,
        storeNow: NOW,
        origin: LOCAL,
        actorUri: bob.uri,
        actor: null,
        actorRevision: null,
        // Remote accounts first and newest first, the local ones last.
        activity: {
          type: "Announce",
          id: boost,
          object: original.uri,
          embedded: null,
          to: [PUBLIC],
          cc: [...remotes.toReversed(), ALICE_URI, DAVE_URI],
          published: null,
          raw: "{}",
        },
      }),
    );
    expect(result).toMatchObject({ applied: true });
    const mentioned = await sql<{ account_id: string }>(
      t.store,
      `SELECT m.account_id FROM status_mentions m JOIN statuses s ON s.id = m.status_id WHERE s.uri = ? AND m.silent = 1
			ORDER BY m.account_id`,
      boost,
    );
    expect(mentioned.map((m) => m.account_id)).toEqual(
      [
        ALICE,
        DAVE,
        ...Array.from({ length: MAX_STATUS_MENTION_ROWS - 2 }, (_, i) => String(base + BigInt(i))),
      ].toSorted(),
    );
  }, 60_000);
});

// MediaAttachment remote_url, preview_remote_url and blurhash of remote media (Mastodon's MediaAttachmentParser and
// REST::MediaAttachmentSerializer; stored bound: stored-bounds.ts storedBlurhash, migration 0065_media_blurhash).
describe("remote media URLs and blurhash", () => {
  type Shown = { url: string; remote_url: string | null; preview_remote_url: string | null; blurhash: string | null };
  const attachment = (n: number, extra: Record<string, unknown> = {}) => ({
    type: "Document",
    mediaType: "image/png",
    url: `${MASTODON}/system/media/${n}.png`,
    ...extra,
  });
  const mediaRows = (t: Setup, statusId: string) =>
    sql(
      t.store,
      "SELECT url, preview_url, blurhash FROM media_attachments WHERE status_id = ? ORDER BY position",
      statusId,
    );

  // Regression witness: each value Mastodon's supported_blurhash? refuses, or Kopje's whole-string check does, is
  // stored as none while the status and its attachment are kept; the 6- and 54-character extremes are kept.
  it("stores a blurhash only when it passes the stored bound, and keeps the status either way", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const min = "00OZZy";
    const max = blurhashOf(5, 5);
    const refused: unknown[] = [
      "",
      12345678,
      { value: min },
      `T${"0".repeat(5)}`,
      `${min}0`,
      `${max}0`,
      `${min.slice(0, -1)} `,
      `${min.slice(0, -1)}"`,
      `${min.slice(0, -1)}\\`,
      `${min.slice(0, -1)}<`,
      `${min.slice(0, -1)}\u0000`,
      `${min.slice(0, -1)}é`,
      // Mastodon's line-anchored check keeps this (a valid 4x4 length, its first line base83); Kopje does not.
      `U${"0".repeat(34)}\n`,
    ];
    const kept = [min, max];
    const values = [...refused, ...kept];
    for (let i = 0; i < values.length; i += MAX_STATUS_MEDIA) {
      const chunk = values.slice(i, i + MAX_STATUS_MEDIA);
      const note = mastodonNote(bob, { attachment: chunk.map((blurhash, j) => attachment(i + j, { blurhash })) });
      expect(await t.post(bob, create(bob, note))).toBe(202);
      const row = (await statusRow(t.store, note.id))!;
      expect(await mediaRows(t, row.id)).toEqual(
        chunk.map((value, j) => ({
          url: `${MASTODON}/system/media/${i + j}.png`,
          preview_url: null,
          blurhash: kept.includes(value as string) ? value : null,
        })),
      );
    }
    const home = await t.api<{ media_attachments: Shown[] }[]>("/api/v1/timelines/home");
    const shown = home.body.flatMap((s) => s.media_attachments).filter((m) => m.blurhash !== null);
    expect(shown.map((m) => m.blurhash).toSorted(byText)).toEqual(kept.toSorted());
  });

  // Regression witness for the blurhash; preservation for the edit rule. Mastodon reassigns the blurhash (none
  // included) on every accepted explicit Update, and records an edit for a changed url, icon or description only
  // (MediaAttachmentParser#significantly_changes?).
  it("rewrites the blurhash on each Update without an edit, and records one for a changed icon", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const first = "LEHV6nWB2yk8pyo0adR*.7kCMdnj";
    const second = "LKO2?U%2Tw=w]~RBVZRi};RPxuwH";
    const icon = `${MASTODON}/system/media/1-small.png`;
    const note = mastodonNote(bob, { attachment: [attachment(1, { blurhash: first, icon })] });
    await t.post(bob, create(bob, note));
    const row = (await statusRow(t.store, note.id))!;
    const edits = async () =>
      (await sql<{ n: number }>(t.store, "SELECT count(*) AS n FROM status_edits WHERE status_id = ?", row.id))[0]!.n;
    const changed = (n: number, media: Record<string, unknown>) =>
      update(bob, { ...note, attachment: [attachment(1, media)] }, `2026-10-11T1${n}:00:00Z`);
    await t.post(bob, changed(3, { blurhash: second, icon }));
    expect(await mediaRows(t, row.id)).toEqual([{ url: attachment(1).url, preview_url: icon, blurhash: second }]);
    expect(await edits()).toBe(0);
    await t.post(bob, changed(4, { icon }));
    expect(await mediaRows(t, row.id)).toEqual([{ url: attachment(1).url, preview_url: icon, blurhash: null }]);
    expect(await edits()).toBe(0);
    await t.post(bob, changed(5, { blurhash: first }));
    expect(await mediaRows(t, row.id)).toEqual([{ url: attachment(1).url, preview_url: null, blurhash: first }]);
    expect(await edits()).toBe(2);
    // The earlier version shows the attachment as it was then: its icon, and no blurhash.
    const history = await t.api<{ media_attachments: Shown[] }[]>(`/api/v1/statuses/${row.id}/history`);
    expect(history.body.map((v) => v.media_attachments)).toMatchObject([
      [{ url: attachment(1).url, remote_url: attachment(1).url, preview_remote_url: icon, blurhash: null }],
      [{ url: attachment(1).url, remote_url: attachment(1).url, preview_remote_url: null, blurhash: first }],
    ]);
  });
});

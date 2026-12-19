import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { Account, MediaAttachment, Relationship, Status, StatusEdit } from "../src/mastodon/types";
import { wrappedKey } from "../src/security/key-wrap";
import { randomToken, sha256Hex } from "../src/security/tokens";
import worker from "../src/worker";
import {
  actorUri,
  addActor,
  delivered,
  deliverSigned,
  drain,
  installRemote,
  PUBLIC,
  REMOTE,
  type Remote,
} from "./federation-support";
import { call, installOutbound, ORIGIN, type Outbound, OWNER_EMAIL, SERVICE_TOKEN, TEAM } from "./support";

const store = () => env.STORE.getByName("store");
const KEK = "test-user-kek";
const CLIENT_ID = "backup-client";
const ADMIN_AUD = "a".repeat(64);
const ACCESS = { access_team_domain: TEAM, access_admin_aud: ADMIN_AUD, service_token_client_id: SERVICE_TOKEN };
const AS = "https://www.w3.org/ns/activitystreams";
const AP_JSON = { accept: "application/activity+json" };
const NDJSON = "application/x-ndjson; charset=utf-8";
const DAY = 86_400_000;
const LEGACY_ID = "109000000000000001";
const LEGACY_URI = `${ORIGIN}/ap/o/0f8fad5b-d9cb-469f-a165-70867728950e`;
const LEGACY_STAMP_HEX = "0123456789abcdef0123456789abcdef";
const EMOJI = {
  shortcode: "kopje",
  storage_key: "A".repeat(24) + "/full.png",
  category: null,
  visible_in_picker: true,
};

type Doc = Record<string, unknown>;
type Member = { id: string; username: string; email: string; uri: string; token: string };
type Line = { kind: string; data: Doc & { id?: string }; local?: Doc | null; counts?: Record<string, number> } & Doc;

let remote: Remote;
let outbound: Outbound;
let alice: Member;
let ben: Member;

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAYAAAAECAIAAAAiZtkUAAAAN0lEQVR4nAXBgQAAMAzEwOAU4iGK8ziDKESwdgc4uFh8KEKcuLHxRSPUqVtbX7XCOeeePd/p+QG+ICSRjfsSsAAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);

async function tokenFor(accountId: string): Promise<string> {
  const token = randomToken();
  await store().createToken({
    token_hash: await sha256Hex(token),
    client_id: CLIENT_ID,
    account_id: accountId,
    scopes: "read write follow",
    created_at: Date.now(),
  });
  return token;
}

async function member(name: string): Promise<Member> {
  const username = `local_${name}`;
  const email = `${username}@kopje.test`;
  await store().invitations({ add: { email, username } });
  const session = { token_hash: await sha256Hex(randomToken()), expires_at: Date.now() + 3_600_000 };
  await store().signIn(email, session, await wrappedKey(KEK));
  const id = (await store().account("username", username))?.id ?? "";
  return { id, username, email, uri: `${ORIGIN}/ap/users/${username}`, token: await tokenFor(id) };
}

const bearer = (who: Member) => ({ authorization: `Bearer ${who.token}` });

async function get<T>(path: string, who?: Member): Promise<T> {
  const response = await call(path, who === undefined ? {} : { headers: bearer(who) });
  expect(response.status, path).toBe(200);
  return response.json<T>();
}

async function send<T>(path: string, who: Member, json: unknown = {}, method = "POST"): Promise<T> {
  const response = await call(path, { json, method, headers: bearer(who) });
  expect(response.status, path).toBe(200);
  return response.json<T>();
}

async function upload(who: Member): Promise<MediaAttachment> {
  const body = new FormData();
  body.append("file", new File([PNG], "a.png", { type: "image/png" }));
  const request = new Request(`${ORIGIN}/api/v2/media`, { method: "POST", headers: bearer(who), body });
  const response = await exports.default.fetch(request);
  expect(response.status).toBe(200);
  return response.json<MediaAttachment>();
}

const publish = (who: Member, status: string, more: Doc = {}) =>
  send<Status>("/api/v1/statuses", who, { status, ...more });
const act = (who: Member, status: { id: string }, action: string) =>
  send<Status>(`/api/v1/statuses/${status.id}/${action}`, who);
const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

async function inbox(name: string, activity: Doc): Promise<void> {
  const response = await deliverSigned(remote, name, { "@context": AS, ...activity });
  expect(response.status, String(activity.id)).toBe(202);
}

async function noteBy(name: string, slug: string, more: Doc = {}): Promise<string> {
  const id = `${actorUri(name)}/statuses/${slug}`;
  const note = {
    id,
    type: "Note",
    attributedTo: actorUri(name),
    content: `<p>Note ${slug}</p>`,
    published: new Date().toISOString(),
    url: `${REMOTE}/@${name}/${slug}`,
    to: [PUBLIC],
    cc: [`${actorUri(name)}/followers`],
    ...more,
  };
  await inbox(name, { id: `${id}/activity`, type: "Create", object: note });
  return id;
}

async function resolved(name: string): Promise<Account> {
  const path = `/api/v2/search?resolve=true&type=accounts&q=@${name}@remote.example`;
  const [account] = (await get<{ accounts: Account[] }>(path, alice)).accounts;
  expect(account, name).toBeDefined();
  return account as Account;
}

const cachedId = async (uri: string, who: Member) => (await store().status(uri, who.id, "uri"))?.id ?? "";
const isCached = async (uri: string, who: Member) => (await store().status(uri, who.id, "uri")) !== null;

const adminHeaders = async () => ({
  "cf-access-jwt-assertion": await outbound.assertion(ADMIN_AUD, { common_name: SERVICE_TOKEN, sub: "" }),
});

async function exported(): Promise<{ response: Response; text: string; lines: Line[] }> {
  const response = await call("/admin/export", { origin: null, headers: await adminHeaders() });
  const text = new TextDecoder().decode(await response.arrayBuffer());
  const lines = text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Line);
  return { response, text, lines };
}

async function importing(dump: string, bindings: Partial<Env> = {}): Promise<{ status: number; body: Doc }> {
  const headers = { ...(await adminHeaders()), "content-type": "application/x-ndjson" };
  const init = { method: "POST", headers, body: dump };
  const request = new Request<unknown, IncomingRequestCfProperties>(`${ORIGIN}/admin/import`, init);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, { ...env, ...bindings }, ctx);
  await waitOnExecutionContext(ctx);
  return { status: response.status, body: await response.json<Doc>() };
}

const dumpOf = (lines: readonly Line[]) => lines.map((line) => `${JSON.stringify(line)}\n`).join("");

function altered(lines: readonly Line[], kind: string, change: (line: Line) => Line): string {
  const at = lines.findIndex((line) => line.kind === kind);
  return dumpOf(lines.map((line, index) => (index === at ? change(structuredClone(line)) : line)));
}

async function setUpAfresh(): Promise<void> {
  await runInDurableObject(store(), (_, state) => {
    const { sql } = state.storage;
    sql.exec(
      `UPDATE instance_config SET admin_account_id = NULL, title = 'Kopje', short_description = '', rules_json = '[]',
       custom_emojis_json = '[]', instance_wrapped_privkey = NULL, instance_pubkey_pem = NULL`,
    );
    sql.exec("DELETE FROM accounts");
    sql.exec("DELETE FROM invitations");
  });
  const owner = { ...(await wrappedKey(KEK)), username: "owner", email: OWNER_EMAIL };
  expect(await store().bootstrap("kopje.test", ACCESS, owner)).toBe(true);
}

const pemOf = async (path: string) =>
  (await (await call(path, { headers: AP_JSON })).json<{ publicKey: { publicKeyPem: string } }>()).publicKey
    .publicKeyPem;

async function views(): Promise<Record<string, unknown>> {
  const paths: [string, Member | undefined][] = [
    ["/api/v2/instance", undefined],
    ["/api/v1/custom_emojis", undefined],
    ["/api/v1/accounts/verify_credentials", alice],
    ["/api/v1/timelines/home?limit=40", alice],
    ["/api/v1/timelines/home?limit=40", ben],
    ["/api/v1/timelines/tag/kopjes", undefined],
    [`/api/v1/accounts/${alice.id}/statuses?pinned=true`, alice],
    ["/api/v1/bookmarks", ben],
    ["/api/v1/favourites", alice],
    ["/api/v1/lists", alice],
    ["/api/v2/filters", alice],
    ["/api/v1/conversations", ben],
    ["/api/v1/notifications?limit=40", alice],
    ["/api/v1/scheduled_statuses", alice],
    ["/api/v1/blocks", ben],
    ["/api/v1/mutes", alice],
    [`/api/v1/accounts/${alice.id}/followers`, alice],
    [`/api/v1/accounts/${alice.id}/following`, alice],
  ];
  const seen: Record<string, unknown> = {};
  for (const [path, who] of paths) {
    seen[`${path} ${who?.username ?? ""}`] = await get(path, who);
  }
  seen.keys = [
    await pemOf(`/ap/users/${alice.username}`),
    await pemOf(`/ap/users/${ben.username}`),
    await pemOf("/ap/actor"),
  ];
  return seen;
}

function travel(ms: number): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + ms);
}

const cronTrigger = exports.default as unknown as { scheduled(options: { cron: string }): Promise<unknown> };
const runCron = () => cronTrigger.scheduled({ cron: "*/5 * * * *" });

const r2Key = (media: MediaAttachment) => `files/${new URL(media.url ?? "").pathname.split("/")[2] ?? ""}/full`;
const isStored = async (media: MediaAttachment) => (await env.MEDIA.head(r2Key(media))) !== null;

const count = (query: string, ...args: (string | number)[]) =>
  runInDurableObject(store(), (_, state) => state.storage.sql.exec<{ n: number }>(query, ...args).one().n);

beforeAll(async () => {
  if ((await store().instance()).config.admin_account_id === null) {
    await store().bootstrap("kopje.test", {}, { ...(await wrappedKey(KEK)), username: "owner", email: OWNER_EMAIL });
  }
  await store().saveInstance({
    ...ACCESS,
    title: "Kopje Archive",
    short_description: "A backed up instance",
    rules_json: JSON.stringify([{ id: "1", text: "Be kind", hint: "" }]),
    custom_emojis_json: JSON.stringify([EMOJI]),
  });
  await store().createApp({
    client_id: CLIENT_ID,
    client_secret_hash: "unused",
    name: "Backup Client",
    website: null,
    redirect_uris_json: "[]",
    scopes: "read write follow",
    created_at: Date.now(),
  });
  outbound = await installOutbound();
  const accessFetch = globalThis.fetch;
  remote = await installRemote();
  const remoteFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    return new URL(request.url).host === TEAM ? accessFetch(request) : remoteFetch(request);
  });
  for (const name of ["rita", "sam", "tom"]) {
    addActor(remote, name);
  }
  alice = await member("alice");
  ben = await member("ben");
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the logical backup", () => {
  let dump: { text: string; lines: Line[] };
  let before: Record<string, unknown>;

  it("exports everything the instance holds as kopje-ndjson, counted by its trailer", async () => {
    const rita = await resolved("rita");
    const sam = await resolved("sam");
    await inbox("rita", { id: `${REMOTE}/activities/follow-alice`, type: "Follow", object: alice.uri });
    await send<Relationship>(`/api/v1/accounts/${alice.id}/follow`, ben);
    remote.queued.splice(0);
    await send<Relationship>(`/api/v1/accounts/${rita.id}/follow`, alice);
    const follow = remote.queued.splice(0).find((message) => message.activity.type === "Follow");
    await inbox("rita", { id: `${REMOTE}/activities/accept-alice`, type: "Accept", object: follow?.activity });
    await send<Relationship>(`/api/v1/accounts/${sam.id}/mute`, alice);
    await send<Relationship>(`/api/v1/accounts/${sam.id}/block`, ben);

    const media = await upload(alice);
    const first = await publish(alice, "Hello #Kopjes :kopje:", { media_ids: [media.id] });
    const reply = await publish(ben, `@${alice.username} welcome`, { in_reply_to_id: first.id });
    await act(ben, first, "reblog");
    await act(ben, first, "bookmark");
    await act(alice, first, "pin");
    await act(alice, reply, "favourite");
    const poll = await publish(alice, "Tea or coffee?", { poll: { options: ["Tea", "Coffee"], expires_in: 600 } });
    await send(`/api/v1/polls/${poll.id}/votes`, ben, { choices: [1] });
    await publish(ben, "Quoting", { quoted_status_id: first.id });
    const linked = await publish(alice, "Read https://example.com/story");
    const card = { url: "https://example.com/story", title: "A story", type: "link" };
    expect(await store().saveCard(linked.id, null, JSON.stringify(card))).toBe(true);
    await publish(alice, `@${ben.username} between us`, { visibility: "direct" });
    await publish(alice, "Later", { scheduled_at: inMinutes(60), media_ids: [(await upload(alice)).id] });
    const list = await send<{ id: string }>("/api/v1/lists", alice, { title: "Remote friends" });
    await send(`/api/v1/lists/${list.id}/accounts`, alice, { account_ids: [rita.id] });
    await send("/api/v2/filters", alice, {
      title: "Spoilers",
      context: ["home"],
      keywords_attributes: [{ keyword: "finale" }],
    });
    const liked = await noteBy("rita", "liked");
    await act(alice, { id: await cachedId(liked, alice) }, "favourite");
    await runInDurableObject(store(), (_, state) =>
      state.storage.sql.exec(
        `INSERT INTO statuses (
           id, uri, url, account_id, is_local, quote_id, quote_uri, quote_state, quote_approval_uri,
           content_html, visibility, created_at
         )
         VALUES (?, ?, ?, ?, 1, ?, ?, 'accepted', ?, '<p>From Kopje 0.10</p>', 'public', 1700000000000)`,
        LEGACY_ID,
        LEGACY_URI,
        `${ORIGIN}/@${alice.username}/${LEGACY_ID}`,
        alice.id,
        first.id,
        first.uri,
        `${alice.uri}/quote_authorizations/${LEGACY_STAMP_HEX}`,
      ),
    );
    remote.queued.splice(0);

    const { response, text, lines } = await exported();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(NDJSON);
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="kopje-backup.ndjson"');
    expect(text.endsWith("\n")).toBe(true);
    expect(lines[0]).toMatchObject({ kind: "header", format: "kopje-ndjson", version: 1, domain: "kopje.test" });
    const counted: Record<string, number> = {};
    for (const { kind } of lines.slice(1, -1)) {
      counted[kind] = (counted[kind] ?? 0) + 1;
    }
    expect(lines.at(-1)).toEqual({ kind: "trailer", counts: { ...counted, invitation: 0 } });
    expect(counted).toMatchObject({ instance: 1, account: 5, list: 1, scheduled_status: 1 });
    for (const kind of ["status", "media", "follow", "account_relation", "favourite", "notification", "status_flag"]) {
      expect(counted[kind], kind).toBeGreaterThan(0);
    }
    const accounts = lines.filter((line) => line.kind === "account");
    expect(accounts.filter((line) => line.local !== null).map((line) => line.data.username)).toEqual([
      "owner",
      alice.username,
      ben.username,
    ]);
    expect(text).not.toContain(alice.token);
    expect(lines.some((line) => ["web_session", "oauth_token", "tombstone"].includes(line.kind))).toBe(false);
    expect((await call("/admin/export")).status).toBe(403);

    dump = { text, lines };
    before = await views();
    expect((await importing(text)).status).toBe(409);
  });

  it("refuses a dump that is truncated, miscounted, malformed, of another domain, or of other keys", async () => {
    await setUpAfresh();
    const { lines, text } = dump;
    const set = (kind: string, change: (line: Line) => Doc) =>
      altered(lines, kind, (line) => ({ ...line, ...change(line) }));
    const refusals: [RegExp, string, Partial<Env>?][] = [
      [/no trailer/, dumpOf(lines.slice(0, -1))],
      [/not valid JSON/, text.slice(0, text.length - 40)],
      [/starts with exactly one header/, dumpOf(lines.slice(1))],
      [/counts do not match/, dumpOf(lines.filter((line) => line.data?.id !== LEGACY_ID))],
      [/Line 2 is not valid JSON/, text.replace('{"kind":"instance"', '{kind:"instance"')],
      [/not a valid record: data\.extra/, set("status", ({ data }) => ({ data: { ...data, extra: 1 } }))],
      [/not a valid record: data\.created_at/, set("status", ({ data }) => ({ data: { ...data, created_at: "now" } }))],
      [
        /every status that is not a boost, and no boost, has a url/,
        set("status", ({ data }) => ({ data: { ...data, url: null } })),
      ],
      [
        /every status that is not a boost, and no boost, has a url/,
        dumpOf(
          lines.map((line) =>
            line.kind === "status" && line.data?.reblog_of_id !== null
              ? { ...line, data: { ...line.data, url: `${ORIGIN}/boost` } }
              : line,
          ),
        ),
      ],
      [/FOREIGN KEY/, set("favourite", ({ data }) => ({ data: { ...data, status_id: "1" } }))],
      [/of other\.test, and this instance is kopje\.test/, set("header", () => ({ domain: "other.test" }))],
      [
        /no local account as the instance's admin/,
        set("account", ({ local }) => ({ local: { ...local, role: "user" } })).replace(
          /"admin_account_id":"\d+"/,
          '"admin_account_id":null',
        ),
      ],
      [/signing key of @owner/, set("account", ({ local }) => ({ local: { ...local, pubkey_pem: remote.pem } }))],
      [/signing key of @owner/, set("account", ({ data }) => ({ data: { ...data, public_key_pem: null } }))],
      [/does not unwrap the signing key/, text, { USER_KEK: "another-kek" }],
      [/USER_KEK is not set/, text, { USER_KEK: "" }],
    ];
    for (const [reason, body, bindings] of refusals) {
      const refused = await importing(body, bindings);
      expect(refused, String(reason)).toMatchObject({ status: 422, body: { error: expect.stringMatching(reason) } });
    }
    const { admin, members, statuses } = await store().instance();
    expect({ admin: admin?.username, members, statuses }).toEqual({
      admin: "owner",
      members: [OWNER_EMAIL],
      statuses: 0,
    });
    expect(await store().account("username", alice.username)).toBeNull();
  });

  it("restores the dump onto a freshly set up instance, as it was", async () => {
    const restored = await importing(dump.text);
    expect(restored).toEqual({ status: 200, body: { ok: true, counts: dump.lines.at(-1)?.counts } });
    expect((await exported()).lines.slice(1)).toEqual(dump.lines.slice(1));
    expect((await store().instance()).config).toMatchObject({
      ...ACCESS,
      domain: "kopje.test",
      title: "Kopje Archive",
    });

    alice.token = await tokenFor(alice.id);
    ben.token = await tokenFor(ben.id);
    expect(await views()).toEqual(before);
    expect((await importing(dump.text)).status).toBe(409);
  });

  it("signs as the restored accounts and mints ids above every restored one", async () => {
    const from = remote.requests.length;
    const fresh = await publish(alice, "After the restore");
    const highest = dump.lines
      .flatMap((line) => (typeof line.data?.id === "string" ? [BigInt(line.data.id)] : []))
      .reduce((max, id) => (id > max ? id : max), 0n);
    expect(BigInt(fresh.id)).toBeGreaterThan(highest);
    await drain(remote);
    const creates = delivered(remote, from).filter(({ activity }) => activity.type === "Create");
    expect(creates.map(({ inbox, signedBy }) => ({ inbox, signedBy }))).toEqual([
      { inbox: `${REMOTE}/inbox`, signedBy: alice.uri },
    ]);
  });

  it("serves a status and quote authorization of Kopje 0.10 at the URIs they were given", async () => {
    const stamp = await call(`/ap/users/${alice.username}/quote_authorizations/${LEGACY_STAMP_HEX}`, {
      headers: AP_JSON,
    });
    expect(stamp.status).toBe(200);
    expect(await stamp.json()).toMatchObject({
      id: `${alice.uri}/quote_authorizations/${LEGACY_STAMP_HEX}`,
      type: "QuoteAuthorization",
      attributedTo: alice.uri,
      interactingObject: LEGACY_URI,
    });
    const legacy = await call(new URL(LEGACY_URI).pathname, { headers: AP_JSON });
    expect(legacy.status).toBe(200);
    expect(legacy.headers.get("content-type")).toBe("application/activity+json; charset=utf-8");
    expect(await legacy.json()).toMatchObject({
      id: LEGACY_URI,
      type: "Note",
      attributedTo: alice.uri,
      content: "<p>From Kopje 0.10</p>",
      to: [PUBLIC],
    });
    expect((await call("/ap/o/00000000-0000-0000-0000-000000000000", { headers: AP_JSON })).status).toBe(404);
    await runInDurableObject(store(), (_, state) =>
      state.storage.sql.exec("UPDATE statuses SET visibility = 'private' WHERE id = ?", LEGACY_ID),
    );
    expect((await call(new URL(LEGACY_URI).pathname, { headers: AP_JSON })).status).toBe(404);
  });
});

describe("the daily garbage collection", () => {
  it("prunes what expired and what nothing refers to, and keeps the rest", async () => {
    const tom = await resolved("tom");
    const canQuote = { interactionPolicy: { canQuote: { automaticApproval: [PUBLIC] } } };
    const plain = await noteBy("rita", "plain");
    const liked = await noteBy("rita", "gc-liked");
    const saved = await noteBy("rita", "gc-saved");
    const answered = await noteBy("rita", "gc-answered");
    const quoted = await noteBy("rita", "gc-quoted", canQuote);
    const mention = { type: "Mention", href: alice.uri, name: `@${alice.username}@kopje.test` };
    const direct = await noteBy("rita", "gc-direct", { to: [alice.uri], cc: [], tag: [mention] });
    const deleted = await noteBy("rita", "gc-deleted");
    await inbox("rita", { id: `${deleted}#delete`, type: "Delete", object: deleted });
    await act(alice, { id: await cachedId(liked, alice) }, "favourite");
    await act(ben, { id: await cachedId(saved, ben) }, "bookmark");
    await publish(alice, "An answer", { in_reply_to_id: await cachedId(answered, alice) });
    await publish(alice, "A quote", { quoted_status_id: await cachedId(quoted, alice) });
    const boosted = await publish(alice, "Boost me");
    const announce = `${actorUri("rita")}/statuses/gc-boost/activity`;
    await inbox("rita", { id: announce, type: "Announce", object: boosted.uri, to: [PUBLIC], cc: [alice.uri] });

    const abandoned = await upload(alice);
    const kept = await upload(alice);
    await publish(alice, "Much later", {
      scheduled_at: new Date(Date.now() + 60 * DAY).toISOString(),
      media_ids: [kept.id],
    });
    const shown = await upload(alice);
    const edited = await publish(alice, "With a picture", { media_ids: [shown.id] });
    await send(`/api/v1/statuses/${edited.id}`, alice, { status: "Without it", media_ids: [] }, "PUT");
    const session = { token_hash: await sha256Hex(randomToken()), expires_at: Date.now() + 3_600_000 };
    await store().signIn(alice.email, session);
    expect(await count("SELECT count(*) AS n FROM tombstones")).toBe(1);

    await runCron();
    expect(await isCached(plain, alice)).toBe(true);
    expect(await isStored(abandoned)).toBe(true);

    travel(31 * DAY);
    const now = Date.now();
    await runCron();
    expect((await store().instance()).config.last_gc_at).toBe(now);
    expect(await isCached(plain, alice)).toBe(false);
    for (const uri of [liked, saved, answered, quoted, direct]) {
      expect(await isCached(uri, alice), uri).toBe(true);
    }
    expect(await get<Account[]>(`/api/v1/statuses/${boosted.id}/reblogged_by`, alice)).toMatchObject([
      { acct: "rita@remote.example" },
    ]);
    expect(await store().account("id", tom.id)).toBeNull();
    expect((await store().account("uri", actorUri("rita")))?.username).toBe("rita");
    expect((await store().account("uri", actorUri("sam")))?.username).toBe("sam");

    expect([await isStored(abandoned), await isStored(kept), await isStored(shown)]).toEqual([false, true, true]);
    const history = await get<StatusEdit[]>(`/api/v1/statuses/${edited.id}/history`, alice);
    expect(history[0]?.media_attachments).toMatchObject([{ id: shown.id }]);
    expect(await count("SELECT count(*) AS n FROM media_attachments WHERE id = ?", abandoned.id)).toBe(0);
    expect(await count("SELECT count(*) AS n FROM web_sessions WHERE expires_at <= ?", now)).toBe(0);
    expect(await count("SELECT count(*) AS n FROM tombstones")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM activity_dedup WHERE received_at <= ?", now - 7 * DAY)).toBe(0);
  });
});

describe("a dump converted from Kopje 0.10", () => {
  const AVATAR_KEY = `${"B".repeat(24)}/full.png`;
  const AVATAR_PREVIEW_KEY = `${"B".repeat(24)}/small.png`;
  const ORPHAN_KEY = `${"C".repeat(24)}/full.png`;
  const LIMITED_ID = "109000000000000002";
  const LIMITED_URI = `${ORIGIN}/ap/o/7c9e6679-7425-40de-944b-e07fc1f90ae7`;
  const PUBLIC_ID = "109000000000000003";
  const PUBLIC_URI = `${ORIGIN}/ap/o/3d6f0a2e-5b1c-4f7a-9e8d-2c4b6a8e0f13`;
  const STAMP_HEX = "fedcba9876543210fedcba9876543210";
  const WRITTEN_AT = 1_700_000_000_000;
  const r2 = (storedKey: string) => env.MEDIA.head(`files/${storedKey.replace(/\.png$/, "")}`);
  const statusCode = async (path: string, who?: Member) =>
    (await call(path, who === undefined ? {} : { headers: bearer(who) })).status;

  it("keeps its avatar through a collection, its limited post between its recipients, and its URIs", async () => {
    const cara = await member("cara");
    await send<Relationship>(`/api/v1/accounts/${alice.id}/follow`, cara);
    const quoted = await publish(alice, "Quoted in Kopje 0.10");
    const { lines } = await exported();
    for (const storedKey of [AVATAR_KEY, AVATAR_PREVIEW_KEY, ORPHAN_KEY, EMOJI.storage_key]) {
      await env.MEDIA.put(`files/${storedKey.replace(/\.png$/, "")}`, PNG, {
        httpMetadata: { contentType: "image/png" },
      });
    }

    const template = lines.find((line) => line.kind === "status" && line.data.id === quoted.id);
    const statusLine = (id: string, uri: string, html: string, more: Doc): Line => ({
      kind: "status",
      data: {
        ...template?.data,
        id,
        uri,
        url: `${ORIGIN}/@${alice.username}/${id}`,
        content_raw: "",
        content_html: html,
        edits_json: JSON.stringify([
          {
            content: html,
            spoiler_text: "",
            sensitive: false,
            created_at: new Date(WRITTEN_AT).toISOString(),
            poll: null,
            media_attachments: [],
            emojis: [],
          },
        ]),
        created_at: WRITTEN_AT,
        ...more,
      },
    });
    const mediaLine = (id: string, storageKey: string, previewKey: string | null): Line => ({
      kind: "media",
      data: {
        id,
        account_id: alice.id,
        status_id: null,
        position: 0,
        type: "image",
        mime_type: "image/png",
        storage_key: storageKey,
        preview_key: previewKey,
        remote_url: null,
        preview_remote_url: null,
        state: "ready",
        description: "",
        blurhash: null,
        meta_json: "{}",
        created_at: WRITTEN_AT,
      },
    });
    const benMention = {
      id: ben.id,
      username: ben.username,
      url: `${ORIGIN}/@${ben.username}`,
      acct: ben.username,
      uri: ben.uri,
    };
    const added = [
      mediaLine("109000000000000011", AVATAR_KEY, AVATAR_PREVIEW_KEY),
      mediaLine("109000000000000012", ORPHAN_KEY, null),
      mediaLine("109000000000000013", EMOJI.storage_key, null),
      statusLine(LIMITED_ID, LIMITED_URI, "<p>For Ben alone</p>", {
        visibility: "direct",
        mentions_json: JSON.stringify([benMention]),
      }),
      statusLine(PUBLIC_ID, PUBLIC_URI, "<p>A quote from Kopje 0.10</p>", {
        quote_id: quoted.id,
        quote_uri: quoted.uri,
        quote_state: "accepted",
        quote_approval_uri: `${alice.uri}/quote_authorizations/${STAMP_HEX}`,
      }),
    ];
    const converted = lines.slice(0, -1).map((line) => {
      const isAlice = line.kind === "account" && line.data.id === alice.id;
      return isAlice ? { ...line, data: { ...line.data, avatar_key: AVATAR_KEY } } : line;
    });
    const counts = { ...lines.at(-1)?.counts };
    counts.media = (counts.media ?? 0) + 3;
    counts.status = (counts.status ?? 0) + 2;

    await setUpAfresh();
    const imported = await importing(dumpOf([...converted, ...added, { kind: "trailer", counts } as Line]));
    expect(imported).toEqual({ status: 200, body: { ok: true, counts } });
    for (const who of [alice, ben, cara]) {
      who.token = await tokenFor(who.id);
    }

    const avatarUrl = `${ORIGIN}/media/${AVATAR_KEY}`;
    expect((await get<Account>("/api/v1/accounts/verify_credentials", alice)).avatar).toBe(avatarUrl);
    expect(await statusCode(`/media/${AVATAR_KEY}`)).toBe(200);

    const limited = await get<Status>(`/api/v1/statuses/${LIMITED_ID}`, ben);
    expect(limited).toMatchObject({ uri: LIMITED_URI, visibility: "direct", mentions: [{ id: ben.id }] });
    expect(await statusCode(`/api/v1/statuses/${LIMITED_ID}`, alice)).toBe(200);
    expect(await statusCode(`/api/v1/statuses/${LIMITED_ID}`, cara)).toBe(404);
    expect(await statusCode(`/api/v1/statuses/${LIMITED_ID}`)).toBe(404);
    expect((await call(new URL(LIMITED_URI).pathname, { headers: AP_JSON })).status).toBe(404);
    const listed = [
      ...(await get<Status[]>("/api/v1/timelines/home?limit=40", cara)),
      ...(await get<Status[]>(`/api/v1/accounts/${alice.id}/statuses?limit=40`, cara)),
    ];
    expect(listed.map((status) => status.id)).toContain(PUBLIC_ID);
    expect(listed.map((status) => status.id)).not.toContain(LIMITED_ID);

    const note = await call(new URL(PUBLIC_URI).pathname, { headers: AP_JSON });
    expect(note.status).toBe(200);
    expect(await note.json()).toMatchObject({ id: PUBLIC_URI, type: "Note", attributedTo: alice.uri, to: [PUBLIC] });
    const stamp = await call(`/ap/users/${alice.username}/quote_authorizations/${STAMP_HEX}`, { headers: AP_JSON });
    expect(stamp.status).toBe(200);
    expect(await stamp.json()).toMatchObject({ type: "QuoteAuthorization", interactingObject: PUBLIC_URI });

    const lastCollection = (await store().instance()).config.last_gc_at ?? Date.now();
    travel(lastCollection - Date.now() + 31 * DAY);
    const now = Date.now();
    await runCron();
    expect((await store().instance()).config.last_gc_at).toBe(now);
    expect(await r2(ORPHAN_KEY)).toBeNull();
    expect(await count("SELECT count(*) AS n FROM media_attachments WHERE storage_key = ?", ORPHAN_KEY)).toBe(0);
    expect(await r2(AVATAR_KEY)).not.toBeNull();
    expect(await r2(AVATAR_PREVIEW_KEY)).not.toBeNull();
    expect(await r2(EMOJI.storage_key)).not.toBeNull();
    expect(await count("SELECT count(*) AS n FROM media_attachments WHERE storage_key = ?", AVATAR_KEY)).toBe(1);
    expect(await statusCode(`/media/${AVATAR_KEY}`)).toBe(200);
    expect((await get<Account>("/api/v1/accounts/verify_credentials", alice)).avatar).toBe(avatarUrl);
  });
});

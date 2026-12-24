import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { Account, MediaAttachment, PreviewCard, Relationship, Status, StatusEdit } from "../src/mastodon/types";
import { wrappedKey } from "../src/security/key-wrap";
import { randomToken, sha256Hex } from "../src/security/tokens";
import worker from "../src/worker";
import {
  actorUri,
  addActor,
  delivered,
  deliverSigned,
  drain,
  getSigned,
  installRemote,
  PUBLIC,
  REMOTE,
  type Remote,
} from "./federation-support";
import {
  act,
  AS,
  bearer,
  bootInstance,
  CLIENT_ID,
  type Doc,
  get,
  KEK,
  legacyPem,
  type Member,
  member,
  PNG,
  publish,
  RFC7468_PEM,
  runCron,
  send,
  store,
  teardown,
  tokenFor,
  travel,
  upload,
} from "./harness";
import { assertStoreInvariants } from "./invariants";
import { call, installOutbound, ORIGIN, type Outbound, OWNER_EMAIL, SERVICE_TOKEN, TEAM } from "./support";

const ADMIN_AUD = "a".repeat(64);
const ACCESS = { access_team_domain: TEAM, access_admin_aud: ADMIN_AUD, service_token_client_id: SERVICE_TOKEN };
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
const RULE = { id: "1", text: "Be kind", hint: "" };
const CARD: PreviewCard = {
  url: "https://example.com/story",
  title: "A story",
  description: "",
  language: null,
  type: "link",
  author_name: "",
  author_url: "",
  provider_name: "",
  provider_url: "",
  html: "",
  width: 0,
  height: 0,
  image: null,
  image_description: "",
  embed_url: "",
  blurhash: null,
  published_at: null,
  authors: [],
};

type Line = { kind: string; data: Doc & { id?: string }; local?: Doc | null; counts?: Record<string, number> } & Doc;

let remote: Remote;
let outbound: Outbound;
let alice: Member;
let ben: Member;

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

function withSingleLineKeys(line: Line): Line {
  if (line.kind === "instance") {
    return { ...line, data: { ...line.data, instance_pubkey_pem: legacyPem(String(line.data.instance_pubkey_pem)) } };
  }
  if (line.kind !== "account" || line.local == null) {
    return line;
  }
  return {
    ...line,
    data: { ...line.data, public_key_pem: legacyPem(String(line.data.public_key_pem)) },
    local: { ...line.local, pubkey_pem: legacyPem(String(line.local.pubkey_pem)) },
  };
}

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

const servedKeys = (members: readonly Member[]) =>
  Promise.all(["/ap/actor", ...members.map((who) => `/ap/users/${who.username}`)].map(pemOf));

async function views(): Promise<Record<string, unknown>> {
  const paths: [string, Member | undefined][] = [
    ["/api/v1/instance", undefined],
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

const r2Key = (media: MediaAttachment) => `files/${new URL(media.url ?? "").pathname.split("/")[2] ?? ""}/full`;
const isStored = async (media: MediaAttachment) => (await env.MEDIA.head(r2Key(media))) !== null;

const count = (query: string, ...args: (string | number)[]) =>
  runInDurableObject(store(), (_, state) => state.storage.sql.exec<{ n: number }>(query, ...args).one().n);

beforeAll(async () => {
  await bootInstance();
  await store().saveInstance({
    ...ACCESS,
    title: "Kopje Archive",
    short_description: "A backed up instance",
    rules_json: JSON.stringify([RULE]),
    custom_emojis_json: JSON.stringify([EMOJI]),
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

afterAll(teardown);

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
    expect(await store().saveCard(linked.id, null, JSON.stringify(CARD))).toBe(true);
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
    await runInDurableObject(store(), (_, state) => {
      const { sql } = state.storage;
      sql.exec(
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
      );
      sql.exec("UPDATE accounts SET statuses_count = statuses_count + 1 WHERE id = ?", alice.id);
      sql.exec("UPDATE statuses SET quotes_count = quotes_count + 1 WHERE id = ?", first.id);
    });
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
    expect(before["/api/v1/instance "]).toMatchObject({ rules: [{ ...RULE, translations: {} }] });
    expect(before["/api/v2/instance "]).toMatchObject({ rules: [{ ...RULE, translations: {} }] });
    expect((await exported()).lines.find((line) => line.kind === "instance")?.data.rules_json).toBe(
      JSON.stringify([RULE]),
    );
    expect((await importing(dump.text)).status).toBe(409);
    await assertStoreInvariants();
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
    await runInDurableObject(store(), (_, state) => {
      const { sql } = state.storage;
      sql.exec(
        "UPDATE statuses SET quotes_count = quotes_count - 1 WHERE id = (SELECT quote_id FROM statuses WHERE id = ?)",
        LEGACY_ID,
      );
      sql.exec("UPDATE statuses SET visibility = 'private' WHERE id = ?", LEGACY_ID);
    });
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
    const registered = await (
      await call("/api/v1/apps", {
        method: "POST",
        json: { client_name: "Abandoned App", redirect_uris: "urn:ietf:wg:oauth:2.0:oob", scopes: "read" },
      })
    ).json<{ client_id: string; client_secret: string }>();
    const appGrant = await (
      await call("/oauth/token", {
        method: "POST",
        json: {
          grant_type: "client_credentials",
          client_id: registered.client_id,
          client_secret: registered.client_secret,
        },
      })
    ).json<{ access_token: string }>();
    await store().createCode({
      code_hash: await sha256Hex(randomToken()),
      client_id: registered.client_id,
      account_id: alice.id,
      redirect_uri: "urn:ietf:wg:oauth:2.0:oob",
      scopes: "read",
      code_challenge: null,
      created_at: Date.now(),
      expires_at: Date.now() + 600_000,
    });
    expect(await count("SELECT count(*) AS n FROM tombstones")).toBe(1);

    await runCron();
    expect(await isCached(plain, alice)).toBe(true);
    expect(await isStored(abandoned)).toBe(true);
    expect(
      (await call("/api/v1/apps/verify_credentials", { headers: bearer({ token: appGrant.access_token }) })).status,
    ).toBe(200);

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
    expect(await count("SELECT count(*) AS n FROM oauth_codes WHERE expires_at <= ?", now)).toBe(0);
    expect(await count("SELECT count(*) AS n FROM oauth_tokens WHERE account_id IS NULL")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM oauth_apps WHERE client_id = ?", registered.client_id)).toBe(0);
    expect(await count("SELECT count(*) AS n FROM oauth_apps WHERE client_id = ?", CLIENT_ID)).toBe(1);
    expect(
      (await call("/api/v1/apps/verify_credentials", { headers: bearer({ token: appGrant.access_token }) })).status,
    ).toBe(401);
    expect(await count("SELECT count(*) AS n FROM tombstones")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM activity_dedup WHERE received_at <= ?", now - 7 * DAY)).toBe(0);
    await assertStoreInvariants();
  });
});

describe("a dump converted from Kopje 0.10", () => {
  const key = (letter: string, file: string) => `${letter.repeat(24)}/${file}`;
  const AVATAR_KEY = key("B", "full.png");
  const AVATAR_PREVIEW_KEY = key("B", "small.png");
  const ORPHAN_KEY = key("C", "full.png");
  const SHOWN_KEY = key("D", "full.png");
  const SHOWN_PREVIEW_KEY = key("D", "small.png");
  const DETACHED_KEY = key("E", "full.png");
  const VIDEO_KEY = key("F", "full.mp4");
  const THUMBNAIL_KEY = key("G", "small.png");
  const STORED_KEYS = [
    AVATAR_KEY,
    AVATAR_PREVIEW_KEY,
    ORPHAN_KEY,
    SHOWN_KEY,
    SHOWN_PREVIEW_KEY,
    DETACHED_KEY,
    VIDEO_KEY,
    THUMBNAIL_KEY,
    EMOJI.storage_key,
  ];
  const LIMITED_ID = "109000000000000002";
  const LIMITED_URI = `${ORIGIN}/ap/o/7c9e6679-7425-40de-944b-e07fc1f90ae7`;
  const PUBLIC_ID = "109000000000000003";
  const PUBLIC_URI = `${ORIGIN}/ap/o/3d6f0a2e-5b1c-4f7a-9e8d-2c4b6a8e0f13`;
  const EDITED_ID = "109000000000000004";
  const EDITED_URI = `${ORIGIN}/ap/o/9b2d7f4c-1a3e-4c5b-8d6f-0e1a2b3c4d5e`;
  const FILM_ID = "109000000000000005";
  const FILM_URI = `${ORIGIN}/ap/o/5e4d3c2b-1a0f-4e9d-8c7b-6a5f4e3d2c1b`;
  const SHOWN_MEDIA_ID = "109000000000000014";
  const DETACHED_MEDIA_ID = "109000000000000015";
  const VIDEO_MEDIA_ID = "109000000000000016";
  const NORA_ID = "109000000000000021";
  const NORA_URI = `${REMOTE}/users/nora`;
  const STAMP_HEX = "fedcba9876543210fedcba9876543210";
  const WRITTEN_AT = 1_700_000_000_000;
  const EDITED_AT = WRITTEN_AT + 60_000;
  const BLURHASH = "LEHV6nWB2yk8pyo0adR*.7kCMdnj";
  const PICTURE_META = {
    original: { width: 6, height: 4, size: "6x4", aspect: 1.5 },
    small: { width: 6, height: 4, size: "6x4", aspect: 1.5 },
    focus: { x: 0.5, y: -0.25 },
  };
  const FILM_META = {
    original: { width: 1280, height: 720, size: "1280x720", aspect: 1280 / 720 },
    small: { width: 400, height: 225, size: "400x225", aspect: 400 / 225 },
  };
  const objectKey = (storedKey: string) => `files/${storedKey.replace(/\.[a-z0-9]+$/, "")}`;
  const r2 = (storedKey: string) => env.MEDIA.head(objectKey(storedKey));
  const statusCode = async (path: string, who?: Member) =>
    (await call(path, who === undefined ? {} : { headers: bearer(who) })).status;
  const mediaIds = (status: { media_attachments: MediaAttachment[] }) =>
    status.media_attachments.map((media) => media.id);

  let cara: Member;
  let dana: Member;
  let keys: string[];

  it("imports with the counters the converter recounted from the records it kept", async () => {
    cara = await member("cara");
    dana = await member("dana");
    keys = await servedKeys([alice, ben, cara, dana]);
    await send<Relationship>(`/api/v1/accounts/${alice.id}/follow`, cara);
    const quoted = await publish(alice, "Quoted in Kopje 0.10");
    const { lines } = await exported();
    for (const storedKey of STORED_KEYS) {
      await env.MEDIA.put(objectKey(storedKey), PNG, { httpMetadata: { contentType: "image/png" } });
    }

    const versionOf = (html: string, at: number, media: Doc[] = []) => ({
      content: html,
      spoiler_text: "",
      sensitive: false,
      created_at: new Date(at).toISOString(),
      poll: null,
      media_attachments: media,
      emojis: [],
    });
    const template = lines.find((line) => line.kind === "status" && line.data.id === quoted.id);
    const statusLine = (id: string, uri: string, html: string, more: Doc = {}): Line => ({
      kind: "status",
      data: {
        ...template?.data,
        id,
        uri,
        url: `${ORIGIN}/@${alice.username}/${id}`,
        content_raw: "",
        content_html: html,
        edits_json: JSON.stringify([versionOf(html, WRITTEN_AT)]),
        created_at: WRITTEN_AT,
        ...more,
      },
    });
    const mediaLine = (id: string, storageKey: string, previewKey: string | null, more: Doc = {}): Line => ({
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
        ...more,
      },
    });
    // A version keeps each attachment as the row it was while the status showed it.
    const shownBy = (statusId: string, media: Line) => ({ ...media.data, status_id: statusId, position: 0 });
    const accountLine = (uri: string) => lines.find((line) => line.kind === "account" && line.data.uri === uri);
    const mentionOf = (uri: string) => {
      const { id, username, domain, url } = accountLine(uri)?.data ?? {};
      const acct = typeof domain === "string" ? `${String(username)}@${domain}` : username;
      return { id, username, url, acct, uri };
    };
    const rita = accountLine(actorUri("rita"));
    const nora: Line = {
      kind: "account",
      data: { ...rita?.data, id: NORA_ID, username: "nora", uri: NORA_URI, url: NORA_URI, public_key_id: null },
      local: null,
    };
    const shown = mediaLine(SHOWN_MEDIA_ID, SHOWN_KEY, SHOWN_PREVIEW_KEY, {
      status_id: EDITED_ID,
      meta_json: JSON.stringify(PICTURE_META),
    });
    const detached = mediaLine(DETACHED_MEDIA_ID, DETACHED_KEY, null, { meta_json: JSON.stringify(PICTURE_META) });
    const video = mediaLine(VIDEO_MEDIA_ID, VIDEO_KEY, THUMBNAIL_KEY, {
      status_id: FILM_ID,
      type: "video",
      mime_type: "video/mp4",
      blurhash: BLURHASH,
      meta_json: JSON.stringify(FILM_META),
    });
    const added = [
      nora,
      mediaLine("109000000000000011", AVATAR_KEY, AVATAR_PREVIEW_KEY),
      mediaLine("109000000000000012", ORPHAN_KEY, null),
      mediaLine("109000000000000013", EMOJI.storage_key, null),
      shown,
      detached,
      video,
      statusLine(LIMITED_ID, LIMITED_URI, "<p>For Ben, Cara and Rita</p>", {
        visibility: "direct",
        mentions_json: JSON.stringify([
          mentionOf(ben.uri),
          { ...mentionOf(cara.uri), silent: true },
          { ...mentionOf(actorUri("rita")), silent: true },
        ]),
      }),
      statusLine(PUBLIC_ID, PUBLIC_URI, "<p>A quote from Kopje 0.10</p>", {
        quote_id: quoted.id,
        quote_uri: quoted.uri,
        quote_state: "accepted",
        quote_approval_uri: `${alice.uri}/quote_authorizations/${STAMP_HEX}`,
      }),
      statusLine(EDITED_ID, EDITED_URI, "<p>Edited in Kopje 0.10</p>", {
        edited_at: EDITED_AT,
        edits_json: JSON.stringify([
          versionOf("<p>Written in Kopje 0.10</p>", WRITTEN_AT, [shownBy(EDITED_ID, detached)]),
          versionOf("<p>Edited in Kopje 0.10</p>", EDITED_AT, [shownBy(EDITED_ID, shown)]),
        ]),
      }),
      statusLine(FILM_ID, FILM_URI, "<p>A film from Kopje 0.10</p>", {
        edits_json: JSON.stringify([versionOf("<p>A film from Kopje 0.10</p>", WRITTEN_AT, [shownBy(FILM_ID, video)])]),
      }),
    ];
    // The converter recounts from what it keeps: three public statuses of their author, and one accepted quote.
    const converted = lines.slice(0, -1).map((original) => {
      const line = withSingleLineKeys(original);
      if (line.kind === "account" && line.data.id === alice.id) {
        const statuses_count = Number(line.data.statuses_count) + 3;
        return { ...line, data: { ...line.data, avatar_key: AVATAR_KEY, statuses_count } };
      }
      if (line.kind === "status" && line.data.id === quoted.id) {
        return { ...line, data: { ...line.data, quotes_count: Number(line.data.quotes_count) + 1 } };
      }
      return line;
    });
    const counts = { ...lines.at(-1)?.counts };
    counts.account = (counts.account ?? 0) + 1;
    counts.media = (counts.media ?? 0) + 6;
    counts.status = (counts.status ?? 0) + 4;

    await setUpAfresh();
    const imported = await importing(dumpOf([...converted, ...added, { kind: "trailer", counts } as Line]));
    expect(imported).toEqual({ status: 200, body: { ok: true, counts } });
    await assertStoreInvariants();
    for (const who of [alice, ben, cara, dana]) {
      who.token = await tokenFor(who.id);
    }
  });

  it("presents its rules, its custom emoji and an account without a profile page as the wire contracts read them", async () => {
    const rules = [{ ...RULE, translations: {} }];
    expect(await get("/api/v1/instance")).toMatchObject({ rules });
    expect(await get("/api/v2/instance")).toMatchObject({ rules });

    const url = `${ORIGIN}/media/${EMOJI.storage_key}`;
    const emoji = { shortcode: EMOJI.shortcode, url, static_url: url, visible_in_picker: true };
    expect(await get("/api/v1/custom_emojis")).toEqual([emoji]);
    expect((await publish(alice, "Still :kopje: after the move")).emojis).toEqual([emoji]);

    expect(await get<Account>(`/api/v1/accounts/${NORA_ID}`, alice)).toMatchObject({
      acct: "nora@remote.example",
      uri: NORA_URI,
      url: NORA_URI,
    });
  });

  it("serves the public keys it kept on a single line wrapped to 64-character lines, and signs with them", async () => {
    const stored = (await exported()).lines.flatMap((line) => [
      ...(line.kind === "instance" ? [line.data.instance_pubkey_pem] : []),
      ...(line.kind === "account" && line.local != null ? [line.data.public_key_pem, line.local.pubkey_pem] : []),
    ]);
    for (const pem of stored) {
      expect(pem).toMatch(/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=]+\n-----END PUBLIC KEY-----$/);
    }
    expect(stored).toEqual(expect.arrayContaining(keys.map(legacyPem)));
    for (const key of keys) {
      expect(key).toMatch(RFC7468_PEM);
    }
    expect(await servedKeys([alice, ben, cara, dana])).toEqual(keys);

    remote.queued.splice(0);
    const from = remote.requests.length;
    await publish(alice, "Signed with a key kept on a single line");
    await drain(remote);
    expect(delivered(remote, from).map((sent) => sent.signedBy)).toContain(alice.uri);
  });

  it("keeps its avatar, its URIs and its quote authorization", async () => {
    const avatarUrl = `${ORIGIN}/media/${AVATAR_KEY}`;
    expect((await get<Account>("/api/v1/accounts/verify_credentials", alice)).avatar).toBe(avatarUrl);
    expect(await statusCode(`/media/${AVATAR_KEY}`)).toBe(200);

    const note = await call(new URL(PUBLIC_URI).pathname, { headers: AP_JSON });
    expect(note.status).toBe(200);
    expect(await note.json()).toMatchObject({ id: PUBLIC_URI, type: "Note", attributedTo: alice.uri, to: [PUBLIC] });
    const stamp = await call(`/ap/users/${alice.username}/quote_authorizations/${STAMP_HEX}`, { headers: AP_JSON });
    expect(stamp.status).toBe(200);
    expect(await stamp.json()).toMatchObject({ type: "QuoteAuthorization", interactingObject: PUBLIC_URI });
  });

  it("keeps a limited post between the accounts it addressed, and names only the one its text mentions", async () => {
    const path = `/api/v1/statuses/${LIMITED_ID}`;
    for (const reader of [alice, ben, cara]) {
      expect(await get<Status>(path, reader), reader.username).toMatchObject({
        uri: LIMITED_URI,
        visibility: "direct",
        mentions: [{ id: ben.id, acct: ben.username }],
      });
    }
    expect(await statusCode(path, dana)).toBe(404);
    expect(await statusCode(path)).toBe(404);
    expect((await call(new URL(LIMITED_URI).pathname, { headers: AP_JSON })).status).toBe(404);

    const note = await getSigned(remote, "rita", new URL(LIMITED_URI).pathname);
    expect(note.status).toBe(200);
    const mention = { type: "Mention", href: ben.uri, name: `@${ben.username}` };
    expect(await note.json()).toMatchObject({ id: LIMITED_URI, to: [ben.uri], cc: [], tag: [mention] });
    expect((await getSigned(remote, "sam", new URL(LIMITED_URI).pathname)).status).toBe(404);

    const listed = [
      ...(await get<Status[]>("/api/v1/timelines/home?limit=40", cara)),
      ...(await get<Status[]>(`/api/v1/accounts/${alice.id}/statuses?limit=40`, cara)),
    ];
    expect(listed.map((status) => status.id)).toContain(PUBLIC_ID);
    expect(listed.map((status) => status.id)).not.toContain(LIMITED_ID);
  });

  it("shows an edited post with the image it has now, and its first version with the one it had", async () => {
    const picture = { id: SHOWN_MEDIA_ID, url: `${ORIGIN}/media/${SHOWN_KEY}`, meta: PICTURE_META };
    const edited = await get<Status>(`/api/v1/statuses/${EDITED_ID}`, ben);
    expect(edited).toMatchObject({ edited_at: new Date(EDITED_AT).toISOString(), media_attachments: [picture] });
    expect(edited.media_attachments[0]?.preview_url).toBe(`${ORIGIN}/media/${SHOWN_PREVIEW_KEY}`);

    const note = await call(new URL(EDITED_URI).pathname, { headers: AP_JSON });
    expect(await note.json()).toMatchObject({
      id: EDITED_URI,
      attachment: [{ url: picture.url, width: 6, height: 4, focalPoint: [0.5, -0.25] }],
    });
    const withMedia = await get<Status[]>(`/api/v1/accounts/${alice.id}/statuses?only_media=true&limit=40`, ben);
    expect(withMedia.find((status) => status.id === EDITED_ID)?.media_attachments).toMatchObject([picture]);
    expect(withMedia.flatMap(mediaIds)).not.toContain(DETACHED_MEDIA_ID);

    const history = await get<StatusEdit[]>(`/api/v1/statuses/${EDITED_ID}/history`, ben);
    expect(history.map((version) => version.content)).toEqual([
      "<p>Written in Kopje 0.10</p>",
      "<p>Edited in Kopje 0.10</p>",
    ]);
    expect(history.map(mediaIds)).toEqual([[DETACHED_MEDIA_ID], [SHOWN_MEDIA_ID]]);
    expect(history[0]?.media_attachments[0]).toMatchObject({
      url: `${ORIGIN}/media/${DETACHED_KEY}`,
      meta: PICTURE_META,
    });
  });

  it("shows a video with the thumbnail its author uploaded for it", async () => {
    expect((await get<Status>(`/api/v1/statuses/${FILM_ID}`, ben)).media_attachments).toEqual([
      {
        id: VIDEO_MEDIA_ID,
        type: "video",
        url: `${ORIGIN}/media/${VIDEO_KEY}`,
        preview_url: `${ORIGIN}/media/${THUMBNAIL_KEY}`,
        remote_url: null,
        preview_remote_url: null,
        text_url: null,
        meta: FILM_META,
        description: null,
        blurhash: BLURHASH,
      },
    ]);
  });

  it("keeps through a collection every file a status, a version, an account or an emoji still shows", async () => {
    const lastCollection = (await store().instance()).config.last_gc_at ?? Date.now();
    travel(lastCollection - Date.now() + 31 * DAY);
    const now = Date.now();
    await runCron();
    expect((await store().instance()).config.last_gc_at).toBe(now);
    expect(await r2(ORPHAN_KEY)).toBeNull();
    expect(await count("SELECT count(*) AS n FROM media_attachments WHERE storage_key = ?", ORPHAN_KEY)).toBe(0);
    const kept = STORED_KEYS.filter((storedKey) => storedKey !== ORPHAN_KEY);
    for (const storedKey of kept) {
      expect(await r2(storedKey), storedKey).not.toBeNull();
    }
    for (const storageKey of [AVATAR_KEY, DETACHED_KEY, SHOWN_KEY, VIDEO_KEY]) {
      const rows = await count("SELECT count(*) AS n FROM media_attachments WHERE storage_key = ?", storageKey);
      expect(rows, storageKey).toBe(1);
    }
    expect(await statusCode(`/media/${AVATAR_KEY}`)).toBe(200);
    expect(await statusCode(`/media/${DETACHED_KEY}`)).toBe(200);
    expect((await get<Account>("/api/v1/accounts/verify_credentials", alice)).avatar).toBe(
      `${ORIGIN}/media/${AVATAR_KEY}`,
    );
    const history = await get<StatusEdit[]>(`/api/v1/statuses/${EDITED_ID}/history`, ben);
    expect(history.map(mediaIds)).toEqual([[DETACHED_MEDIA_ID], [SHOWN_MEDIA_ID]]);
    expect(mediaIds(await get<Status>(`/api/v1/statuses/${EDITED_ID}`, ben))).toEqual([SHOWN_MEDIA_ID]);
    await assertStoreInvariants();
  });
});

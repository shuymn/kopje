import { runInDurableObject } from "cloudflare:test";

import {
  type AdminAnnouncement,
  ANNOUNCEMENT_CONTENT_BYTES,
  type AnnouncementInput,
  MAX_ANNOUNCEMENT_MENTIONS,
  MAX_ANNOUNCEMENT_TAGS,
  MENTION_DOMAIN_BYTES,
} from "../src/domain/announcements";
import { jsonBytes } from "../src/domain/answer-budget";
import { PROFILE_URL_LIMIT, USERNAME_LIMIT } from "../src/domain/profile-bounds";
import { MAX_TAG_LENGTH, TAG_NAME_BYTES } from "../src/domain/status-bounds";
import type { ImportAuthority } from "../src/platform/store-admin";
import type { StoreStub } from "../src/platform/store-client";
import {
  EMOJI_URL_LIMIT,
  MAX_LIVE_ANNOUNCEMENTS,
  MAX_REACTION_NAMES,
  REACTION_NAME_BYTES,
  STATUS_EMOJIS_BYTES,
} from "../src/platform/stored-bounds";
import { type ApiHarness, bearer, seedAccount, sql } from "./api-helpers";
import { BUILD } from "./helpers";
import { ACCESS, setAccess } from "./ops-helpers";
import { community } from "./status-helpers";

const DEFAULTS: AnnouncementInput = { text: "hello", startsAt: null, endsAt: null, allDay: false, scheduledAt: null };

export function announcementAdmin(store: StoreStub, authority: ImportAuthority = ACCESS) {
  const ok = <T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> => {
    if (!result.ok) {
      throw new Error(`refused: ${JSON.stringify(result)}`);
    }
    return result as Extract<T, { ok: true }>;
  };
  return {
    create: async (input: Partial<AnnouncementInput> = {}): Promise<AdminAnnouncement> =>
      ok(await store.createAnnouncement(BUILD, { authority, ...DEFAULTS, ...input })).announcement,
    update: async (id: string, changes: Partial<AnnouncementInput>) =>
      ok(await store.updateAnnouncement(BUILD, { authority, id, changes })).announcement,
    publish: async (id: string) => ok(await store.publishAnnouncement(BUILD, { authority, id })).announcement,
    unpublish: async (id: string) => ok(await store.unpublishAnnouncement(BUILD, { authority, id })).announcement,
    remove: async (id: string) => ok(await store.deleteAnnouncement(BUILD, { authority, id })).deleted,
  };
}

export async function announcementHarness<const N extends string>(names: readonly N[], scope?: string) {
  const h = await community(names, scope);
  await setAccess(h.store, { access_team_domain: h.team.teamDomain });
  const authority = { ...ACCESS, teamDomain: h.team.teamDomain };
  return { ...h, authority, admin: announcementAdmin(h.store, authority) };
}

export type Sent = { status: number; body: unknown };

export async function send(
  h: Pick<ApiHarness, "request">,
  method: string,
  path: string,
  token?: string,
): Promise<Sent> {
  const response = await h.request(path, token === undefined ? { method } : bearer(token, { method }));
  return { status: response.status, body: await response.json<unknown>() };
}

export function reactionPath(id: string, name: string): string {
  return `/api/v1/announcements/${id}/reactions/${encodeURIComponent(name)}`;
}

export const T0 = "2026-10-12T00:00:00.000Z";

export async function seedAnnouncement(
  store: StoreStub,
  row: { id: string; text: string } & Partial<Record<string, string | number | null>>,
): Promise<string> {
  const values = {
    published: 1,
    published_at: T0,
    created_at: T0,
    updated_at: T0,
    ...row,
  };
  const columns = Object.keys(values);
  await runInDurableObject(store, (_instance, state) => {
    state.storage.sql.exec(
      `INSERT INTO announcements (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      ...Object.values(values),
    );
  });
  return row.id;
}

async function widestAccount(store: StoreStub, i: number, username: string, domain: string): Promise<void> {
  const account = await seedAccount(store, { username, domain });
  const prefix = `https://${(i + 10).toString(36)}/?`;
  await sql(
    store,
    "UPDATE accounts SET url = ? WHERE id = ?",
    `${prefix}${"\\".repeat(2048 - prefix.length)}`,
    account,
  );
}

// The widest mentions a 10,000-byte text reaches (RES-3).
export async function mentionFill(store: StoreStub, count = 16, first = 0): Promise<string> {
  const label = (c: string, n: number) => c.repeat(n);
  const domain = (i: number) =>
    [`${String(i).padStart(2, "0")}${label("d", 60)}`, label("e", 60), label("f", 60), label("g", 60), label("h", 60)]
      .concat(label("i", 55), "example")
      .join(".")
      .slice(0, i === first ? 368 : 367);
  const username = (i: number) => `${String(i).padStart(2, "0")}${"u".repeat(253)}`;
  const refs: string[] = [];
  for (let i = first; i < first + count; i++) {
    await widestAccount(store, i, username(i), domain(i));
    refs.push(`@${username(i)}@${domain(i)}`);
  }
  return refs.join(" ");
}

// The widest hashtags (RES-3): NFKC makes 85 U+0F77 into 256 code units of three bytes (U+0FB2 U+0F71 U+0F80).
export function tagFill(count = 16): string {
  return Array.from({ length: count }, (_, i) => `#${String.fromCharCode(0x4e00 + i)}${"\u0F77".repeat(85)}`).join(" ");
}

// RES-3: the maximum of each presented part, derived from the column and presenter caps at worst JSON escaping, never
// from a fill.
export function derivedAnnouncementMaxima() {
  const x = (n: number, c = "x") => c.repeat(n);
  const username = x(USERNAME_LIMIT, "u");
  const mention = {
    id: x(18, "1"),
    username,
    url: x(PROFILE_URL_LIMIT, "\\"),
    acct: `${username}@${x(MENTION_DOMAIN_BYTES, "d")}`,
  };
  const name = x(Math.min(MAX_TAG_LENGTH, Math.floor(TAG_NAME_BYTES / 3)), "\u65e5");
  const tag = { name, url: `https://${x(253, "h")}/tags/${encodeURIComponent(name)}` };
  const count = Number.MAX_SAFE_INTEGER;
  const custom = {
    name: x(REACTION_NAME_BYTES, "s"),
    count,
    me: false,
    url: x(EMOJI_URL_LIMIT),
    static_url: x(EMOJI_URL_LIMIT),
  };
  const unicode = { name: x(REACTION_NAME_BYTES, "\ufffd"), count, me: false };
  const reaction = jsonBytes(custom) >= jsonBytes(unicode) ? custom : unicode;
  const time = x(24);
  const rest =
    jsonBytes({
      id: x(18, "1"),
      content: "",
      starts_at: time,
      ends_at: time,
      all_day: false,
      published_at: time,
      updated_at: time,
      reactions_allowed: true,
      read: false,
      mentions: [],
      statuses: [],
      tags: [],
      emojis: [],
      reactions: [],
    }) -
    jsonBytes("") -
    4 * jsonBytes([]);
  const parts = {
    content: ANNOUNCEMENT_CONTENT_BYTES,
    mentions: jsonBytes(Array.from({ length: MAX_ANNOUNCEMENT_MENTIONS }, () => mention)),
    tags: jsonBytes(Array.from({ length: MAX_ANNOUNCEMENT_TAGS }, () => tag)),
    emojis: STATUS_EMOJIS_BYTES,
    reactions: jsonBytes(Array.from({ length: MAX_REACTION_NAMES }, () => reaction)),
    rest,
  };
  const entity = Object.values(parts).reduce((a, b) => a + b, 0);
  return { parts, entity, list: MAX_LIVE_ANNOUNCEMENTS * entity + MAX_LIVE_ANNOUNCEMENTS + 1, stream: 2 * entity + 2 };
}

// The widest IDN mentions: a domain of 120 "é." labels, which URL.hostname makes punycode of 966 ASCII bytes.
export async function idnMentionFill(store: StoreStub): Promise<string> {
  const spelled = `${"\u00e9.".repeat(120)}a.test`;
  const domain = new URL(`https://${spelled}`).hostname;
  const refs: string[] = [];
  for (let i = 0; i < 16; i++) {
    const username = `${String(i).padStart(2, "0")}${"u".repeat(253)}`;
    await widestAccount(store, i, username, domain);
    refs.push(`@${username}@${spelled}`);
  }
  return refs.join(" ");
}

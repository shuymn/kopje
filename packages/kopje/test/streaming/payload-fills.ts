import { runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";

import { Db } from "../../src/db/sql";
import { MAX_DISPLAY_NAME } from "../../src/domain/accounts";
import { MAX_OPTION_CHARS, MAX_OPTIONS, writePoll } from "../../src/domain/polls";
import { postStatus } from "../../src/domain/scheduled-statuses";
import { MAX_STATUS_MEDIA } from "../../src/domain/status-bounds";
import { MAX_RAW_LENGTH } from "../../src/domain/status-text";
import { utf8Length } from "../../src/platform/dump-format";
import {
  MAX_FIELD_NAME,
  MAX_FIELD_VALUE,
  MAX_FIELDS,
  MAX_MEDIA_DESCRIPTION_LENGTH,
} from "../../src/platform/stored-bounds";
import { sha256Hex } from "../../src/security/tokens";
import { type ApiHarness, bearer, json, sql } from "../api-helpers";
import { NOW } from "../app-helpers";
import { PLAIN_NOTE, WIDEST_NOTE } from "../note-fills";
import type { User } from "../status-helpers";

// The fills of docs/mastodon-deviations.md's "Streaming." entry.

const CLUSTER = `あ${"゙".repeat(19)}`;
const HALF = CLUSTER.repeat(MAX_RAW_LENGTH / 2 / CLUSTER.length);
// A URL of `length` code units: https://example.com/ padded with '&', which the link's href and shown text each
// escape to `&amp;` (status-text.ts linkHtml).
const link = (length: number) => "https://example.com/".padEnd(length, "&");

export type Fill = {
  text: string;
  spoiler: string;
  field: { name: string; value: string };
  note: string;
  choices: string[];
};

const PLAIN_PROFILE = { name: "あ".repeat(MAX_FIELD_NAME), value: "あ".repeat(MAX_FIELD_VALUE) };
const PLAIN_CHOICES = Array.from({ length: MAX_OPTIONS }, (_, i) => `${i}${"あ".repeat(MAX_OPTION_CHARS - 1)}`);

export const FILLS = {
  plain: { text: HALF, spoiler: HALF, field: PLAIN_PROFILE, note: PLAIN_NOTE, choices: PLAIN_CHOICES },
  links: {
    text: [link(3332), link(3333), link(3333)].join(" "),
    spoiler: "",
    field: PLAIN_PROFILE,
    note: PLAIN_NOTE,
    choices: PLAIN_CHOICES,
  },
  every: {
    text: [link(3332), link(3333), link(3333)].join(" "),
    spoiler: "",
    field: { name: "&".repeat(MAX_FIELD_NAME), value: link(MAX_FIELD_VALUE) },
    note: WIDEST_NOTE,
    choices: Array.from({ length: MAX_OPTIONS }, (_, i) => `${i}${'"'.repeat(MAX_OPTION_CHARS - 1)}`),
  },
} as const satisfies Record<string, Fill>;

export const described = (char: string): string[] =>
  Array.from({ length: MAX_STATUS_MEDIA }, () => char.repeat(MAX_MEDIA_DESCRIPTION_LENGTH));

export const encodedTwice = (text: string): number => utf8Length(JSON.stringify(JSON.stringify(text).slice(1, -1))) - 2;

export const payloadBytes = (presentedJson: string): number => utf8Length(JSON.stringify(presentedJson));

export async function fillProfile(h: ApiHarness, user: User, fill: Fill): Promise<void> {
  const response = await h.request(
    "/api/v1/accounts/update_credentials",
    bearer(user.token, {
      ...json({
        display_name: "あ".repeat(MAX_DISPLAY_NAME),
        note: fill.note,
        fields_attributes: Array.from({ length: MAX_FIELDS }, (_, i) => ({
          ...fill.field,
          name: `${i}${fill.field.name.slice(1)}`,
        })),
      }),
      method: "PATCH",
    }),
  );
  expect(response.status, await response.clone().text()).toBe(200);
}

let nextMedia = 810000000000000000n;

export async function describedMedia(h: ApiHarness, user: User, descriptions: readonly string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const description of descriptions) {
    const id = String(nextMedia++);
    await sql(
      h.store,
      `INSERT INTO media_attachments (id, account_id, type, url, file_token, processed, gc_at)
			VALUES (?1, ?2, 'image', 'https://kopje.test/files/t' || ?1 || '/full', 't' || ?1, 1, ?3)`,
      id,
      user.id,
      new Date(Date.now() + 86_400_000).toISOString(),
    );
    const response = await h.request(
      `/api/v1/media/${id}`,
      bearer(user.token, json({ description }, { method: "PUT" })),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    ids.push(id);
  }
  return ids;
}

export function postedId(
  state: DurableObjectState,
  tokenHash: string,
  post: { text: string; spoilerText: string; mediaIds: readonly string[]; quoted?: string | undefined },
): string {
  const result = postStatus.run(
    state.storage.sql,
    {
      credential: { tokenHash, scope: "write:statuses", now: NOW },
      text: post.text,
      spoilerText: post.spoilerText,
      visibility: "public",
      mediaIds: [...post.mediaIds],
      ...(post.quoted === undefined ? {} : { quotedStatusId: post.quoted }),
      objectId: crypto.randomUUID(),
      now: NOW,
      storeNow: NOW,
      present: { origin: "https://kopje.test" },
    },
    (fn) => state.storage.transactionSync(fn),
  );
  const posted = result.status === "ok" ? result.value : result;
  if (posted.status !== "ok" || !("value" in posted) || !("id" in posted.value)) {
    throw new Error(`not posted: ${JSON.stringify(posted)}`);
  }
  return posted.value.id;
}

export async function writeFilled(
  h: ApiHarness,
  user: User,
  fill: Fill,
  media: readonly string[],
  quoted?: string,
): Promise<string> {
  const tokenHash = await sha256Hex(user.token);
  return runInDurableObject(h.store, (_instance, state) => {
    const id = postedId(state, tokenHash, { text: fill.text, spoilerText: fill.spoiler, mediaIds: media, quoted });
    const options = [...fill.choices];
    const poll = { options, expiresIn: 86_400, multiple: false, hideTotals: false, sent: { options, multiple: false } };
    writePoll(new Db(state.storage.sql), id, poll, NOW - 2 * 86_400_000);
    return id;
  });
}

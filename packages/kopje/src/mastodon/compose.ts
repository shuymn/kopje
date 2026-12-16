import type { AccountHandle, StatusDraft, StoredAccount } from "../core/model";
import { statusVersion, type StoredMention } from "../core/stored";
import { coreStore } from "../db/core-store";
import { resolveRemote } from "../federation/remote";
import { flag, listOf } from "./http";
import { acctOf } from "./presenters";
import { handleKey, MAX_STATUS_CHARACTERS, parseStatusText, statusHtml, statusLength } from "./text";
import { MAX_RAW_LENGTH, type Tag } from "./types";

// A local status's text from a create or edit request to the draft CoreStore saves.

export type ComposeDefaults = { spoilerText: string; sensitive: boolean; language: string | null };

export type Composed = {
  text: string;
  spoilerText: string;
  sensitive: boolean;
  language: string | null;
  mediaIds: string[];
};

// An ISO 639 code of two or three letters, with an optional region or script (zh-TW, sr-Latn).
const LANGUAGE = /^[a-z]{2,3}(?:-[a-z]{2,4})?$/i;

const lines = (text: string) => text.replace(/\r\n?/g, "\n");

export const MAX_STATUS_MEDIA = 4;

// The fields as Mastodon's PostStatusService and UpdateStatusService read them: a field the request leaves out keeps
// its default, a content warning marks the status sensitive, and a language that is no code falls back. A status
// with media needs no text; one that names no media_ids has none, also after an edit.
export function composed(form: Record<string, string>, defaults: ComposeDefaults): Composed | { error: string } {
  const text = lines(form.status ?? "");
  const spoilerText = lines(form.spoiler_text ?? defaults.spoilerText);
  const mediaIds = listOf(form, "media_ids");
  if (mediaIds.length > MAX_STATUS_MEDIA) {
    return { error: `Cannot attach more than ${MAX_STATUS_MEDIA} files` };
  }
  if (text.trim() === "" && mediaIds.length === 0) {
    return { error: "Text can't be blank" };
  }
  const tooLong = text.length + spoilerText.length > MAX_RAW_LENGTH;
  if (tooLong || statusLength(parseStatusText(text), spoilerText) > MAX_STATUS_CHARACTERS) {
    return { error: `Text character limit of ${MAX_STATUS_CHARACTERS} exceeded` };
  }
  const sensitive = form.sensitive === undefined ? defaults.sensitive : flag(form.sensitive);
  const language = form.language !== undefined && LANGUAGE.test(form.language) ? form.language : defaults.language;
  return { text, spoilerText, sensitive: sensitive || spoilerText !== "", language, mediaIds };
}

// A status asks other servers for this many of the accounts it mentions at most.
const MAX_RESOLVED_MENTIONS = 5;

// The accounts CoreStore knows among the handles, after asking their servers for the first few it does not know:
// a mention of an account nobody here has met still links to it and reaches it. A failed lookup leaves a mention text.
async function mentionedAccounts(env: Env, handles: AccountHandle[], domain: string): Promise<StoredAccount[]> {
  if (handles.length === 0) {
    return [];
  }
  const store = coreStore(env);
  const known = await store.accountsNamed(handles);
  const cached = new Set(known.map(handleKey));
  const unknown = handles.flatMap((handle) =>
    handle.domain === null || cached.has(handleKey(handle)) ? [] : [`@${handle.username}@${handle.domain}`],
  );
  if (unknown.length === 0) {
    return known;
  }
  const asked = unknown.slice(0, MAX_RESOLVED_MENTIONS);
  await Promise.all(asked.map((address) => resolveRemote(env, address, domain, null)));
  return store.accountsNamed(handles);
}

// Renders the text for the instance at `domain`, linking each mention of an account CoreStore knows. A mention that
// names this domain is a local account's.
export async function draftOf(env: Env, composed: Composed, domain: string) {
  const { text, spoilerText, sensitive, language, mediaIds } = composed;
  const parsed = parseStatusText(text);
  const local = (handle: AccountHandle) => (handle.domain === domain ? { ...handle, domain: null } : handle);
  const handles = parsed.mentions.map(local);
  const known = await mentionedAccounts(env, handles, domain);
  const accounts = new Map<string, StoredAccount>(known.map((account) => [handleKey(account), account]));
  const html = statusHtml(parsed, { domain, mention: (handle) => accounts.get(handleKey(local(handle))) });
  const mentions: StoredMention[] = [...accounts.values()].map((account) => ({
    id: account.id,
    username: account.username,
    url: account.url,
    acct: acctOf(account),
    uri: account.uri,
  }));
  const tags: Tag[] = parsed.tags.map((name) => ({
    name,
    url: `https://${domain}/tags/${encodeURIComponent(name)}`,
  }));
  const at = Date.now();
  const draft: StatusDraft = {
    content: {
      content_raw: text,
      content_html: html,
      spoiler_text: spoilerText,
      sensitive: sensitive ? 1 : 0,
      language,
      mentions_json: JSON.stringify(mentions),
      tags_json: JSON.stringify(tags),
    },
    tags: parsed.tags,
    mediaIds,
    version: statusVersion({ html, spoilerText, sensitive }, at),
    at,
  };
  return draft;
}

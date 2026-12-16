import type { StatusDraft, StoredAccount } from "../core/model";
import { coreStore } from "../db/core-store";
import { flag } from "./http";
import { acctOf, statusVersion } from "./presenters";
import { handleKey, MAX_STATUS_CHARACTERS, parseStatusText, statusHtml, statusLength } from "./text";
import { MAX_RAW_LENGTH, type Mention, type Tag } from "./types";

// A local status's text from a create or edit request to the draft CoreStore saves.

export type ComposeDefaults = { spoilerText: string; sensitive: boolean; language: string | null };

export type Composed = { text: string; spoilerText: string; sensitive: boolean; language: string | null };

// An ISO 639 code of two or three letters, with an optional region or script (zh-TW, sr-Latn).
const LANGUAGE = /^[a-z]{2,3}(?:-[a-z]{2,4})?$/i;

const lines = (text: string) => text.replace(/\r\n?/g, "\n");

// The fields as Mastodon's PostStatusService and UpdateStatusService read them: a field the request leaves out keeps
// its default, a content warning marks the status sensitive, and a language that is no code falls back.
export function composed(form: Record<string, string>, defaults: ComposeDefaults): Composed | { error: string } {
  const text = lines(form.status ?? "");
  const spoilerText = lines(form.spoiler_text ?? defaults.spoilerText);
  if (text.trim() === "") {
    return { error: "Text can't be blank" };
  }
  const tooLong = text.length + spoilerText.length > MAX_RAW_LENGTH;
  if (tooLong || statusLength(parseStatusText(text), spoilerText) > MAX_STATUS_CHARACTERS) {
    return { error: `Text character limit of ${MAX_STATUS_CHARACTERS} exceeded` };
  }
  const sensitive = form.sensitive === undefined ? defaults.sensitive : flag(form.sensitive);
  const language = form.language !== undefined && LANGUAGE.test(form.language) ? form.language : defaults.language;
  return { text, spoilerText, sensitive: sensitive || spoilerText !== "", language };
}

// Renders the text for the instance at `domain`, linking each mention of an account CoreStore knows. A mention that
// names this domain is a local account's.
export async function draftOf(env: Env, { text, spoilerText, sensitive, language }: Composed, domain: string) {
  const parsed = parseStatusText(text);
  const local = (handle: { username: string; domain: string | null }) =>
    handle.domain === domain ? { ...handle, domain: null } : handle;
  const handles = parsed.mentions.map(local);
  const known = handles.length === 0 ? [] : await coreStore(env).accountsNamed(handles);
  const accounts = new Map<string, StoredAccount>(known.map((account) => [handleKey(account), account]));
  const html = statusHtml(parsed, { domain, mention: (handle) => accounts.get(handleKey(local(handle))) });
  const mentions: Mention[] = [...accounts.values()].map((account) => ({
    id: account.id,
    username: account.username,
    url: account.url,
    acct: acctOf(account),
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
    version: statusVersion({ html, spoilerText, sensitive }, at),
    at,
  };
  return draft;
}

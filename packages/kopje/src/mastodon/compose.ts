import type { AccountHandle, StatusDraft, StoredAccount } from "../core/model";
import type { QuotePolicy } from "../core/quotes";
import { statusVersion, type StoredMention } from "../core/stored";
import { coreStore } from "../db/core-store";
import { resolveRemote } from "../federation/remote";
import { emojisIn } from "./emojis";
import { domainOf, flag, listOf } from "./http";
import { acctOf } from "./presenters";
import { handleKey, MAX_STATUS_CHARACTERS, parseStatusText, statusHtml, statusLength } from "./text";
import { MAX_RAW_LENGTH, POLL_LIMITS, type Tag } from "./types";

// A local status's text from a create or edit request to the draft CoreStore saves.

export type ComposeDefaults = { spoilerText: string; sensitive: boolean; language: string | null; quoting: boolean };

export type DraftQuote = { policy: QuotePolicy | null; inlineHtml: string };

const NO_QUOTE: DraftQuote = { policy: null, inlineHtml: "" };

// A poll's choices and how long it runs, in seconds.
export type PollFields = { options: string[]; expiresIn: number; multiple: boolean; hideTotals: boolean };

export type Composed = {
  text: string;
  spoilerText: string;
  sensitive: boolean;
  language: string | null;
  mediaIds: string[];
  poll: PollFields | null;
};

// An ISO 639 code of two or three letters, with an optional region or script (zh-TW, sr-Latn).
const LANGUAGE = /^[a-z]{2,3}(?:-[a-z]{2,4})?$/i;

const lines = (text: string) => text.replace(/\r\n?/g, "\n");

export const MAX_STATUS_MEDIA = 4;

// The poll a request asks for as Mastodon's PollValidator reads it: blank choices are left out, and what is left is
// two to four different ones. null for a request without one.
function pollFields(form: Record<string, string>): PollFields | { error: string } | null {
  if (!Object.keys(form).some((key) => key.startsWith("poll["))) {
    return null;
  }
  const limits = POLL_LIMITS;
  const options = listOf(form, "poll\\[options\\]")
    .map((option) => option.trim())
    .filter((option) => option !== "");
  if (options.length < 2) {
    return { error: "Options must have more than one item" };
  }
  if (options.length > limits.max_options) {
    return { error: `Options can't contain more than ${limits.max_options} items` };
  }
  if (options.some((option) => [...option].length > limits.max_characters_per_option)) {
    return { error: `Options cannot be longer than ${limits.max_characters_per_option} characters each` };
  }
  if (new Set(options).size < options.length) {
    return { error: "Options contain duplicate items" };
  }
  const expiresIn = Number(form["poll[expires_in]"] ?? "");
  if (!Number.isInteger(expiresIn) || expiresIn < limits.min_expiration || expiresIn > limits.max_expiration) {
    return { error: `Expires in must be between ${limits.min_expiration} and ${limits.max_expiration} seconds` };
  }
  return { options, expiresIn, multiple: flag(form["poll[multiple]"]), hideTotals: flag(form["poll[hide_totals]"]) };
}

// The fields as Mastodon's PostStatusService and UpdateStatusService read them: a field the request leaves out keeps
// its default, a content warning marks the status sensitive, and a language that is no code falls back. A status
// with media or a quote needs no text; one that names no media_ids has none, also after an edit, and likewise one
// that asks for no poll. A status has a poll or media, never both.
export function composed(form: Record<string, string>, defaults: ComposeDefaults): Composed | { error: string } {
  const text = lines(form.status ?? "");
  const spoilerText = lines(form.spoiler_text ?? defaults.spoilerText);
  const mediaIds = listOf(form, "media_ids");
  if (mediaIds.length > MAX_STATUS_MEDIA) {
    return { error: `Cannot attach more than ${MAX_STATUS_MEDIA} files` };
  }
  const poll = pollFields(form);
  if (poll !== null && "error" in poll) {
    return poll;
  }
  if (poll !== null && mediaIds.length > 0) {
    return { error: "Polls cannot have media attached" };
  }
  if (text.trim() === "" && mediaIds.length === 0 && !defaults.quoting) {
    return { error: "Text can't be blank" };
  }
  const tooLong = text.length + spoilerText.length > MAX_RAW_LENGTH;
  if (tooLong || statusLength(parseStatusText(text), spoilerText) > MAX_STATUS_CHARACTERS) {
    return { error: `Text character limit of ${MAX_STATUS_CHARACTERS} exceeded` };
  }
  const sensitive = form.sensitive === undefined ? defaults.sensitive : flag(form.sensitive);
  const language = form.language !== undefined && LANGUAGE.test(form.language) ? form.language : defaults.language;
  return { text, spoilerText, sensitive: sensitive || spoilerText !== "", language, mediaIds, poll };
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

// The accounts among `known` a status of `author` mentions: none the author blocks, nor any on a domain the author
// blocks, as Mastodon's ProcessMentionsService leaves them out. One that blocks the author stays, so a status's
// mentions never tell its author of that block.
async function mentionable(env: Env, author: StoredAccount, known: StoredAccount[]): Promise<StoredAccount[]> {
  if (known.length === 0) {
    return known;
  }
  const ids = known.map((account) => account.id);
  const links = await coreStore(env).relationships(author.id, ids);
  const blocked = new Set(links.flatMap((link) => (link.blocking || link.domainBlocking ? [link.id] : [])));
  return known.filter((account) => !blocked.has(account.id));
}

// Renders `author`'s text for its instance, linking each mention of an account CoreStore knows that the author does
// not block; a mention of any other account stays text. A mention that names the instance's domain is a local
// account's. The text and the poll's choices each show the instance's custom emojis they name.
export async function draftOf(env: Env, author: StoredAccount, composed: Composed, quote: DraftQuote = NO_QUOTE) {
  const { text, spoilerText, sensitive, language, mediaIds, poll } = composed;
  const domain = domainOf(author);
  const parsed = parseStatusText(text);
  const local = (handle: AccountHandle) => (handle.domain === domain ? { ...handle, domain: null } : handle);
  const handles = parsed.mentions.map(local);
  const known = await mentionable(env, author, await mentionedAccounts(env, handles, domain));
  const accounts = new Map<string, StoredAccount>(known.map((account) => [handleKey(account), account]));
  const written = statusHtml(parsed, { domain, mention: (handle) => accounts.get(handleKey(local(handle))) });
  const html = `${written}${quote.inlineHtml}`;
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
  const emojis = await emojisIn(env, domain, [text, spoilerText]);
  const pollEmojis = poll === null ? [] : await emojisIn(env, domain, poll.options);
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
      emojis_json: JSON.stringify(emojis),
    },
    tags: parsed.tags,
    mediaIds,
    poll: poll === null ? null : { ...poll, emojis: pollEmojis },
    quotePolicy: quote.policy,
    version: statusVersion({ html, spoilerText, sensitive, emojis, pollOptions: poll?.options ?? null }, at),
    at,
  };
  return draft;
}

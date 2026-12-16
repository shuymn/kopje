import { httpUrl } from "../platform/http-url";

// What a status row's *_json columns hold, and the rules for the parts another server supplies. Pure.

export const EMOJI_SHORTCODE = /^[A-Za-z0-9_]+$/;

const MAX_EMOJI_URL = 512;

export function isEmojiUrl(value: string): boolean {
  const url = httpUrl(value);
  return url !== null && url.href.length <= MAX_EMOJI_URL;
}

export type StoredEmoji = { shortcode: string; url: string; static_url: string; visible_in_picker: boolean };

// `uri` is the mentioned account's actor, which the status's ActivityPub documents address and tag.
export type StoredMention = { id: string; username: string; url: string; acct: string; uri: string };

// The name status_tags indexes a hashtag under.
export function normalizeTag(name: string): string {
  return name.normalize("NFKC").toLowerCase();
}

export function mentionedIds(mentionsJson: string): string[] {
  return (JSON.parse(mentionsJson) as StoredMention[]).map((mention) => mention.id);
}

export type VersionContent = { html: string; spoilerText: string; sensitive: boolean; emojis?: StoredEmoji[] };

// The entry edits_json keeps for a status's text as written at `at`.
export function statusVersion(content: VersionContent, at: number): string {
  return JSON.stringify({
    content: content.html,
    spoiler_text: content.spoilerText,
    sensitive: content.sensitive,
    created_at: new Date(at).toISOString(),
    poll: null,
    media_attachments: [],
    emojis: content.emojis ?? [],
  });
}

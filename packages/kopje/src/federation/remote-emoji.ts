import { type EmojiCandidate, emojiHref, isShortcode } from "../domain/custom-emojis";
import { MAX_URL_LENGTH } from "../domain/status-text";
import { MAX_EMOJI_TAGS } from "../platform/stored-bounds";
import { asArray, isObject, typeIs } from "./json-shapes";

// Emoji tags as Mastodon 4.5.11 reads them (CustomEmojiParser) and Misskey 2026.10 renders them
// (ApRendererService#renderEmoji); the Store decides which a snapshot keeps. A tag's id, updated and host confer
// nothing. RES-1: the first MAX_EMOJI_TAGS Emoji tags are examined, and one that does not parse is dropped alone.
// Misskey's toSingle accepts an icon array (its first).
export function emojiCandidates(tag: unknown): EmojiCandidate[] {
  const candidates: EmojiCandidate[] = [];
  let examined = 0;
  for (const entry of asArray(tag)) {
    if (!isObject(entry) || !typeIs(entry.type, ["Emoji"])) {
      continue;
    }
    if (examined++ === MAX_EMOJI_TAGS) {
      break;
    }
    const shortcode = typeof entry.name === "string" ? entry.name.replaceAll(":", "") : null;
    if (shortcode === null || !isShortcode(shortcode)) {
      continue;
    }
    const icon = Array.isArray(entry.icon) ? (entry.icon as unknown[])[0] : entry.icon;
    const link = isObject(icon) ? icon.url : undefined;
    const raw = typeof link === "string" ? link : isObject(link) && typeof link.href === "string" ? link.href : null;
    const url = raw === null || raw.length > MAX_URL_LENGTH ? null : emojiHref(raw);
    if (url !== null) {
      candidates.push({ shortcode, url });
    }
  }
  return candidates;
}

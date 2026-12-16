import type { DocumentLoader } from "@fedify/fedify/runtime";
import { Emoji, Hashtag, type Link, Mention, type Object as ActivityObject } from "@fedify/vocab";

import { EMOJI_SHORTCODE, isEmojiUrl, normalizeTag, type StoredEmoji } from "../core/stored";
import { httpUrl } from "../platform/http-url";
import { AS_PUBLIC } from "./documents";

// What remote.ts, notes.ts and inbox.ts share for reading the documents other servers wrote through @fedify/vocab.

export type Options = { documentLoader: DocumentLoader; contextLoader: DocumentLoader; suppressError: boolean };

export function optionsOf(loader: DocumentLoader): Options {
  return { documentLoader: loader, contextLoader: loader, suppressError: true };
}

export const textOf = (value: { toString(): string } | null) => value?.toString() ?? "";
export const flagOf = (value: boolean | null) => (value === true ? 1 : 0);
export const hrefOf = (url: URL | null | undefined) => url?.href ?? null;

export function linkOf(value: URL | Link | null | undefined): string | null {
  const url = value instanceof URL ? value : (value?.href ?? null);
  return hrefOf(httpUrl(url?.href));
}

// "public" for the public collection in `to`, "unlisted" for it in `cc`, null when the object names it in neither.
export function publicAudience(object: { toIds: URL[]; ccIds: URL[] }): "public" | "unlisted" | null {
  const isPublic = (ids: URL[]) => ids.some((id) => id.href === AS_PUBLIC);
  if (isPublic(object.toIds)) {
    return "public";
  }
  return isPublic(object.ccIds) ? "unlisted" : null;
}

const MAX_TAGS_OF_A_KIND = 50;
const MAX_HASHTAG_NAME = 100;

export type Tags = { mentionUris: string[]; hashtags: string[]; emojis: StoredEmoji[] };

async function emojiOf(tag: Emoji, options: Options): Promise<StoredEmoji | null> {
  const shortcode = textOf(tag.name).replace(/^:/, "").replace(/:$/, "");
  const url = linkOf((await tag.getIcon(options))?.url);
  return url !== null && EMOJI_SHORTCODE.test(shortcode) && isEmojiUrl(url)
    ? { shortcode, url, static_url: url, visible_in_picker: false }
    : null;
}

// Reads what a document embeds and nothing else: a part given only by its URL is not fetched, so a document cannot
// make this server fetch at will.
export function embeddedOnly(loader: DocumentLoader): Options {
  return {
    documentLoader: (url) => Promise.reject(new Error(`${url} is not embedded`)),
    contextLoader: loader,
    suppressError: true,
  };
}

// An object's Mention, Hashtag and custom Emoji tags as the document embeds them, each kind once per name and
// bounded.
export async function tagsOf(object: ActivityObject, loader: DocumentLoader): Promise<Tags> {
  const embedded = embeddedOnly(loader);
  const mentionUris = new Set<string>();
  const hashtags = new Set<string>();
  const emojis = new Map<string, StoredEmoji>();
  for await (const tag of object.getTags(embedded)) {
    if (tag instanceof Mention && tag.href !== null && mentionUris.size < MAX_TAGS_OF_A_KIND) {
      mentionUris.add(tag.href.href);
    } else if (tag instanceof Hashtag && hashtags.size < MAX_TAGS_OF_A_KIND) {
      const name = normalizeTag(textOf(tag.name).replace(/^#/, "").trim());
      if (name !== "" && name.length <= MAX_HASHTAG_NAME) {
        hashtags.add(name);
      }
    } else if (tag instanceof Emoji && emojis.size < MAX_TAGS_OF_A_KIND) {
      const emoji = await emojiOf(tag, embedded);
      if (emoji !== null) {
        emojis.set(emoji.shortcode, emoji);
      }
    }
  }
  return { mentionUris: [...mentionUris], hashtags: [...hashtags], emojis: [...emojis.values()] };
}

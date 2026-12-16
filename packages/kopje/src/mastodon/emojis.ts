import type { Hono } from "hono";

import { type LocalEmoji, localEmojis } from "../core/stored";
import { coreStore } from "../db/core-store";
import { mediaUrl } from "../platform/media-files";
import { type Api, hostOf } from "./http";
import type { CustomEmoji } from "./types";

// The instance's custom emojis: the list clients pick from, and the ones a local text names by `:shortcode:`.

// What /admin/emojis accepts for a new emoji's shortcode.
export const NEW_SHORTCODE = /^[A-Za-z0-9_]{2,30}$/;

// A shortcode between colons that no letter, digit or colon touches, as Mastodon's CustomEmoji::SCAN_RE reads one.
const NAMED = /(?<![\p{L}\p{N}:]):([A-Za-z0-9_]{2,30}):(?![\p{L}\p{N}:])/gu;

function customEmoji(emoji: LocalEmoji, domain: string): CustomEmoji {
  const url = mediaUrl(domain, emoji.storage_key) ?? "";
  return {
    shortcode: emoji.shortcode,
    url,
    static_url: url,
    visible_in_picker: emoji.visible_in_picker,
    ...(emoji.category === null ? {} : { category: emoji.category }),
  };
}

// The instance's custom emojis the texts name, as an emojis_json column keeps them. CoreStore is asked only when a
// text names a shortcode at all.
export async function emojisIn(env: Env, domain: string, texts: readonly string[]): Promise<CustomEmoji[]> {
  const named = new Set(texts.flatMap((text) => [...text.matchAll(NAMED)].map((match) => match[1])));
  if (named.size === 0) {
    return [];
  }
  const { config } = await coreStore(env).instance();
  return localEmojis(config).flatMap((emoji) => (named.has(emoji.shortcode) ? [customEmoji(emoji, domain)] : []));
}

export function registerEmojiRoutes(api: Hono<Api>): void {
  api.get("/api/v1/custom_emojis", async (c) => {
    const { config } = await coreStore(c.env).instance();
    const domain = config.domain ?? hostOf(c);
    return c.json(localEmojis(config).map((emoji) => customEmoji(emoji, domain)));
  });
}

import type { CustomEmoji } from "../../domain/custom-emojis";
import { httpUrl } from "../../platform/http-url";
import { EMOJI_SHORTCODE, isEmojiUrl } from "../../platform/stored-bounds";

// Custom emoji on the pages (HTML-3): a reference to one of a field's own emojis becomes an image while the page's
// allowance lasts (EMOJI_FIELD_IMAGES, EMOJI_PAGE_IMAGES, EMOJI_PAGE_BYTES), in the order the page builds its fields,
// and stays escaped text past it.

export const EMOJI_FIELD_IMAGES = 64;
export const EMOJI_PAGE_IMAGES = 512;
// 512 images of about 650 bytes each: a few hundred KiB a page at most.
export const EMOJI_PAGE_BYTES = 512 * 650;

export type EmojiRef = { shortcode: string; url: string };

export type Inline = string | EmojiRef;

export type EmojiAllowance = { images: number; bytes: number };

export function emojiAllowance(): EmojiAllowance {
  return { images: EMOJI_PAGE_IMAGES, bytes: EMOJI_PAGE_BYTES };
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" };

// Exactly as the Emoji component writes it (test/web-emoji.test.ts compares the two), so the allowance charges the
// bytes the page holds.
export function emojiHtml(ref: EmojiRef): string {
  const escape = (value: string) => value.replace(/[&<>'"]/g, (c) => ESCAPES[c] ?? c);
  return `<img class="emoji" src="${escape(ref.url)}" alt=":${escape(ref.shortcode)}:" width="20" height="20" loading="lazy" decoding="async"/>`;
}

// `html` is a run the sanitizer has escaped (HTML-1), so a reference written with a character reference (`&#58;a&#58;`)
// stays text.
export type EmojiField = { text(text: string): Inline[]; html(escaped: string): string };

// Each judged again at the sink (HTML-3).
function usable(emojis: readonly CustomEmoji[]): Map<string, EmojiRef> {
  const refs = new Map<string, EmojiRef>();
  for (const emoji of emojis) {
    const url = emoji.static_url;
    if (
      !refs.has(emoji.shortcode) &&
      EMOJI_SHORTCODE.test(emoji.shortcode) &&
      isEmojiUrl(url) &&
      httpUrl(url)?.href === url
    ) {
      refs.set(emoji.shortcode, { shortcode: emoji.shortcode, url });
    }
  }
  return refs;
}

export function emojiFields(emojis: readonly CustomEmoji[], allowance: EmojiAllowance): () => EmojiField {
  const refs = usable(emojis);
  return () => field(refs, allowance);
}

export function emojiField(emojis: readonly CustomEmoji[], allowance: EmojiAllowance): EmojiField {
  return emojiFields(emojis, allowance)();
}

function field(refs: ReadonlyMap<string, EmojiRef>, allowance: EmojiAllowance): EmojiField {
  let left = EMOJI_FIELD_IMAGES;
  const take = (name: string): EmojiRef | null => {
    const ref = refs.get(name);
    if (ref === undefined || left === 0 || allowance.images === 0) {
      return null;
    }
    const bytes = emojiHtml(ref).length;
    if (bytes > allowance.bytes) {
      return null;
    }
    left--;
    allowance.images--;
    allowance.bytes -= bytes;
    return ref;
  };
  // `:a:b:` is a then `b:`.
  const split = <T>(text: string, image: (ref: EmojiRef) => T, plain: (text: string) => T): T[] => {
    const segments = text.split(":");
    const out: T[] = [plain(segments[0] ?? "")];
    for (let i = 1; i < segments.length; i++) {
      const ref = i + 1 < segments.length ? take(segments[i]!) : null;
      if (ref === null) {
        out.push(plain(`:${segments[i]!}`));
      } else {
        out.push(image(ref), plain(segments[i + 1]!));
        i++;
      }
    }
    return out;
  };
  return {
    text(text) {
      const parts: Inline[] = [];
      for (const part of split<Inline>(
        text,
        (ref) => ref,
        (plain) => plain,
      )) {
        const last = parts.at(-1);
        if (typeof part === "string" && typeof last === "string") {
          parts[parts.length - 1] = last + part;
        } else if (part !== "") {
          parts.push(part);
        }
      }
      return parts;
    },
    html(escaped) {
      return split(escaped, emojiHtml, (plain) => plain).join("");
    },
  };
}

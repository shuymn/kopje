import { remoteHtmlText, sanitizeDocumentHtml, sanitizeStoredHtml, sanitizeStoredHtmlFiltered } from "../security/html";
import type { EmojiField } from "./view/emoji";

// HTML-1 at the sink: the only HTML the web pages emit unescaped is a SafeHtml, made only by passing stored HTML
// through the sanitizer again here (security/html.ts). Everything else in a page is text that hono/jsx escapes.

declare const SAFE: unique symbol;

export type SafeHtml = { readonly [SAFE]: true; readonly html: string };

export function sanitizedDocument(html: string): SafeHtml {
  return { html: sanitizeDocumentHtml(html) } as SafeHtml;
}

// The sanitizer hands each escaped run of text to the field, which adds only its own escaped image markup (emoji.ts).
export function sanitizedWithEmoji(html: string, emoji: EmojiField): SafeHtml {
  return { html: sanitizeStoredHtmlFiltered(html, (text) => emoji.html(text)) } as SafeHtml;
}

// rel="me", so a site that links back can verify the profile. The sanitizer writes every link's rel as exactly
// rel="nofollow noopener"; the same characters anywhere else are text, and stay text after the replacement.
export function sanitizedField(html: string, emoji: EmojiField): SafeHtml {
  return {
    html: sanitizedWithEmoji(html, emoji).html.replaceAll('rel="nofollow noopener"', 'rel="me nofollow noopener"'),
  } as SafeHtml;
}

// Plain text for meta descriptions, which hono/jsx escapes.
export function plainText(html: string, max = 200): string {
  return shortText(remoteHtmlText(sanitizeStoredHtml(html)), max);
}

export function statusSummary(status: { spoiler_text: string; content?: string | null }, max = 200): string {
  return status.spoiler_text !== "" ? shortText(status.spoiler_text, max) : plainText(status.content ?? "", max);
}

export function shortText(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return [...flat].length > max ? `${[...flat].slice(0, max - 1).join("")}…` : flat;
}

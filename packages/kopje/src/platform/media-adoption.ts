// The attachments of a remote status that the inbox stores (Mastodon's Create#process_attachments), and the URL readers
// that choice uses. No relative imports: the cutover loads it from the sources on Node (cli/lib/cutover/kopje-runtime.js),
// so the limits below repeat status-text.ts MAX_URL_LENGTH, stored-bounds.ts MEDIA_URL_LIMIT and MAX_STATUS_MEDIA and
// rails-blank.ts RAILS_BLANK (a test pins them equal).

export const ADOPTION_URL_LENGTH = 4096;
export const ADOPTION_URL_BYTES = 2048;
export const ADOPTED_MEDIA = 4;
export const ADOPTION_BLANK = /^\p{White_Space}*$/u;

const ENCODER = new TextEncoder();

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
}

// A stored URL as it may be emitted to clients and peers (HTML-3): parsed, absolute, and http: or https:, else null.
// Applied at the presenters, so imported and federated values are covered whatever was stored.
export function httpUrl(value: string | null): URL | null {
  if (value === null) {
    return null;
  }
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

export function httpString(value: string | null): string | null {
  return value === null || value.length > ADOPTION_URL_LENGTH ? null : (httpUrl(value)?.href ?? null);
}

// JsonLdHelper#url_to_href.
export function urlOf(value: unknown, mediaType?: string): string | null {
  const links = asArray(value);
  const preferred =
    mediaType === undefined
      ? undefined
      : links.find((link) => isObject(link) && link.mediaType === mediaType && typeof link.href === "string");
  const link = preferred ?? links[0];
  const href = typeof link === "string" ? link : isObject(link) && typeof link.href === "string" ? link.href : null;
  return httpString(href);
}

// Create#process_attachments, create.rb:306: Rails' present?.
function hrefPresent(href: unknown): boolean {
  if (typeof href === "string") {
    return !ADOPTION_BLANK.test(href);
  }
  if (Array.isArray(href)) {
    return href.length > 0;
  }
  if (typeof href === "object" && href !== null) {
    return Object.keys(href).length > 0;
  }
  return href !== undefined && href !== null && href !== false;
}

// Create#process_attachments: the elements of `attachment` the inbox stores, in order, each by its index in the array
// as received and its URL as stored (stored-bounds.ts storedMediaLink).
export function adoptedMedia(attachment: unknown): { index: number; url: string }[] {
  const adopted: { index: number; url: string }[] = [];
  const elements = asArray(attachment);
  for (const [index, element] of elements.entries()) {
    if (adopted.length >= ADOPTED_MEDIA) {
      break;
    }
    if (!isObject(element) || hrefPresent(element.href)) {
      continue;
    }
    const url = urlOf(element.url);
    if (url !== null && ENCODER.encode(url).length <= ADOPTION_URL_BYTES) {
      adopted.push({ index, url });
    }
  }
  return adopted;
}

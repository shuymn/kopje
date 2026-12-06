import { REMOTE_FIELD_LINK_BYTES } from "../platform/stored-bounds";
import { rubyStrip } from "../platform/strip";

// A subset of Mastodon's Account::Field#verifiable? (app/models/account/field.rb:35-51, v5.0.0) on Addressable 2.10.0,
// so a value Kopje verifies Mastodon would verify too (test/fixtures/mastodon-5.0.0-verifiable.json). Rules that need
// a lookup are left to the sink (federation/web-page.ts, NET-3).

const RFC3986 = /^(([^:/?#]+):)?(\/\/([^/?#]*))?([^?#]*)(\?([^#]*))?(#(.*))?$/;
const PRINTABLE = /^[!-~]*$/;
const LABEL = /^[a-z0-9_-]{1,63}$/;
const HOST_LIMIT = 253;
const PATH = /^[A-Za-z0-9\-._~!$&'()*+,;=:@/]*$/;

export function verifiableLink(value: string): boolean {
  if (value.length === 0 || !PRINTABLE.test(value)) {
    return false;
  }
  const parts = RFC3986.exec(value);
  if (parts === null || parts[2] !== "https" || parts[4] === undefined) {
    return false;
  }
  const authority = parts[4];
  const path = parts[5] ?? "";
  if (authority.includes("@") || authority.includes("%")) {
    return false;
  }
  const colon = authority.lastIndexOf(":");
  const host = colon === -1 ? authority : authority.slice(0, colon);
  if (colon !== -1 && authority.slice(colon + 1) !== "443") {
    return false;
  }
  if (host.length > HOST_LIMIT || !host.split(".").every((label) => LABEL.test(label))) {
    return false;
  }
  if (!PATH.test(path) || path.split("/").some((segment) => segment === "." || segment === "..")) {
    return false;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.hostname === host && url.pathname === (path === "" ? "/" : path);
}

// A subset of Mastodon's Account::Field#extract_url_from_html and #verifiable? (app/models/account/field.rb:75-93,
// v5.0.0; test/fixtures/mastodon-5.0.0-remote-links.json).

// The stored href bound, and Account::Field::MAX_CHARACTERS_COMPAT in bytes.
export { REMOTE_FIELD_LINK_BYTES as REMOTE_FIELD_HREF_BYTES };
export const REMOTE_FIELD_SOURCE_BYTES = 2047;

const WS = "[\\t\\n\\f\\r ]";
const TEXT_UNIT = "(?:[!#-%'-;=-~]|&amp;)";
const VALUE = "(?:[ !#-%'-;=?-~]|&amp;)*";
const ATTRIBUTES = `(?:${WS}+[a-z][a-z0-9-]*="${VALUE}")*`;
const SPAN = `<span${ATTRIBUTES}${WS}*>${TEXT_UNIT}*</span>`;
const ANCHOR = new RegExp(`^<a(${ATTRIBUTES})${WS}*>((?:${TEXT_UNIT}|${SPAN})*)</a>$`);
const ATTRIBUTE = new RegExp(`${WS}+([a-z][a-z0-9-]*)="(${VALUE})"`, "g");
const SPAN_TAG = /<\/?span[^>]*>/g;
const REFUSED = /["<>\\^`{|}]/;
const ENCODER = new TextEncoder();

// Null when a name repeats.
function attributesOf(list: string): Map<string, string> | null {
  const attributes = new Map<string, string>();
  for (const [, name = "", value = ""] of list.matchAll(ATTRIBUTE)) {
    if (attributes.has(name)) {
      return null;
    }
    attributes.set(name, value);
  }
  return attributes;
}

export function remoteFieldLink(value: string): string | null {
  if (value.includes("\u0000") || ENCODER.encode(value).length > REMOTE_FIELD_SOURCE_BYTES) {
    return null;
  }
  const parts = ANCHOR.exec(rubyStrip(value));
  const attributes = parts === null ? null : attributesOf(parts[1] ?? "");
  const children = parts?.[2] ?? "";
  const spans = children.match(/<span[^>]*>/g) ?? [];
  if (attributes === null || spans.some((tag) => attributesOf(tag.slice("<span".length, -1)) === null)) {
    return null;
  }
  const decode = (text: string) => text.replaceAll("&amp;", "&");
  const raw = attributes.get("href");
  const href = raw === undefined ? null : decode(raw);
  return href !== null &&
    href === decode(children.replace(SPAN_TAG, "")) &&
    href.length <= REMOTE_FIELD_LINK_BYTES &&
    !REFUSED.test(href) &&
    verifiableLink(href)
    ? href
    : null;
}

import { httpUrl } from "../../platform/http-url";

// HTML-3: http(s) only; no page browses remote items.
export type Link = { href: string; external: boolean; host: string };

// A URL of the instance's own host is shortened to its path and query only when that resolves back to exactly the same
// URL and its path does not start with `//`, which a browser would read as another host.
export function linkTo(url: string | null | undefined, domain: string): Link | null {
  const parsed = httpUrl(url ?? null);
  if (parsed === null) {
    return null;
  }
  const host = parsed.host;
  if (host !== domain) {
    return { href: parsed.href, external: true, host };
  }
  const short = `${parsed.pathname}${parsed.search}`;
  const local = !parsed.pathname.startsWith("//") && new URL(short, `https://${domain}/`).href === parsed.href;
  return { href: local ? short : parsed.href, external: false, host };
}

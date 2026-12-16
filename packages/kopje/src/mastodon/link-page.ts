import { PACKAGE_VERSION } from "../platform/package-version";
import { readLeadingBytes, safeFetch } from "../platform/safe-fetch";

export const CRAWLER_AGENT = `Kopje/${PACKAGE_VERSION}`;

const MAX_PAGE_BYTES = 512 * 1024;
const HTML_TYPES = ["text/html", "application/xhtml+xml"];

export type Page = { html: string; url: string };

export async function fetchPage(url: string): Promise<Page | null> {
  const response = await safeFetch(url, {
    headers: { accept: "text/html, application/xhtml+xml", "user-agent": CRAWLER_AGENT },
  });
  const type = (response.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (response.status !== 200 || !HTML_TYPES.includes(type)) {
    await response.body?.cancel();
    return null;
  }
  const html = new TextDecoder().decode(await readLeadingBytes(response, MAX_PAGE_BYTES));
  return { html, url: response.url || url };
}

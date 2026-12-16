// Basic URL validation and origin comparison helpers.

const IPV4_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$/;

export const WEB_URL_LIMIT = 2048;

export const STANDALONE_HTTP_URL = /^https?:\/\/\S+$/;

export type PublicShapeViolation = "scheme" | "credentials" | "ip-literal" | "local-host";

export type WebUrlRefusal = "invalid-url" | PublicShapeViolation | "port" | "trailing-dot" | "url-too-long";

export function httpUrl(value: string | null | undefined): URL | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

export function sameOrigin(a: string | null, b: string | null): boolean {
  const x = httpUrl(a);
  const y = httpUrl(b);
  return x !== null && y !== null && x.origin === y.origin;
}

export function publicShapeViolation(url: URL): PublicShapeViolation | null {
  if (url.protocol !== "https:") {
    return "scheme";
  }
  if (url.username !== "" || url.password !== "") {
    return "credentials";
  }
  const host = url.hostname;
  if (host.startsWith("[") || IPV4_LITERAL.test(host)) {
    return "ip-literal";
  }
  if (host === "localhost" || host.endsWith(".localhost") || !host.includes(".")) {
    return "local-host";
  }
  return null;
}

export function webUrl(input: string | URL): URL | WebUrlRefusal {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return "invalid-url";
  }
  url.hash = "";
  const violation = publicShapeViolation(url);
  if (violation !== null) {
    return violation;
  }
  if (url.port !== "") {
    return "port";
  }
  if (url.hostname.endsWith(".")) {
    return "trailing-dot";
  }
  return url.href.length > WEB_URL_LIMIT ? "url-too-long" : url;
}

const DNS_NAME_OCTETS = 253;
const LDH_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

// A server a person names by its domain alone: a public DNS name in lowercase ASCII (IDNA applied), or null for an IP
// literal, a local name, or anything the URL parser would read as more than a hostname (credentials, a port, a path).
export function publicHostname(input: string): string | null {
  const text = input.trim();
  if (text === "" || /[\s/\\?#@:[\]%]/.test(text)) {
    return null;
  }
  const url = webUrl(`https://${text}/`);
  if (typeof url === "string" || url.pathname !== "/") {
    return null;
  }
  const host = url.hostname;
  return host.length <= DNS_NAME_OCTETS && host.split(".").every((label) => LDH_LABEL.test(label)) ? host : null;
}

export function clientIp(request: Request): string {
  return request.headers.get("cf-connecting-ip") ?? "unknown";
}

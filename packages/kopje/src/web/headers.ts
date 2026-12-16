import { CLIENT_SCRIPT, STYLESHEET } from "./asset-versions";
import { EMBED_SCRIPT } from "./pages/embed";

// HTTP security & caching headers for Web SSR pages (docs/web-pages.md).

const cspWith = (forms: boolean, script: string | null, media: boolean, ...rest: string[]) =>
  [
    "default-src 'none'",
    ...(script === null ? [] : [`script-src ${script}`]),
    "style-src 'self'; img-src 'self' https:",
    ...(media ? ["media-src 'self' https:"] : []),
    ...(forms ? ["form-action 'self'"] : []),
    "base-uri 'none'",
    ...rest,
  ].join("; ");

const csp = (script: string | null, media: boolean, ...rest: string[]) => cspWith(true, script, media, ...rest);

const NO_FRAMING = "frame-ancestors 'none'";
const CSP = csp(null, false, NO_FRAMING);
const PRELOAD = `<${STYLESHEET}>; rel=preload; as=style`;
const FRAMING = { "content-security-policy": CSP, "x-frame-options": "DENY", "x-content-type-options": "nosniff" };

export const PUBLIC_HEADERS = {
  ...FRAMING,
  "content-security-policy": csp(null, true, NO_FRAMING),
  "referrer-policy": "same-origin",
  "cache-control": "public, max-age=60",
  vary: "Accept",
  link: PRELOAD,
};

export function scriptedHeaders(domain: string) {
  return {
    ...PUBLIC_HEADERS,
    "content-security-policy": csp(
      `https://${domain}${CLIENT_SCRIPT}`,
      true,
      NO_FRAMING,
      "require-trusted-types-for 'script'",
      "trusted-types 'none'",
    ),
  };
}

export function embedHeaders(domain: string) {
  return {
    "content-security-policy": csp(`https://${domain}${EMBED_SCRIPT}`, true),
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    "cache-control": "public, max-age=180",
    link: PRELOAD,
  };
}

export const HANDOFF_HEADERS = {
  ...FRAMING,
  "referrer-policy": "same-origin",
  "cache-control": "private, no-cache",
  link: PRELOAD,
};

export const PRIVATE_HEADERS = {
  ...FRAMING,
  "referrer-policy": "same-origin",
  "cache-control": "no-store",
  link: PRELOAD,
};

export const CONSENT_HEADERS = {
  ...PRIVATE_HEADERS,
  "content-security-policy": cspWith(false, null, false, NO_FRAMING),
};

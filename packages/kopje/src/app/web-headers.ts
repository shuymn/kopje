import { L1_SCRIPT, STYLESHEET } from "../web/asset-versions";
import { EMBED_SCRIPT } from "../web/pages/embed";

// The header sets of the web pages (WEB-2, WEB-3, WEB-5; docs/web-pages.md). Every page that links the stylesheet
// preloads its fingerprinted path, so a browser or Early Hints fetches it while the page is made.

// Media plays inline only on the public pages and the embed; the private pages' policy has no media-src.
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

// The bundle writes no HTML, script or script URL sink, so no Trusted Types policy may be made.
export function l1Headers(domain: string) {
  return {
    ...PUBLIC_HEADERS,
    "content-security-policy": csp(
      `https://${domain}${L1_SCRIPT}`,
      true,
      NO_FRAMING,
      "require-trusted-types-for 'script'",
      "trusted-types 'none'",
    ),
  };
}

// Mastodon's StatusesController#embed drops X-Frame-Options and frame-ancestors; kept 180 s, as Mastodon's
// (expires_in 180).
export function embedHeaders(domain: string) {
  return {
    "content-security-policy": csp(`https://${domain}${EMBED_SCRIPT}`, true),
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    "cache-control": "public, max-age=180",
    link: PRELOAD,
  };
}

// `private, no-cache`, not `no-store`, so the back/forward cache keeps the page the viewer leaves for their server.
export const HANDOFF_HEADERS = {
  ...FRAMING,
  "referrer-policy": "same-origin",
  "cache-control": "private, no-cache",
  link: PRELOAD,
};

// `same-origin`, not `no-referrer`: under `no-referrer` browsers send `Origin: null` on a same-origin form post (Fetch,
// "serializing a request origin"), and every form here is checked by its Origin (WEB-1).
export const PRIVATE_HEADERS = {
  ...FRAMING,
  "referrer-policy": "same-origin",
  "cache-control": "no-store",
  link: PRELOAD,
};

// No form-action (WEB-2), as Mastodon's OAuth::AuthorizationsController: browsers check form-action on every redirect
// of a form submission, and the decision's 302 may lead on to origins and schemes Kopje cannot know.
export const CONSENT_HEADERS = {
  ...PRIVATE_HEADERS,
  "content-security-policy": cspWith(false, null, false, NO_FRAMING),
};

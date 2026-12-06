import { base64url } from "jose";

import { constantTimeEqual } from "../security/tokens";

// The web UI's session cookies and the checks every state change applies (WEB-1, WEB-4; the session AUTH-8). Both
// cookies are __Host-, HttpOnly and SameSite=Lax, minted by the server only, so a session cannot be fixed from outside.

export const SESSION_COOKIE = "kopje_session";
export const LOGIN_COOKIE = "kopje_login";

// The code itself expires after 10 minutes.
export const LOGIN_LIFETIME_S = 10 * 60;

// WEB-1.
export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  return origin !== null && origin === new URL(request.url).origin;
}

const CSRF_CONTEXT = "kopje-web-csrf\u0000";

// WEB-4: not the stored digest of the token, so a leaked database gives no form tokens. /setup's forms use the same
// construction over the setup session's secret, under a context of their own.
export async function csrfToken(sessionToken: string, context = CSRF_CONTEXT): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(context + sessionToken));
  return base64url.encode(new Uint8Array(digest));
}

export async function csrfMatches(
  sessionToken: string,
  sent: string | undefined,
  context = CSRF_CONTEXT,
): Promise<boolean> {
  return sent !== undefined && constantTimeEqual(await csrfToken(sessionToken, context), sent);
}

export const SETUP_CSRF_CONTEXT = "kopje-setup-csrf\u0000";

// SameSite=Strict; SETUP_TOKEN itself is never kept by the browser.
export const SETUP_COOKIE = "kopje_setup";

const MAX_RETURN_PATH = 512;
const DEFAULT_RETURN_PATH = "/settings";

// A browser or a later decoding step could turn these into a separator or another host.
const ENCODED_UNSAFE = /%(?:2f|5c|2e|25|[01][0-9a-f]|7f)/i;
// A "." or ".." segment: resolving it can turn a single leading slash into "//host".
const DOT_SEGMENT = /(?:^|\/)\.{1,2}(?:[/?#]|$)/;

function isLocalPath(value: string): boolean {
  return (
    value.length <= MAX_RETURN_PATH &&
    /^\/(?![/\\])[^\\\s\p{Cc}]*$/u.test(value) &&
    !ENCODED_UNSAFE.test(value) &&
    !DOT_SEGMENT.test(value)
  );
}

// WEB-4: only a path on this origin, which no normalization can make "//host"; anything else is the settings page.
export function returnPath(value: string | undefined | null): string {
  if (value === undefined || value === null || !isLocalPath(value)) {
    return DEFAULT_RETURN_PATH;
  }
  const base = "https://kopje.invalid";
  const url = new URL(value, base);
  const resolved = `${url.pathname}${url.search}`;
  return url.origin === base && isLocalPath(resolved) ? resolved : DEFAULT_RETURN_PATH;
}

const ATTEMPT_ID = /^[A-Za-z0-9_-]{16,128}$/;

export function attemptIdOf(value: string | undefined): string | null {
  return value !== undefined && ATTEMPT_ID.test(value) ? value : null;
}

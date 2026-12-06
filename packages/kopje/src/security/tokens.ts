import { createHash } from "node:crypto";

import { base64url } from "jose";

// Only digests of codes and access tokens are stored; the values leave the server once and are never logged.

export type TokenGenerator = () => string;

export const randomToken: TokenGenerator = () => base64url.encode(crypto.getRandomValues(new Uint8Array(32)));

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// RFC 7636 §4.2.
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url.encode(new Uint8Array(digest));
}

// RFC 7636.
export const PKCE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
export const PKCE_CHALLENGE = /^[A-Za-z0-9\-_]{43}$/;

// Both are reduced to fixed-size SHA-256 digests, so the time depends on neither contents nor lengths.
export function constantTimeEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a, "utf8").digest();
  const right = createHash("sha256").update(b, "utf8").digest();
  return crypto.subtle.timingSafeEqual(left, right);
}

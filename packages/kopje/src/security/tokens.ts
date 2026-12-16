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

const SECRET_PBKDF2_ITERATIONS = 100_000;
const SECRET_SALT_BYTES = 16;
const SECRET_KEY_BITS = 256;

async function deriveSecretBytes(secret: string, salt: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: SECRET_PBKDF2_ITERATIONS },
    key,
    SECRET_KEY_BITS,
  );
  return new Uint8Array(bits);
}

export async function hashSecret(secret: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SECRET_SALT_BYTES));
  const derived = await deriveSecretBytes(secret, salt);
  return `${base64url.encode(salt)}.${base64url.encode(derived)}`;
}

export async function verifySecret(secret: string, stored: string): Promise<boolean> {
  const dot = stored.indexOf(".");
  if (dot <= 0 || dot === stored.length - 1) {
    return false;
  }
  try {
    const rawSalt = base64url.decode(stored.slice(0, dot));
    const expected = base64url.decode(stored.slice(dot + 1));
    if (rawSalt.byteLength !== SECRET_SALT_BYTES || expected.byteLength !== SECRET_KEY_BITS / 8) {
      return false;
    }
    const salt = new Uint8Array(SECRET_SALT_BYTES);
    salt.set(rawSalt);
    const actual = await deriveSecretBytes(secret, salt);
    return crypto.subtle.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

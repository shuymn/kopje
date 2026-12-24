// Private key wrapping, byte-compatible with legacy Wildebeest's key operations, so the cutover moves wrapped keys as
// bytes without re-wrapping:
//   wrapping key : PBKDF2 (SHA-256, 10000 iterations) of the UTF-8 KEK with a 16-byte random salt -> AES-256-GCM
//   privkey      : AES-GCM of the PKCS#8 DER, IV = the same 16-byte salt, no additional data, 128-bit tag appended
//   pubkey       : SPKI DER in 64-character base64 lines (RFC 7468) between "-----BEGIN PUBLIC KEY-----" and END
// Keys are RSASSA-PKCS1-v1_5 with SHA-256 and a 2048-bit modulus, as Mastodon makes them.

export type WrappedKey = { privkey: Uint8Array; salt: Uint8Array };

export const RSA_ALGORITHM = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;

const PBKDF2_ITERATIONS = 10000;
const SALT_BYTES = 16;
const PEM_HEADER = "-----BEGIN PUBLIC KEY-----";
const PEM_FOOTER = "-----END PUBLIC KEY-----";

export type KeyGen = () => Promise<CryptoKeyPair>;

export const generateRsaKeyPair: KeyGen = async () =>
  (await crypto.subtle.generateKey(
    { ...RSA_ALGORITHM, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

async function wrappingKey(kek: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(kek), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function wrapPkcs8(kek: string, pkcs8: Uint8Array, salt: Uint8Array): Promise<Uint8Array> {
  const key = await wrappingKey(kek, salt);
  return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: salt }, key, pkcs8));
}

export async function unwrapPkcs8(kek: string, { privkey, salt }: WrappedKey): Promise<Uint8Array> {
  const key = await wrappingKey(kek, salt);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: salt }, key, privkey));
}

// PBKDF2's HMAC pads a short KEK with zero bytes, so '' and '\0', or a KEK with a NUL appended, wrap alike.
export async function wrapsAlike(a: string, b: string): Promise<boolean> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const privkey = await wrapPkcs8(a, new Uint8Array(1), salt);
  try {
    await unwrapPkcs8(b, { privkey, salt });
    return true;
  } catch {
    return false;
  }
}

export async function rewrapPkcs8(from: string, to: string, key: WrappedKey): Promise<WrappedKey> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  return { privkey: await wrapPkcs8(to, await unwrapPkcs8(from, key), salt), salt };
}

// Extractable because Fedify refuses non-extractable keys.
export function importPrivateKey(pkcs8: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("pkcs8", pkcs8, RSA_ALGORITHM, true, ["sign"]);
}

function pemBody(pem: string): string {
  return pem.trim().slice(PEM_HEADER.length, -PEM_FOOTER.length).replace(/\s+/g, "");
}

function pemOf(base64: string): string {
  return [PEM_HEADER, ...(base64.match(/.{1,64}/g) ?? []), PEM_FOOTER, ""].join("\n");
}

export function formatPublicKeyPem(pem: string): string {
  const trimmed = pem.trim();
  return trimmed.startsWith(PEM_HEADER) && trimmed.endsWith(PEM_FOOTER) ? pemOf(pemBody(trimmed)) : pem;
}

export function importPublicKeyPem(pem: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("spki", base64ToBytes(pemBody(pem)), RSA_ALGORITHM, true, ["verify"]);
}

export async function exportPublicKeyPem(publicKey: CryptoKey): Promise<string> {
  const spki = new Uint8Array((await crypto.subtle.exportKey("spki", publicKey)) as ArrayBuffer);
  return pemOf(bytesToBase64(spki));
}

export async function generateWrappedKey(
  kek: string,
  keygen: KeyGen = generateRsaKeyPair,
): Promise<WrappedKey & { pubkey: string }> {
  const pair = await keygen();
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  return { privkey: await wrapPkcs8(kek, pkcs8, salt), salt, pubkey: await exportPublicKeyPem(pair.publicKey) };
}

// A signing key as local_credentials and instance_config keep it: the salt and the wrapped PKCS#8, each in base64.
export async function wrappedKey(kek: string): Promise<{ wrapped_privkey: string; pubkey_pem: string }> {
  const { privkey, salt, pubkey } = await generateWrappedKey(kek);
  return { wrapped_privkey: `${bytesToBase64(salt)}.${bytesToBase64(privkey)}`, pubkey_pem: pubkey };
}

export async function unwrapStoredKey(kek: string, stored: string): Promise<CryptoKey> {
  const [salt = "", privkey = ""] = stored.split(".");
  return importPrivateKey(await unwrapPkcs8(kek, { salt: base64ToBytes(salt), privkey: base64ToBytes(privkey) }));
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

import { signRequest } from "@fedify/fedify";

import { importPrivateKey, importPublicKeyPem, RSA_ALGORITHM, unwrapPkcs8, type WrappedKey } from "./key-wrap";

export type KeyOwner = WrappedKey & { keyId: URL; pubkey: string };

// Mastodon 4.7's Request#perform: draft-cavage HTTP Signatures, and on a 400 or 401 one retry signed with RFC 9421.
export type RequestSigning = {
  readonly sign: (request: Request) => Promise<Request>;
  readonly retry: (request: Request) => Promise<Request>;
};

// keyPair exists only because Fedify's key pairs dispatcher and authenticated document loader take a CryptoKeyPair.
export type Signer = RequestSigning & {
  readonly keyId: URL;
  readonly keyPair: CryptoKeyPair;
};

// Private keys are unwrapped per call and never cached: a memoized extractable key would stay in memory for the
// isolate's lifetime.
export type Keyring = { signerFor(actor: KeyOwner): Promise<Signer> };

// An empty KEK is legal (legacy instances used it); healthReport warns.
export function createKeyring(kek: string): Keyring {
  return {
    async signerFor(actor) {
      const privateKey = await importPrivateKey(await unwrapPkcs8(kek, actor));
      const publicKey = await importPublicKeyPem(actor.pubkey);
      return {
        keyId: actor.keyId,
        keyPair: { privateKey, publicKey },
        ...requestSigner(actor.keyId, privateKey),
      };
    },
  };
}

// Mastodon 4.7 (request.rb perform_rfc9421_signed_request); Fedify adds content-digest to a request with a body.
const RFC9421_COMPONENTS = [
  { value: "@method", params: {} },
  { value: "@target-uri", params: {} },
];

export function requestSigner(keyId: URL, privateKey: CryptoKey): RequestSigning {
  return {
    sign: (request) => signRequest(request, privateKey, keyId, { spec: "draft-cavage-http-signatures-12" }),
    retry: (request) =>
      signRequest(request, privateKey, keyId, { spec: "rfc9421", rfc9421: { components: RFC9421_COMPONENTS } }),
  };
}

export type KeyCheck = "ok" | "unwrap-failed" | "pubkey-mismatch";

const PROBE = new TextEncoder().encode("kopje key check");

export async function checkKey(kek: string, actor: WrappedKey & { pubkey: string }): Promise<KeyCheck> {
  let signature: ArrayBuffer;
  try {
    const privateKey = await importPrivateKey(await unwrapPkcs8(kek, actor));
    signature = await crypto.subtle.sign(RSA_ALGORITHM, privateKey, PROBE);
  } catch {
    return "unwrap-failed";
  }
  try {
    const publicKey = await importPublicKeyPem(actor.pubkey);
    return (await crypto.subtle.verify(RSA_ALGORITHM, publicKey, signature, PROBE)) ? "ok" : "pubkey-mismatch";
  } catch {
    return "pubkey-mismatch";
  }
}

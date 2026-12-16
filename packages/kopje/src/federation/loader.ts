import { type DocumentLoader, importSpki, preloadedContexts, type RemoteDocument } from "@fedify/fedify/runtime";
import { type KeyCache, signRequest } from "@fedify/fedify/sig";
import { CryptographicKey } from "@fedify/vocab";

import { coreStore } from "../db/core-store";
import { sameOrigin } from "../platform/http-url";
import { readBoundedBytes, safeFetch } from "../platform/safe-fetch";
import { unwrapStoredKey, wrappedKey } from "../security/key-wrap";

// Fedify's document loaders and signing keys over safeFetch. The standard JSON-LD contexts come from the bundle, so
// reading or writing an ordinary document fetches no context.

export type Signer = { keyId: URL; privateKey: CryptoKey };

export class DocumentRefused extends Error {
  constructor(
    url: string,
    readonly status: number,
  ) {
    super(`${url} answered ${status}`);
  }
}

const AP_ACCEPT = 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"';

// The key of a local account, or of the instance actor for null; that one is made on its first use.
export async function signerFor(env: Env, accountId: string | null): Promise<Signer | null> {
  const kek = env.USER_KEK ?? "";
  if (kek === "") {
    return null;
  }
  const store = coreStore(env);
  let key = await store.signingKey(accountId, null);
  if (key === null && accountId === null) {
    key = await store.signingKey(null, await wrappedKey(kek));
  }
  return key === null
    ? null
    : { keyId: new URL(key.keyId), privateKey: await unwrapStoredKey(kek, key.wrappedPrivkey) };
}

export function signedBy(signer: Signer | null): (request: Request) => Promise<Request> {
  return (request) =>
    signer === null ? Promise.resolve(request) : signRequest(request, signer.privateKey, signer.keyId);
}

// A document names itself on the origin that serves it; anything else is another server's claim about it.
async function fetchDocument(url: string, signer: Signer | null): Promise<RemoteDocument> {
  let served = url;
  const sign = signedBy(signer);
  const response = await safeFetch(url, {
    headers: { accept: AP_ACCEPT },
    prepare: (request) => {
      served = request.url;
      return sign(request);
    },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new DocumentRefused(url, response.status);
  }
  const document: unknown = JSON.parse(new TextDecoder().decode(await readBoundedBytes(response)));
  const id = (document as { id?: unknown } | null)?.id;
  if (typeof id === "string" && !sameOrigin(id, served)) {
    throw new Error(`${url} served a document of another origin`);
  }
  return { contextUrl: null, document, documentUrl: served };
}

// One loader per request: a document it fetched is not fetched again. A fetch is signed as the instance actor,
// whose key is unwrapped when the first fetch needs it.
export function instanceLoader(env: Env): DocumentLoader {
  const fetched = new Map<string, Promise<RemoteDocument>>();
  let signer: Promise<Signer | null> | undefined;
  return (url) => {
    const context = preloadedContexts[url];
    if (context !== undefined) {
      return Promise.resolve({ contextUrl: null, document: context, documentUrl: url });
    }
    const address = url.split("#")[0] ?? url;
    signer ??= signerFor(env, null);
    const pending = fetched.get(address) ?? signer.then((key) => fetchDocument(address, key));
    fetched.set(address, pending);
    return pending;
  };
}

// The keys of the actors CoreStore caches, so a signature of a known actor verifies without a fetch, even once the
// actor itself is gone. Fedify fetches the key again when a cached one does not verify.
export function cachedKeys(env: Env): KeyCache {
  return {
    async get(keyId) {
      const account = await coreStore(env).account("key", keyId.href);
      if (account === null || account.public_key_pem === null) {
        return undefined;
      }
      try {
        const publicKey = await importSpki(account.public_key_pem);
        return new CryptographicKey({ id: keyId, owner: new URL(account.uri), publicKey });
      } catch {
        return undefined;
      }
    },
    set: () => Promise.resolve(),
  };
}

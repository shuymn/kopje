import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { transitioned, unchanged } from "../src/core/reducers/types";
import { API_VISIBILITIES, isDistributable, isPubliclyReadable, requiresMention } from "../src/core/visibility";
import { createMastodonRoutes, emptyListJson, notServedJson } from "../src/mastodon/routes";
import { sameOrigin } from "../src/platform/http-url";
import { logError, logInfo, logWarn } from "../src/platform/log";
import { readBoundedBytes, SafeFetchError, safeFetch } from "../src/platform/safe-fetch";
import { verifyAccessClaims, verifyAccessJwt } from "../src/security/access-jwt";
import {
  cutJsonString,
  oembedIframe,
  remotePlainText,
  sanitizeRemoteBio,
  sanitizeRemoteCodePoints,
  sanitizeRemoteContent,
} from "../src/security/html";
import {
  generateWrappedKey,
  importPrivateKey,
  importPublicKeyPem,
  rewrapPkcs8,
  RSA_ALGORITHM,
  unwrapPkcs8,
  wrapsAlike,
} from "../src/security/key-wrap";
import { DEFAULT_SCOPES, grantsAny, parseScopes, withinScopes } from "../src/security/scopes";
import {
  constantTimeEqual,
  PKCE_CHALLENGE,
  PKCE_VERIFIER,
  pkceChallenge,
  randomToken,
  sha256Hex,
} from "../src/security/tokens";
import { encryptPush, openPushToken, pushHeaders, sealPushToken, vapidToken } from "../src/security/web-push";
import { safeCloseArgs } from "../src/stream/user-stream";
import { buildOf } from "../src/version";
import { CONSENT_HEADERS, embedHeaders, HANDOFF_HEADERS, scriptedHeaders } from "../src/web/headers";
import { csrfMatches, csrfToken } from "../src/web/session";

describe("Worker boundaries and isolated Durable Objects", () => {
  it("initializes CoreStore synchronously in blockConcurrencyWhile and reports health", async () => {
    const store = env.STORE.getByName("store-health");
    const health = await store.health();
    expect(health.ok).toBe(true);
    expect(health.schema.status).toBe("current");
    expect(health.schema.applied).toEqual(["0001_init"]);
    expect((await store.version()).version).toBeTypeOf("string");
    expect(buildOf(env)).toBeTypeOf("string");
  });

  it("accepts WebSocket upgrades in UserStream DO without SQLite state", async () => {
    const stream = env.USER_STREAM.getByName("alice");
    const nonWs = await stream.fetch("https://kopje.test/api/v1/streaming");
    expect(nonWs.status).toBe(426);

    const upgrade = await stream.fetch("https://kopje.test/api/v1/streaming?stream=user&statuses=1", {
      headers: { upgrade: "websocket" },
    });
    expect(upgrade.status).toBe(101);
    const ws = upgrade.webSocket!;
    ws.accept();
    const received: string[] = [];
    ws.addEventListener("message", (event) => {
      received.push(String(event.data));
    });

    const count = await stream.broadcast([{ channels: ["user", "public"], event: "update", payload: "{}" }]);
    expect(count).toBe(1);
    expect(safeCloseArgs(1005, "abrupt").code).toBe(1000);
    expect(safeCloseArgs(1006, "x".repeat(200)).reason.length).toBeLessThanOrEqual(123);
    expect(safeCloseArgs(4001, "custom").code).toBe(4001);
    ws.close();
  });

  it("serves baseline Mastodon endpoints, R2 media, and negative-space stubs from the Worker", async () => {
    const v1 = await exports.default.fetch("https://kopje.test/api/v1/instance");
    expect(v1.status).toBe(200);
    expect((await v1.json<{ title: string }>()).title).toBe("Kopje");

    const v2 = await exports.default.fetch("https://kopje.test/api/v2/instance");
    expect(v2.status).toBe(200);

    const streamHealth = await exports.default.fetch("https://kopje.test/api/v1/streaming/health");
    expect(streamHealth.status).toBe(200);

    const trends = await exports.default.fetch("https://kopje.test/api/v1/trends/statuses");
    expect(await trends.json()).toEqual([]);

    const admin = await exports.default.fetch("https://kopje.test/api/v1/admin/accounts");
    expect(admin.status).toBe(404);

    const negativeSpacePrefixes = [
      "/api/v1/admin",
      "/api/v2/admin",
      "/api/v1/trends",
      "/api/v1/announcements",
      "/api/v1/directory",
      "/api/v1/suggestions",
      "/api/v2/suggestions",
      "/api/v1/collections",
      "/api/v1_alpha",
      "/api/fasp",
      "/api/web",
    ];
    const api = createMastodonRoutes();
    const allowedStubs = new Set<unknown>([notServedJson, emptyListJson]);
    for (const route of api.routes) {
      const inNegativeSpace = negativeSpacePrefixes.some(
        (prefix) => route.path === prefix || route.path.startsWith(`${prefix}/`),
      );
      if (inNegativeSpace) {
        expect(
          allowedStubs.has(route.handler),
          `Route ${route.method} ${route.path} is in Kopje's intentional negative space. Desirable state: keep negative-space endpoints wired only to notServedJson (404) or emptyListJson ([]) in src/mastodon/routes.ts.`,
        ).toBe(true);
      }
    }

    const token = randomToken();
    await env.MEDIA.put(`files/${token}/full`, new Uint8Array([1, 2, 3, 4]), {
      httpMetadata: { contentType: "image/png" },
    });
    const mediaRes = await exports.default.fetch(`https://kopje.test/media/${token}/full.png`);
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get("cache-control")).toContain("immutable");
    expect(new Uint8Array(await mediaRes.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  it("enforces SSRF and byte caps at the single safeFetch choke-point", async () => {
    await expect(safeFetch("http://example.com/actor")).rejects.toThrow(SafeFetchError);
    await expect(safeFetch("https://127.0.0.1/actor")).rejects.toThrow(SafeFetchError);
    await expect(safeFetch("https://localhost/actor")).rejects.toThrow(SafeFetchError);
    await expect(safeFetch("https://user:pass@example.com/actor")).rejects.toThrow(SafeFetchError);

    const small = await readBoundedBytes(new Response("hello"), 10);
    expect(new TextDecoder().decode(small)).toBe("hello");
    await expect(readBoundedBytes(new Response("too-long-body"), 4)).rejects.toThrow(SafeFetchError);
    expect(sameOrigin("https://a.example/1", "https://a.example/2")).toBe(true);
    logInfo("kopje.test.info", { ok: true });
    logWarn("kopje.test.warn", { ok: true });
    logError("kopje.test.error", { ok: false });
  });

  it("preserves core visibility, reducer helpers, web headers, and security primitives", async () => {
    expect(API_VISIBILITIES).toHaveLength(4);
    expect(isPubliclyReadable("public")).toBe(true);
    expect(isDistributable("unlisted")).toBe(true);
    expect(requiresMention("direct")).toBe(true);
    expect(unchanged(1).changed).toBe(false);
    expect(transitioned(2, ["notify"]).effects).toEqual(["notify"]);

    expect(scriptedHeaders("kopje.test")["content-security-policy"]).toContain("script-src");
    expect(embedHeaders("kopje.test")["cache-control"]).toContain("180");
    expect(HANDOFF_HEADERS["cache-control"]).toBe("private, no-cache");
    expect(CONSENT_HEADERS["content-security-policy"]).not.toContain("form-action");

    const csrf = await csrfToken("session-secret");
    expect(await csrfMatches("session-secret", csrf)).toBe(true);
    expect(await csrfMatches("session-secret", "wrong")).toBe(false);

    expect(sanitizeRemoteContent("<p>Hello <script>evil()</script><b>world</b></p>")).toBe("<p>Hello <b>world</b></p>");
    expect(sanitizeRemoteBio("<p>Bio</p>")).toBe("<p>Bio</p>");
    expect(sanitizeRemoteCodePoints("<p>abcdef</p>", 10)).toBe("<p>abc</p>");
    expect(remotePlainText("<p>Line 1</p><p>Line 2</p>")).toBe("Line 1\nLine 2");
    expect(cutJsonString("hello", 10)).toBe("hello");
    expect(oembedIframe('<iframe src="https://video.example/1" width="400"></iframe>')?.src).toBe(
      "https://video.example/1",
    );

    const scopes = parseScopes(`${DEFAULT_SCOPES} write:statuses`)!;
    expect(grantsAny(scopes, "write:statuses")).toBe(true);
    expect(withinScopes(["read:statuses"], scopes)).toBe(true);

    const verifier = "v".repeat(43);
    expect(PKCE_VERIFIER.test(verifier)).toBe(true);
    const challenge = await pkceChallenge(verifier);
    expect(PKCE_CHALLENGE.test(challenge)).toBe(true);
    expect(constantTimeEqual(await sha256Hex("a"), await sha256Hex("a"))).toBe(true);

    expect(await wrapsAlike("secret-1", "secret-2")).toBe(false);
    const testKeyGen = () =>
      crypto.subtle.generateKey(
        { ...RSA_ALGORITHM, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
        true,
        ["sign", "verify"],
      ) as Promise<CryptoKeyPair>;
    const wrapped = await generateWrappedKey("kek-1", testKeyGen);
    const rewrapped = await rewrapPkcs8("kek-1", "kek-2", wrapped);
    const priv = await importPrivateKey(await unwrapPkcs8("kek-2", rewrapped));
    const pub = await importPublicKeyPem(wrapped.pubkey);
    expect(priv.type).toBe("private");
    expect(pub.type).toBe("public");

    const missingJwt = await verifyAccessJwt(
      undefined,
      { teamDomain: "team.cloudflareaccess.com", aud: "aud" },
      { fetch: safeFetch, now: Date.now },
    );
    expect(missingJwt.ok).toBe(false);
    const missingClaims = await verifyAccessClaims(
      "",
      { teamDomain: "team.cloudflareaccess.com", aud: "aud" },
      { fetch: safeFetch, now: Date.now },
    );
    expect(missingClaims.ok).toBe(false);

    const vapidPair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const vapidJwk = (await crypto.subtle.exportKey("jwk", vapidPair.privateKey)) as JsonWebKey;
    const sealed = await sealPushToken(vapidJwk, "hash1", "tok1");
    expect(await openPushToken(vapidJwk, "hash1", sealed)).toBe("tok1");
    const jwt = await vapidToken(vapidJwk, "https://push.example", "mailto:admin@kopje.test", Date.now());
    const clientPair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    const p256dh = new Uint8Array((await crypto.subtle.exportKey("raw", clientPair.publicKey)) as ArrayBuffer);
    const encrypted = await encryptPush(
      new TextEncoder().encode("ping"),
      { p256dh, auth: new Uint8Array(16) },
      "aes128gcm",
    );
    expect(pushHeaders("aes128gcm", encrypted, { token: jwt, publicKey: "pub" }).authorization).toContain("vapid");
  });
});

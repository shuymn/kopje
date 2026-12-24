import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { transitioned, unchanged } from "../src/core/reducers/types";
import { API_VISIBILITIES, isDistributable, isPubliclyReadable, requiresMention } from "../src/core/visibility";
import { BACKED_UP_TABLES } from "../src/db/backup";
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
  exportPublicKeyPem,
  formatPublicKeyPem,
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
import { legacyPem, RFC7468_PEM } from "./harness";
import { call } from "./support";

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
    const v1 = await call("/api/v1/instance");
    expect(v1.status).toBe(200);
    expect((await v1.json<{ title: string }>()).title).toBe("Kopje");

    const v2 = await call("/api/v2/instance");
    expect(v2.status).toBe(200);

    const streamHealth = await call("/api/v1/streaming/health");
    expect(streamHealth.status).toBe(200);

    const trends = await call("/api/v1/trends/statuses");
    expect(await trends.json()).toEqual([]);

    const admin = await call("/api/v1/admin/accounts");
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
    const mediaRes = await call(`/media/${token}/full.png`);
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get("cache-control")).toContain("immutable");
    expect(new Uint8Array(await mediaRes.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  it("classifies every SQLite table's growth bound and logical backup policy", async () => {
    // Architectural invariant for single-DO CoreStore: every table in sqlite_master must be explicitly accounted for
    // in both growth boundedness ("local" operator/member-bounded vs. "gc" TTL-pruned in src/db/gc.ts) and logical
    // backup policy ("exported" in src/db/backup.ts, "derived" on import, "ephemeral", or schema "metadata").
    const lifecycle: Record<
      string,
      { growth: "local" | "gc"; backup: "exported" | "derived" | "ephemeral" | "metadata" }
    > = {
      _migrations: { growth: "local", backup: "metadata" },
      account_relations: { growth: "local", backup: "exported" },
      accounts: { growth: "gc", backup: "exported" },
      activity_dedup: { growth: "gc", backup: "ephemeral" },
      conversations: { growth: "local", backup: "exported" },
      favourites: { growth: "local", backup: "exported" },
      follows: { growth: "local", backup: "exported" },
      instance_config: { growth: "local", backup: "exported" },
      invitations: { growth: "local", backup: "exported" },
      lists: { growth: "local", backup: "exported" },
      local_credentials: { growth: "local", backup: "exported" },
      media_attachments: { growth: "gc", backup: "exported" },
      notifications: { growth: "local", backup: "exported" },
      oauth_apps: { growth: "gc", backup: "ephemeral" },
      oauth_codes: { growth: "gc", backup: "ephemeral" },
      oauth_tokens: { growth: "gc", backup: "ephemeral" },
      scheduled_statuses: { growth: "local", backup: "exported" },
      status_flags: { growth: "local", backup: "exported" },
      status_idempotency: { growth: "gc", backup: "ephemeral" },
      status_tags: { growth: "gc", backup: "derived" },
      statuses: { growth: "gc", backup: "exported" },
      tombstones: { growth: "gc", backup: "ephemeral" },
      web_sessions: { growth: "gc", backup: "ephemeral" },
    };
    const liveTables = await runInDurableObject(env.STORE.getByName("store"), (_, state) =>
      state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
        )
        .toArray()
        .map((row) => row.name),
    );
    expect(
      liveTables,
      "Desirable state: classify every new SQLite table's growth bound (local vs. GC in src/db/gc.ts) and backup policy (src/db/backup.ts) so single-DO CoreStore stays small and kopje-admin export never omits persistent data.",
    ).toEqual(Object.keys(lifecycle).toSorted());
    const uncollectedEphemeral = Object.entries(lifecycle)
      .filter(([, policy]) => policy.backup === "ephemeral" && policy.growth !== "gc")
      .map(([table]) => table);
    expect(uncollectedEphemeral).toEqual([]);
    const exportedTables = Object.entries(lifecycle)
      .filter(([, policy]) => policy.backup === "exported")
      .map(([table]) => table);
    expect(exportedTables).toEqual([...BACKED_UP_TABLES].toSorted());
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
    expect(wrapped.pubkey).toMatch(RFC7468_PEM);
    const singleLine = legacyPem(wrapped.pubkey);
    expect(singleLine).not.toMatch(RFC7468_PEM);
    for (const pem of [singleLine, ` ${singleLine}\r\n`, wrapped.pubkey, wrapped.pubkey.replaceAll("\n", "\r\n")]) {
      expect(formatPublicKeyPem(pem)).toBe(wrapped.pubkey);
      expect(await exportPublicKeyPem(await importPublicKeyPem(pem))).toBe(wrapped.pubkey);
    }
    for (const other of ["", "not a key", "-----BEGIN RSA PUBLIC KEY-----\nAAAA\n-----END RSA PUBLIC KEY-----\n"]) {
      expect(formatPublicKeyPem(other)).toBe(other);
    }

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

import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { DeliveryMessage } from "../src/federation/delivery";
import type {
  Account,
  CredentialAccount,
  MediaAttachment,
  Notification,
  Relationship,
  Status,
  StatusEdit,
} from "../src/mastodon/types";
import { stripImageMetadata } from "../src/platform/image-strip";
import { wrappedKey } from "../src/security/key-wrap";
import { randomToken, sha256Hex } from "../src/security/tokens";
import { actorUri, addActor, deliverSigned, installRemote, PUBLIC, REMOTE, type Remote } from "./m2a-support";
import { call, csrfOf, type Jar, ORIGIN, OWNER_EMAIL } from "./support";

// M3a-1 end to end on the one CoreStore an install has: uploads into R2 and the statuses and profiles that show them,
// what both tell other servers and read from them, and the streams that tell connected clients of each change.

const store = () => env.STORE.getByName("store");
const KEK = "test-user-kek";
const CLIENT_ID = "m3a1-client";
const AS = "https://www.w3.org/ns/activitystreams";
const NOTE_CONTEXT = [
  AS,
  {
    toot: "http://joinmastodon.org/ns#",
    Hashtag: "as:Hashtag",
    sensitive: "as:sensitive",
    blurhash: "toot:blurhash",
    focalPoint: { "@container": "@list", "@id": "toot:focalPoint" },
  },
];
const MIB = 1024 * 1024;
const BLURHASH = "LEHV6nWB2yk8pyo0adR*.7kCMdnj";

type Doc = Record<string, unknown>;
type Member = { id: string; username: string; uri: string; token: string; jar: Jar };

let remote: Remote;
let alice: Member;
let ben: Member;
let cara: Member;

// Files as their first bytes tell them. Only the PNG is a whole image; the others carry what a sniffer reads.
const codes = (text: string) => [...text].map((char) => char.charCodeAt(0));
const bytesOf = (...parts: (string | number[])[]) =>
  new Uint8Array(parts.flatMap((part) => (typeof part === "string" ? codes(part) : part)));
// 6x4.
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAYAAAAECAIAAAAiZtkUAAAAN0lEQVR4nAXBgQAAMAzEwOAU4iGK8ziDKESwdgc4uFh8KEKcuLHxRSPUqVtbX7XCOeeePd/p+QG+ICSRjfsSsAAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
);
// 7x5: an APP0 segment, optional 0xFF fill byte, then the frame header.
const JPEG = bytesOf(
  [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10],
  "JFIF\0",
  [1, 1, 0, 0, 1, 0, 1, 0, 0],
  [0xff, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x05, 0x00, 0x07, 0x03, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1],
);
// 9x5, extended format; the second moves.
const webp = (flags: number) =>
  bytesOf("RIFF", [22, 0, 0, 0], "WEBPVP8X", [10, 0, 0, 0, flags, 0, 0, 0, 8, 0, 0, 4, 0, 0]);
// 8x3.
const GIF = bytesOf("GIF89a", [8, 0, 3, 0, 0, 0, 0], ";");
const MP4 = bytesOf([0, 0, 0, 0x18], "ftypisom", [0, 0, 2, 0], "isomiso2", [0, 0, 0, 8], "free");
const MP3 = bytesOf(
  "ID3",
  [3, 0, 0, 0, 0, 0, 10],
  Array.from({ length: 16 }, () => 0),
);
const HEIC = bytesOf([0, 0, 0, 0x18], "ftypheic", [0, 0, 0, 0], "mif1heic");
const HTML = bytesOf("<!doctype html><script>alert(1)</script>");
const SVG = bytesOf('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

const fileOf = (data: Uint8Array, name: string, type: string) => new File([data], name, { type });

async function tokenFor(accountId: string, scopes: string): Promise<string> {
  const token = randomToken();
  await store().createToken({
    token_hash: await sha256Hex(token),
    client_id: CLIENT_ID,
    account_id: accountId,
    scopes,
    created_at: Date.now(),
  });
  return token;
}

async function member(username: string): Promise<Member> {
  const email = `${username}@kopje.test`;
  await store().invitations({ add: { email, username } });
  const session = randomToken();
  const expires_at = Date.now() + 3_600_000;
  await store().signIn(email, { token_hash: await sha256Hex(session), expires_at }, await wrappedKey(KEK));
  const id = (await store().account("username", username))?.id ?? "";
  return {
    id,
    username,
    uri: `${ORIGIN}/ap/users/${username}`,
    token: await tokenFor(id, "read write follow"),
    jar: new Map([["__Host-kopje_session", session]]),
  };
}

const bearer = (who: Member) => ({ authorization: `Bearer ${who.token}` });

async function get<T>(path: string, who?: Member): Promise<T> {
  const response = await call(path, who === undefined ? {} : { headers: bearer(who) });
  expect(response.status, path).toBe(200);
  return response.json<T>();
}

async function send<T>(path: string, who: Member, json: unknown = {}, method = "POST"): Promise<T> {
  const response = await call(path, { json, method, headers: bearer(who) });
  expect(response.status, path).toBe(200);
  return response.json<T>();
}

const codeOf = async (path: string, who: Member | undefined, json: unknown, method = "POST") =>
  (await call(path, { json, method, headers: who === undefined ? {} : bearer(who) })).status;

type Parts = Record<string, string | File>;

function multipart(path: string, parts: Parts, headers: Record<string, string>, method = "POST"): Promise<Response> {
  const body = new FormData();
  for (const [name, value] of Object.entries(parts)) {
    body.append(name, value);
  }
  return exports.default.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body, redirect: "manual" }));
}

async function upload(who: Member, parts: Parts, path = "/api/v2/media"): Promise<MediaAttachment> {
  const response = await multipart(path, parts, bearer(who));
  expect(response.status, path).toBe(200);
  return response.json<MediaAttachment>();
}

async function refusalOf(response: Response): Promise<{ status: number; error: string }> {
  return { status: response.status, error: (await response.json<{ error: string }>()).error };
}

const pngOf = (who: Member, more: Parts = {}) => upload(who, { file: fileOf(PNG, "a.png", "image/png"), ...more });
const publish = (who: Member, status: string, visibility: string, more: Doc = {}) =>
  send<Status>("/api/v1/statuses", who, { status, visibility, ...more });
const idsOf = async (path: string, who?: Member) => (await get<{ id: string }[]>(path, who)).map((item) => item.id);
const pathOf = (url: string | null) => new URL(url ?? "").pathname;
const fetchMedia = (url: string | null) => exports.default.fetch(new Request(url ?? ""));
// The R2 object behind a /media/<token>/<variant>.<ext> URL.
const objectOf = (url: string | null) => {
  const [, , token = "", file = ""] = pathOf(url).split("/");
  return env.MEDIA.head(`files/${token}/${file.split(".")[0] ?? ""}`);
};

const storedBytes = async (url: string | null) => {
  const [, , token = "", file = ""] = pathOf(url).split("/");
  const object = await env.MEDIA.get(`files/${token}/${file.split(".")[0] ?? ""}`);
  return new Uint8Array((await object?.arrayBuffer()) ?? new ArrayBuffer(0));
};

const sent = (): DeliveryMessage[] => remote.queued.splice(0);
const noteUri = (name: string, n: number | string) => `${REMOTE}/users/${name}/statuses/${n}`;

function note(name: string, n: number | string, more: Doc = {}): Doc & { id: string } {
  return {
    id: noteUri(name, n),
    type: "Note",
    attributedTo: actorUri(name),
    content: `<p>Note ${n} of ${name}</p>`,
    published: "2026-12-10T00:00:00Z",
    url: `${REMOTE}/@${name}/${n}`,
    to: [PUBLIC],
    cc: [`${actorUri(name)}/followers`],
    ...more,
  };
}

async function inbox(name: string, activity: Doc): Promise<void> {
  const response = await deliverSigned(remote, name, { "@context": NOTE_CONTEXT, ...activity });
  expect(response.status, String(activity.id)).toBe(202);
}

const create = (name: string, object: Doc & { id: string }) =>
  inbox(name, { id: `${object.id}/activity`, type: "Create", object });
const act = (name: string, type: string, id: string, object: unknown, more: Doc = {}) =>
  inbox(name, { id: `${REMOTE}/activities/${id}`, type, object, ...more });

async function byUri(uri: string, who: Member): Promise<Status> {
  const path = `/api/v2/search?type=statuses&q=${encodeURIComponent(uri)}`;
  const [found] = (await get<{ statuses: Status[] }>(path, who)).statuses;
  expect(found, uri).toBeDefined();
  return found as Status;
}

beforeAll(async () => {
  if ((await store().instance()).config.admin_account_id === null) {
    await store().bootstrap("kopje.test", {}, { ...(await wrappedKey(KEK)), username: "owner", email: OWNER_EMAIL });
  }
  await store().createApp({
    client_id: CLIENT_ID,
    client_secret_hash: "unused",
    name: "M3a-1 Client",
    website: null,
    redirect_uris_json: "[]",
    scopes: "read write follow",
    created_at: Date.now(),
  });
  remote = await installRemote();
  addActor(remote, "rita");
  alice = await member("m3a1_alice");
  ben = await member("m3a1_ben");
  cara = await member("m3a1_cara");
  // Rita follows Alice, Ben follows Alice and Rita, and Cara follows nobody.
  await act("rita", "Follow", "follow-rita-alice", alice.uri);
  expect(await send<Relationship>(`/api/v1/accounts/${alice.id}/follow`, ben)).toMatchObject({ following: true });
  const ritaId = (await get<Account>("/api/v1/accounts/lookup?acct=rita@remote.example")).id;
  sent();
  await send<Relationship>(`/api/v1/accounts/${ritaId}/follow`, ben);
  const [follow] = sent();
  await act("rita", "Accept", "accept-ben", follow?.activity);
  expect((await get<Relationship[]>(`/api/v1/accounts/relationships?id[]=${ritaId}`, ben))[0]?.following).toBe(true);
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("media uploads", () => {
  it("stores each image type by what its bytes say, with its size, description and focus", async () => {
    const images = [
      { data: PNG, mime: "image/png", extension: "png", width: 6, height: 4 },
      { data: JPEG, mime: "image/jpeg", extension: "jpg", width: 7, height: 5 },
      { data: webp(0), mime: "image/webp", extension: "webp", width: 9, height: 5 },
      { data: webp(2), mime: "image/webp", extension: "webp", width: 9, height: 5 },
      { data: GIF, mime: "image/gif", extension: "gif", width: 8, height: 3 },
    ];
    for (const { data, mime, extension, width, height } of images) {
      // The name and the type a client gives are not what decides.
      const media = await upload(alice, {
        file: fileOf(data, "holiday.html", "text/html"),
        description: "A klipspringer",
        focus: "0.25,-3",
      });
      expect(media).toMatchObject({
        type: "image",
        remote_url: null,
        text_url: null,
        description: "A klipspringer",
        meta: {
          original: { width, height, size: `${width}x${height}`, aspect: width / height },
          focus: { x: 0.25, y: -1 },
        },
      });
      expect(pathOf(media.url)).toMatch(new RegExp(`^/media/[A-Za-z0-9_-]{43}/full\\.${extension}$`));
      const served = await fetchMedia(media.url);
      expect(served.status).toBe(200);
      expect(served.headers.get("content-type")).toBe(mime);
      expect(served.headers.get("x-content-type-options")).toBe("nosniff");
      expect(new Uint8Array(await served.arrayBuffer())).toEqual(data);
      // Cloudflare Images makes the preview and the blurhash where it runs; without it the image is its own preview.
      if (media.preview_url === media.url) {
        expect(media.blurhash).toBeNull();
        expect(media.meta?.small).toBeUndefined();
      } else {
        expect(pathOf(media.preview_url)).toBe(pathOf(media.url).replace(/full\.\w+$/, "small.webp"));
        expect((await fetchMedia(media.preview_url)).headers.get("content-type")).toBe("image/webp");
      }
    }
    // An image that moves is never re-encoded.
    for (const moving of [GIF, webp(2)]) {
      const media = await upload(alice, { file: fileOf(moving, "moving", "") }, "/api/v1/media");
      expect(media.preview_url).toBe(media.url);
      expect(media).toMatchObject({ blurhash: null, description: null });
    }
  });

  it("keeps the preview and the blurhash Cloudflare Images makes, and stores the image alone when it fails", async () => {
    const formats: string[] = [];
    const answering = (fails: boolean) =>
      vi.spyOn(env.IMAGES, "input").mockImplementation(() => {
        const transformer = {
          transform: () => transformer,
          output: ({ format }: { format: string }) => {
            formats.push(format);
            const body = format === "rgba" ? new Uint8Array(32 * 32 * 4).fill(120) : webp(0);
            return fails
              ? Promise.reject(new Error("Images is unavailable"))
              : Promise.resolve({ response: () => new Response(body) });
          },
        };
        return transformer as unknown as ImageTransformer;
      });
    const images = answering(false);
    const made = await pngOf(alice);
    expect(formats).toEqual(["image/webp", "rgba"]);
    expect(pathOf(made.preview_url)).toBe(pathOf(made.url).replace("full.png", "small.webp"));
    expect(made.meta).toMatchObject({ original: { width: 6, height: 4 }, small: { width: 9, height: 5, size: "9x5" } });
    expect(made.blurhash).toMatch(/^[0-9A-Za-z#$%*+,\-.:;=?@[\]^_{|}~]{28}$/);
    expect(new Uint8Array(await (await fetchMedia(made.preview_url)).arrayBuffer())).toEqual(webp(0));
    // An image that moves is not handed to Images at all.
    await upload(alice, { file: fileOf(GIF, "moving.gif", "image/gif") });
    expect(formats).toHaveLength(2);
    images.mockRestore();

    const failing = answering(true);
    const alone = await pngOf(alice);
    expect(alone).toMatchObject({
      preview_url: alone.url,
      blurhash: null,
      meta: { original: { width: 6, height: 4 } },
    });
    expect(alone.meta?.small).toBeUndefined();
    expect((await fetchMedia(alone.url)).status).toBe(200);
    failing.mockRestore();
  });

  it("refuses what is not one of the served types, whatever it is called", async () => {
    const refused = async (parts: Parts, who: Member = alice) =>
      refusalOf(await multipart("/api/v2/media", parts, bearer(who)));
    for (const disguised of [HTML, SVG, HEIC, new Uint8Array(0)]) {
      expect(await refused({ file: fileOf(disguised, "photo.png", "image/png") })).toEqual({
        status: 422,
        error: "Validation failed: File content type is invalid",
      });
    }
    expect(await refused({ description: "nothing" })).toMatchObject({
      status: 422,
      error: expect.stringContaining("blank"),
    });
    const png = fileOf(PNG, "a.png", "image/png");
    expect((await refused({ file: png, description: "x".repeat(1501) })).error).toContain("Description is too long");
    expect((await refused({ file: png, focus: "left,top" })).error).toBe("Validation failed: Focus is invalid");
    expect((await refused({ file: png, focus: "0.1" })).status).toBe(422);
    const large = new Uint8Array(16 * MIB + 1);
    large.set(PNG);
    expect((await refused({ file: fileOf(large, "large.png", "image/png") })).error).toBe(
      "Validation failed: File file size must be less than 16 MB",
    );
    const thumbnail = fileOf(HTML, "t.png", "image/png");
    expect((await refused({ file: fileOf(MP4, "v.mp4", "video/mp4"), thumbnail })).error).toBe(
      "Validation failed: Thumbnail content type is invalid",
    );

    expect((await multipart("/api/v2/media", { file: png }, {})).status).toBe(401);
    const reader = { ...alice, token: await tokenFor(alice.id, "read") };
    expect((await refused({ file: png }, reader)).status).toBe(403);
    const oversized = (path: string, method: string, mb: number) =>
      call(path, { method, headers: { ...bearer(alice), "content-length": String(mb * MIB) } });
    expect((await oversized("/api/v2/media", "POST", 42)).status).toBe(413);
    expect((await oversized("/api/v1/media/1", "PUT", 10)).status).toBe(413);
    expect((await oversized("/api/v1/accounts/update_credentials", "PATCH", 18)).status).toBe(413);
  });

  it("stores video and audio as uploaded, with a thumbnail when one is given", async () => {
    const thumbnail = fileOf(PNG, "thumb.png", "image/png");
    const video = await upload(alice, { file: fileOf(MP4, "clip.bin", "application/octet-stream"), thumbnail });
    expect(video).toMatchObject({ type: "video", blurhash: null, meta: { small: { width: 6, height: 4 } } });
    expect(pathOf(video.url)).toMatch(/\/full\.mp4$/);
    expect(pathOf(video.preview_url)).toMatch(/^\/media\/[A-Za-z0-9_-]{43}\/small\.png$/);
    const served = await fetchMedia(video.url);
    expect(served.headers.get("content-type")).toBe("video/mp4");
    expect(new Uint8Array(await served.arrayBuffer())).toEqual(MP4);
    expect(new Uint8Array(await (await fetchMedia(video.preview_url)).arrayBuffer())).toEqual(PNG);
    const ranged = await exports.default.fetch(new Request(video.url ?? "", { headers: { range: "bytes=4-7" } }));
    expect(ranged.status).toBe(206);
    expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(MP4.slice(4, 8));

    const audio = await upload(alice, { file: fileOf(MP3, "song.mp3", "audio/mpeg") });
    expect(audio).toMatchObject({ type: "audio", preview_url: null, meta: {} });
    expect(pathOf(audio.url)).toMatch(/\/full\.mp3$/);
    expect((await fetchMedia(audio.url)).headers.get("content-type")).toBe("audio/mpeg");
    // A video without a thumbnail shows the plain poster.
    const bare = await upload(alice, { file: fileOf(MP4, "clip.mp4", "video/mp4") });
    expect(bare.preview_url).toBe(`${ORIGIN}/assets/video-poster.png`);
  });

  it("lets its owner alone read and change an upload no status shows", async () => {
    const media = await pngOf(alice, { description: "Before" });
    const path = `/api/v1/media/${media.id}`;
    expect(await get<MediaAttachment>(path, alice)).toEqual(media);
    expect((await call(path, { headers: bearer(ben) })).status).toBe(404);
    expect((await call(path)).status).toBe(401);
    expect((await call("/api/v1/media/1", { headers: bearer(alice) })).status).toBe(404);

    const changed = await send<MediaAttachment>(path, alice, { description: "After", focus: "-0.5,0.5" }, "PUT");
    expect(changed).toMatchObject({ id: media.id, url: media.url, description: "After" });
    expect(changed.meta).toMatchObject({ original: { width: 6, height: 4 }, focus: { x: -0.5, y: 0.5 } });
    expect(await get<MediaAttachment>(path, alice)).toEqual(changed);
    expect(await codeOf(path, ben, { description: "Mine now" }, "PUT")).toBe(404);
    expect(await codeOf(path, alice, { description: "x".repeat(1501) }, "PUT")).toBe(422);
    expect((await get<MediaAttachment>(path, alice)).description).toBe("After");

    // A new thumbnail takes a new URL, and the one it replaces is deleted.
    const video = await upload(alice, { file: fileOf(MP4, "v.mp4", "video/mp4"), thumbnail: fileOf(PNG, "t", "") });
    const replaced = await multipart(
      `/api/v1/media/${video.id}`,
      { thumbnail: fileOf(GIF, "t.gif", "image/gif") },
      bearer(alice),
      "PUT",
    );
    const rethumbed = await replaced.json<MediaAttachment>();
    expect(pathOf(rethumbed.preview_url)).toMatch(/\/small\.gif$/);
    expect(rethumbed.meta).toMatchObject({ small: { width: 8, height: 3 } });
    expect((await fetchMedia(video.preview_url)).status).toBe(404);
    expect(await objectOf(video.preview_url)).toBeNull();
    expect((await fetchMedia(rethumbed.preview_url)).status).toBe(200);
  });
});

describe("statuses with media", () => {
  let first: MediaAttachment;
  let second: MediaAttachment;
  let spare: MediaAttachment;
  let status: Status;
  let plain: Status;

  beforeAll(async () => {
    first = await pngOf(alice, { description: "The first", focus: "0.5,0.5" });
    second = await upload(alice, { file: fileOf(GIF, "b.gif", "image/gif") });
    spare = await upload(alice, { file: fileOf(MP3, "c.mp3", "audio/mpeg") });
    plain = await publish(alice, "Words alone #m3a1media", "public");
    sent();
  });

  it("posts a status of media alone in the order asked, and tells other servers of each attachment", async () => {
    status = await publish(alice, "", "public", { media_ids: [second.id, first.id], spoiler_text: "" });
    expect(status.content).toBe("");
    expect(status.media_attachments).toEqual([second, first]);
    expect(await get<Status>(`/api/v1/statuses/${status.id}`)).toMatchObject({ media_attachments: [second, first] });
    // Whoever may read the status may read its media.
    expect(await get<MediaAttachment>(`/api/v1/media/${first.id}`, ben)).toEqual(first);

    const [message] = sent();
    const object = (message?.activity.object ?? {}) as Doc;
    expect(message?.activity["@context"]).toEqual([
      AS,
      expect.objectContaining({
        blurhash: "toot:blurhash",
        focalPoint: { "@container": "@list", "@id": "toot:focalPoint" },
      }),
    ]);
    expect(object.attachment).toEqual([
      { type: "Document", mediaType: "image/gif", url: second.url, name: null, width: 8, height: 3 },
      {
        type: "Document",
        mediaType: "image/png",
        url: first.url,
        name: "The first",
        focalPoint: [0.5, 0.5],
        width: 6,
        height: 4,
        ...(first.blurhash === null ? {} : { blurhash: first.blurhash }),
      },
    ]);
    const served = await call(new URL(status.uri).pathname, { headers: { accept: "application/activity+json" } });
    expect((await served.json<Doc>()).attachment).toEqual(object.attachment);
  });

  it("takes media_ids as a form sends them, and refuses what the author may not attach", async () => {
    const extra = await pngOf(alice);
    const body = new URLSearchParams([
      ["status", "From a form #m3a1media"],
      ["media_ids[]", spare.id],
      ["media_ids[]", extra.id],
    ]);
    const posted = await exports.default.fetch(
      new Request(`${ORIGIN}/api/v1/statuses`, { method: "POST", headers: bearer(alice), body }),
    );
    expect(posted.status).toBe(200);
    const formed = await posted.json<Status>();
    expect(formed.media_attachments).toEqual([spare, extra]);

    const refused = async (more: Doc, who = alice) =>
      refusalOf(await call("/api/v1/statuses", { json: { status: "No", ...more }, headers: bearer(who) }));
    const five = await Promise.all([1, 2, 3, 4, 5].map(() => pngOf(alice)));
    expect(await refused({ media_ids: five.map((media) => media.id) })).toEqual({
      status: 422,
      error: "Validation failed: Cannot attach more than 4 files",
    });
    const unusable = { status: 422, error: "Validation failed: Media not found or already attached to another status" };
    const [free] = five;
    // Another account's upload, one a status already shows, one that does not exist, and one named twice.
    expect(await refused({ media_ids: [free?.id] }, ben)).toEqual(unusable);
    expect(await refused({ media_ids: [first.id] })).toEqual(unusable);
    expect(await refused({ media_ids: ["1"] })).toEqual(unusable);
    expect(await refused({ media_ids: [free?.id, free?.id] })).toEqual(unusable);
    expect((await refused({ status: "  " })).error).toBe("Validation failed: Text can't be blank");
    // Nothing a refusal named was taken.
    expect(
      (await publish(alice, "", "unlisted", { media_ids: five.slice(0, 4).map((media) => media.id) }))
        .media_attachments,
    ).toHaveLength(4);
  });

  it("lists only the statuses with media where a timeline is asked for them", async () => {
    const tagged = await publish(alice, "Pictured #m3a1media", "public", { media_ids: [(await pngOf(alice)).id] });
    for (const path of [
      "/api/v1/timelines/public",
      "/api/v1/timelines/tag/m3a1media",
      `/api/v1/accounts/${alice.id}/statuses`,
    ]) {
      const all = await idsOf(`${path}?limit=40`, ben);
      const media = await idsOf(`${path}?limit=40&only_media=true`, ben);
      expect(all, path).toContain(plain.id);
      expect(media, path).toContain(tagged.id);
      expect(media, path).not.toContain(plain.id);
    }
    const home = await idsOf("/api/v1/timelines/home?only_media=1&limit=40", ben);
    expect(home).toContain(status.id);
    expect(home).not.toContain(plain.id);

    const page = await (await call(`/@${alice.username}/media`)).text();
    expect(page).toContain(pathOf(first.url));
    expect(page).toContain('alt="The first"');
    expect(page).not.toContain("Words alone");
    expect(await (await call(`/@${alice.username}`)).text()).toContain("Words alone");
    expect(await (await call(`/@${ben.username}/media`)).text()).toContain("No posts yet.");
  });

  it("makes a version of an edit of the attachments, and keeps what each version showed", async () => {
    const path = `/api/v1/statuses/${status.id}`;
    sent();
    const edited = await send<Status>(path, alice, { status: "Now with words", media_ids: [first.id] }, "PUT");
    expect(edited.media_attachments).toEqual([first]);
    expect(edited.edited_at).not.toBeNull();
    const history = await get<StatusEdit[]>(`${path}/history`);
    expect(history.map((version) => version.media_attachments)).toEqual([[second, first], [first]]);
    const [update] = sent().map((message) => message.activity as Doc & { object: Doc });
    expect(update).toMatchObject({ type: "Update", object: { attachment: [{ url: first.url, name: "The first" }] } });
    // The upload the edit took off is its account's again, and its file stays for the version that shows it.
    expect((await fetchMedia(second.url)).status).toBe(200);
    expect(await codeOf(path, alice, { status: "Hers?", media_ids: [first.id] }, "PUT")).toBe(200);
    expect(await codeOf(path, alice, { status: "Hers?", media_ids: ["1"] }, "PUT")).toBe(422);
    // An edit that names no media leaves none, as Mastodon's does.
    const bare = await send<Status>(path, alice, { status: "Words only" }, "PUT");
    expect(bare.media_attachments).toEqual([]);
    expect(await send<Status>(path, alice, { status: "Words only", media_ids: [first.id] }, "PUT")).toMatchObject({
      media_attachments: [first],
    });
  });

  it("deletes a status's files with it", async () => {
    expect(await objectOf(first.url)).not.toBeNull();
    const deleted = await send<Status>(`/api/v1/statuses/${status.id}`, alice, {}, "DELETE");
    expect(deleted.media_attachments).toEqual([first]);
    expect((await fetchMedia(first.url)).status).toBe(404);
    expect(await objectOf(first.url)).toBeNull();
    expect((await call(`/api/v1/media/${first.id}`, { headers: bearer(alice) })).status).toBe(404);
    expect(await objectOf(second.url)).not.toBeNull();
  });

  it("keeps another server's attachments as links to its files, and copies none", async () => {
    const stored = async () => (await env.MEDIA.list()).objects.length;
    const before = await stored();
    const requests = remote.requests.length;
    const image = (n: number, more: Doc = {}) => ({
      type: "Document",
      mediaType: "image/jpeg",
      url: `${REMOTE}/files/${n}.jpg`,
      ...more,
    });
    const attachment = [
      image(1, { name: "x".repeat(2000), blurhash: BLURHASH, focalPoint: [0.25, -7], width: 640, height: 480 }),
      { type: "Image", url: "http://remote.example/files/plain-http.jpg" },
      `${REMOTE}/attachments/only-a-link`,
      image(2, { blurhash: "not a blurhash", focalPoint: ["left"], width: -3, height: 480 }),
      { type: "Video", url: `${REMOTE}/files/3`, name: "A clip" },
      { type: "Document", mediaType: "application/pdf", url: `${REMOTE}/files/4.pdf` },
      image(5),
      image(6),
    ];
    await create("rita", note("rita", 1, { attachment }));
    const kept = await byUri(noteUri("rita", 1), ben);
    expect(kept.media_attachments).toMatchObject([
      {
        type: "image",
        url: `${REMOTE}/files/1.jpg`,
        remote_url: `${REMOTE}/files/1.jpg`,
        preview_url: `${REMOTE}/files/1.jpg`,
        description: "x".repeat(1500),
        blurhash: BLURHASH,
        meta: { original: { width: 640, height: 480, size: "640x480" }, focus: { x: 0.25, y: -1 } },
      },
      { type: "image", url: `${REMOTE}/files/2.jpg`, description: null, blurhash: null, meta: {} },
      {
        type: "video",
        url: `${REMOTE}/files/3`,
        description: "A clip",
        preview_url: `${ORIGIN}/assets/video-poster.png`,
      },
      { type: "unknown", url: `${REMOTE}/files/4.pdf`, preview_url: null },
    ]);
    expect(await idsOf("/api/v1/timelines/home?only_media=true&limit=40", ben)).toContain(kept.id);

    await inbox("rita", {
      id: `${noteUri("rita", 1)}#updates/1`,
      type: "Update",
      object: note("rita", 1, { updated: "2026-12-11T00:00:00Z", attachment: [image(6, { name: "The last" })] }),
    });
    const edited = await byUri(noteUri("rita", 1), ben);
    expect(edited.media_attachments).toMatchObject([{ url: `${REMOTE}/files/6.jpg`, description: "The last" }]);
    const history = await get<StatusEdit[]>(`/api/v1/statuses/${kept.id}/history`, ben);
    expect(history.map((version) => version.media_attachments.length)).toEqual([4, 1]);

    expect(await stored()).toBe(before);
    expect(remote.requests.slice(requests).map((seen) => seen.url)).toEqual([]);
  });
});

describe("profile images", () => {
  const avatarOf = async () => (await get<CredentialAccount>("/api/v1/accounts/verify_credentials", alice)).avatar;
  const updateOf = () => sent().map((message) => message.activity as Doc & { object: Doc });

  it("takes an avatar and a header with update_credentials, and tells other servers of both", async () => {
    sent();
    const parts = { display_name: "Alice", avatar: fileOf(PNG, "me.png", "image/png"), header: fileOf(GIF, "top", "") };
    const response = await multipart("/api/v1/accounts/update_credentials", parts, bearer(alice), "PATCH");
    expect(response.status).toBe(200);
    const account = await response.json<CredentialAccount>();
    expect(account.display_name).toBe("Alice");
    expect(pathOf(account.avatar)).toMatch(/^\/media\/[A-Za-z0-9_-]{43}\/full\.png$/);
    expect(pathOf(account.header)).toMatch(/\/full\.gif$/);
    expect(account.avatar_static).toBe(account.avatar);
    expect(new Uint8Array(await (await fetchMedia(account.avatar)).arrayBuffer())).toEqual(PNG);
    expect((await get<Account>(`/api/v1/accounts/${alice.id}`)).avatar).toBe(account.avatar);

    const [update] = updateOf();
    expect(update).toMatchObject({ type: "Update", actor: alice.uri, object: { id: alice.uri, type: "Person" } });
    expect(update?.object.icon).toEqual({ type: "Image", mediaType: "image/png", url: account.avatar });
    expect(update?.object.image).toEqual({ type: "Image", mediaType: "image/gif", url: account.header });
    const actor = await call(new URL(alice.uri).pathname, { headers: { accept: "application/activity+json" } });
    expect(await actor.json<Doc>()).toMatchObject({ icon: update?.object.icon, image: update?.object.image });
    // An account without uploads names neither.
    const other = await call(new URL(ben.uri).pathname, { headers: { accept: "application/activity+json" } });
    expect(Object.keys(await other.json<Doc>())).not.toContain("icon");

    // A new avatar deletes the file it replaces; a refused one changes nothing.
    const again = await multipart(
      "/api/v1/accounts/update_credentials",
      { avatar: fileOf(JPEG, "me", "") },
      bearer(alice),
      "PATCH",
    );
    expect(pathOf((await again.json<CredentialAccount>()).avatar)).toMatch(/\/full\.jpg$/);
    expect(await objectOf(account.avatar)).toBeNull();
    const current = await avatarOf();
    const refused = await multipart(
      "/api/v1/accounts/update_credentials",
      {
        display_name: "Mallory",
        avatar: fileOf(SVG, "me.png", "image/png"),
        header: fileOf(PNG, "top.png", "image/png"),
      },
      bearer(alice),
      "PATCH",
    );
    expect(await refusalOf(refused)).toEqual({
      status: 422,
      error: "Validation failed: Avatar content type is invalid",
    });
    expect(await get<CredentialAccount>("/api/v1/accounts/verify_credentials", alice)).toMatchObject({
      display_name: "Alice",
      avatar: current,
      header: account.header,
    });
  });

  it("takes each from the settings page's form, behind its CSRF token", async () => {
    const cookie = { cookie: `__Host-kopje_session=${alice.jar.get("__Host-kopje_session") ?? ""}`, origin: ORIGIN };
    const csrf = csrfOf(await (await call("/settings", { jar: alice.jar })).text());
    const before = await avatarOf();
    sent();

    const forged = await multipart(
      "/settings/avatar",
      { csrf: "forged", file: fileOf(PNG, "a.png", "image/png") },
      cookie,
    );
    expect(forged.status).toBe(403);
    const elsewhere = { ...cookie, origin: "https://elsewhere.example" };
    expect(
      (await multipart("/settings/avatar", { csrf, file: fileOf(PNG, "a.png", "image/png") }, elsewhere)).status,
    ).toBe(403);
    expect((await multipart("/settings/avatar", { csrf, file: fileOf(PNG, "a.png", "image/png") }, {})).status).toBe(
      403,
    );

    const invalid = await multipart("/settings/avatar", { csrf, file: fileOf(HTML, "a.png", "image/png") }, cookie);
    expect(invalid.status).toBe(422);
    const problems = await invalid.text();
    expect(problems).toContain("The changes were not saved");
    expect(problems).toContain("Avatar content type is invalid");
    const large = new Uint8Array(8 * MIB + 1);
    large.set(PNG);
    const oversized = await multipart(
      "/settings/header",
      { csrf, file: fileOf(large, "top.png", "image/png") },
      cookie,
    );
    expect(oversized.status).toBe(422);
    expect(await oversized.text()).toContain("Header file size must be less than 8 MB");
    expect((await multipart("/settings/header", { csrf }, cookie)).status).toBe(422);
    // A request too large to hold an image is refused by its length, before its body is read.
    const huge = fileOf(new Uint8Array(10 * MIB), "top.png", "image/png");
    const unread = await multipart("/settings/header", { file: huge }, cookie);
    expect(unread.status).toBe(422);
    expect(await unread.text()).toContain("Header file size must be less than 8 MB");
    expect((await multipart("/settings/header", { file: huge }, elsewhere)).status).toBe(403);
    expect(await avatarOf()).toBe(before);
    expect(sent()).toEqual([]);

    for (const [kind, data, extension] of [
      ["avatar", webp(0), "webp"],
      ["header", PNG, "png"],
    ] as const) {
      const saved = await multipart(`/settings/${kind}`, { csrf, file: fileOf(data, "picked", "") }, cookie);
      expect(saved.status).toBe(303);
      expect(saved.headers.get("location")).toBe(`/settings?notice=${kind}`);
      const page = await (await call(`/settings?notice=${kind}`, { jar: alice.jar })).text();
      expect(page).toContain(`Your ${kind} has been updated.`);
      const account = await get<CredentialAccount>("/api/v1/accounts/verify_credentials", alice);
      expect(pathOf(account[kind])).toMatch(new RegExp(`/full\\.${extension}$`));
      expect(page).toContain(pathOf(account[kind]));
      const [update] = updateOf();
      const named = update?.object[kind === "avatar" ? "icon" : "image"];
      expect(named).toEqual({ type: "Image", mediaType: `image/${extension}`, url: account[kind] });
    }
    expect(await objectOf(before)).toBeNull();
  });
});

const le16 = (value: number) => [value & 0xff, value >> 8];
const le32 = (value: number) => [...le16(value & 0xffff), ...le16(value >>> 16)];
const be16 = (value: number) => [value >> 8, value & 0xff];
const be32 = (value: number) => [...be16(value >>> 16), ...be16(value & 0xffff)];
const textOf = (data: Uint8Array) => String.fromCodePoint(...data);

const jpegSegment = (marker: number, ...parts: (string | number[])[]) => {
  const payload = [...bytesOf(...parts)];
  return [0xff, marker, ...be16(payload.length + 2), ...payload];
};
const ifdEntry = (tag: number, type: number, count: number, value: number[]) => [
  ...le16(tag),
  ...le16(type),
  ...le32(count),
  ...value,
];
function cameraExif(orientation: number | null): number[] {
  const count = orientation === null ? 2 : 3;
  const maker = 8 + 2 + count * 12 + 4;
  const make = codes("SecretCamera\0");
  const directory = [
    ...le16(count),
    ...ifdEntry(0x010f, 2, make.length, le32(maker)),
    ...(orientation === null ? [] : ifdEntry(0x0112, 3, 1, [...le16(orientation), 0, 0])),
    ...ifdEntry(0x8825, 4, 1, le32(maker + make.length)),
    ...le32(0),
  ];
  return jpegSegment(0xe1, "Exif\0\0II", le16(42), le32(8), directory, make, "GPS 37.7749 -122.4194");
}
const JFIF = jpegSegment(0xe0, "JFIF\0", [1, 1, 0, 0, 1, 0, 1, 0, 0]);
const ICC = jpegSegment(0xe2, "ICC_PROFILE\0", [1, 1], "profile");
const ADOBE = jpegSegment(0xee, "Adobe", [0, 100, 0, 0, 0, 0, 1]);
const FRAME = jpegSegment(0xc0, [8, 0, 5, 0, 7, 3, 1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]);
const STUFFED_AND_RESTARTED_DATA = [0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56];
const SCAN = [...jpegSegment(0xda, [3, 1, 0, 2, 0x11, 3, 0x11, 0, 0x3f, 0]), ...STUFFED_AND_RESTARTED_DATA];
const END = [0xff, 0xd9];
const ORIENTED = (orientation: number) =>
  jpegSegment(0xe1, "Exif\0\0MM", be16(42), be32(8), be16(1), be16(0x0112), be16(3), be32(1), be16(orientation), [
    ...be16(0),
    ...be32(0),
  ]);
const photo = (orientation: number | null) =>
  bytesOf(
    [0xff, 0xd8],
    JFIF,
    cameraExif(orientation),
    jpegSegment(0xe1, "http://ns.adobe.com/xap/1.0/\0<x:xmpmeta>secret-xmp</x:xmpmeta>"),
    ICC,
    jpegSegment(0xed, "Photoshop 3.0\0secret-iptc"),
    ADOBE,
    jpegSegment(0xfe, "secret comment"),
    FRAME,
    SCAN,
    jpegSegment(0xfe, "secret after the scan"),
    END,
    "secret trailer",
  );
const cleanPhoto = (kept: number[]) => bytesOf([0xff, 0xd8], JFIF, kept, ICC, ADOBE, FRAME, SCAN, END);

const pngChunk = (type: string, text: string) => [...be32(text.length), ...codes(type), ...codes(text), 0, 0, 0, 0];
const PNG_HEADER_END = 33;
const taggedPng = bytesOf(
  [...PNG.subarray(0, PNG_HEADER_END)],
  pngChunk("eXIf", "secret-exif"),
  pngChunk("tEXt", "Comment\0secret-text"),
  pngChunk("iTXt", "XML:com.adobe.xmp\0secret-xmp"),
  pngChunk("tIME", "secret!"),
  [...PNG.subarray(PNG_HEADER_END)],
  "secret trailer",
);

const riffChunk = (fourcc: string, data: number[]) => [
  ...codes(fourcc),
  ...le32(data.length),
  ...data,
  ...(data.length % 2 === 0 ? [] : [0]),
];
const riff = (...chunks: number[][]) => bytesOf("RIFF", le32(4 + chunks.flat().length), "WEBP", ...chunks);
const VP8X_ALPHA = 0x10;
const VP8X_EXIF = 0x08;
const VP8X_XMP = 0x04;
const extended = (flags: number) => riffChunk("VP8X", [flags, 0, 0, 0, 8, 0, 0, 4, 0, 0]);
const ALPHA = riffChunk("ALPH", [0, 1, 2]);
const taggedWebp = riff(
  extended(VP8X_ALPHA | VP8X_EXIF | VP8X_XMP),
  ALPHA,
  riffChunk("EXIF", codes("secret-exif")),
  riffChunk("XMP ", codes("<x:xmpmeta>secret-xmp</x:xmpmeta>")),
);

const gifExtension = (label: number, ...blocks: (string | number[])[]) => [
  0x21,
  label,
  ...blocks.flatMap((block) => [block.length, ...bytesOf(block)]),
  0,
];
const GIF_SCREEN = [...bytesOf("GIF89a", [8, 0, 3, 0, 0, 0, 0])];
const LOOP = gifExtension(0xff, "NETSCAPE2.0", [1, 0, 0]);
const GRAPHIC_CONTROL = gifExtension(0xf9, [0, 10, 0, 0]);
const GIF_FRAME = [0x2c, 0, 0, 0, 0, 8, 0, 3, 0, 0, 2, 2, 0x4c, 0x01, 0];
// XMP in a GIF is not cut into sub-blocks: a "magic trailer" follows it, in which every byte leads to the terminator.
const GIF_XMP = [
  0x21,
  0xff,
  11,
  ...codes("XMP DataXMP<x:xmpmeta>secret-xmp</x:xmpmeta>"),
  1,
  ...Array.from({ length: 256 }, (_, index) => 255 - index),
  0,
];
const taggedGif = bytesOf(
  GIF_SCREEN,
  LOOP,
  gifExtension(0xfe, "secret comment"),
  GIF_XMP,
  GRAPHIC_CONTROL,
  GIF_FRAME,
  ";secret trailer",
);
const cleanGif = bytesOf(GIF_SCREEN, LOOP, GRAPHIC_CONTROL, GIF_FRAME, ";");

describe("image metadata", () => {
  it("stores a photo without its place, camera and comments, and keeps how it is turned", async () => {
    const turned = await upload(alice, { file: fileOf(photo(6), "portrait.jpg", "image/jpeg") });
    expect(turned.meta?.original).toEqual({ width: 5, height: 7, size: "5x7", aspect: 5 / 7 });
    const stored = await storedBytes(turned.url);
    expect(stored).toEqual(cleanPhoto(ORIENTED(6)));
    expect(textOf(stored)).not.toMatch(/secret|GPS|xmp|Photoshop/i);
    expect(new Uint8Array(await (await fetchMedia(turned.url)).arrayBuffer())).toEqual(stored);

    const mirrored = await upload(alice, { file: fileOf(photo(2), "mirrored.jpg", "image/jpeg") });
    expect(mirrored.meta?.original).toMatchObject({ width: 7, height: 5 });
    expect(await storedBytes(mirrored.url)).toEqual(cleanPhoto(ORIENTED(2)));
    for (const orientation of [1, null]) {
      const upright = await upload(alice, { file: fileOf(photo(orientation), "upright.jpg", "image/jpeg") });
      expect(upright.meta?.original).toMatchObject({ width: 7, height: 5 });
      expect(await storedBytes(upright.url)).toEqual(cleanPhoto([]));
    }
  });

  it("stores each other image type without its metadata, and the image itself as it was", async () => {
    const cleanWebp = riff(extended(VP8X_ALPHA), ALPHA);
    for (const [tagged, clean] of [
      [taggedPng, PNG],
      [taggedWebp, cleanWebp],
      [taggedGif, cleanGif],
    ] as const) {
      const media = await upload(alice, { file: fileOf(tagged, "tagged", "") });
      const stored = await storedBytes(media.url);
      expect(stored).toEqual(clean);
      expect(textOf(stored)).not.toMatch(/secret/);
    }
    expect(new DataView(cleanWebp.buffer).getUint32(4, true)).toBe(cleanWebp.length - 8);
  });

  it("strips a thumbnail and a profile image as it does an attachment", async () => {
    const video = await upload(alice, {
      file: fileOf(MP4, "v.mp4", "video/mp4"),
      thumbnail: fileOf(taggedPng, "thumb.png", "image/png"),
    });
    expect(await storedBytes(video.url)).toEqual(MP4);
    expect(await storedBytes(video.preview_url)).toEqual(PNG);

    const parts = { avatar: fileOf(photo(8), "me.jpg", "image/jpeg"), header: fileOf(taggedGif, "top.gif", "") };
    const response = await multipart("/api/v1/accounts/update_credentials", parts, bearer(alice), "PATCH");
    expect(response.status).toBe(200);
    const account = await response.json<CredentialAccount>();
    expect(await storedBytes(account.avatar)).toEqual(cleanPhoto(ORIENTED(8)));
    expect(await storedBytes(account.header)).toEqual(cleanGif);
    sent();
  });

  it("refuses an image that ends inside one of its own parts", async () => {
    const cut = (data: Uint8Array, length: number) => fileOf(data.subarray(0, length), "cut", "");
    const comment = taggedGif.indexOf(0xfe);
    for (const file of [
      cut(photo(6), 40),
      cut(taggedPng, PNG_HEADER_END + 10),
      cut(taggedWebp, taggedWebp.length - 4),
      cut(taggedGif, comment + 4),
    ]) {
      expect(await refusalOf(await multipart("/api/v2/media", { file }, bearer(alice)))).toEqual({
        status: 422,
        error: "Validation failed: File content type is invalid",
      });
    }
    const refused = await multipart(
      "/api/v1/accounts/update_credentials",
      { avatar: cut(taggedPng, PNG_HEADER_END + 10) },
      bearer(alice),
      "PATCH",
    );
    expect(refused.status).toBe(422);
  });

  it("reads the orientation of either byte order, and ignores one that is not a single short", () => {
    const framed = (exif: number[]) => bytesOf([0xff, 0xd8], exif, FRAME);
    expect(stripImageMetadata(framed(ORIENTED(7)), "image/jpeg")).toEqual({
      bytes: framed(ORIENTED(7)),
      transposed: true,
    });
    expect(stripImageMetadata(framed(ORIENTED(3)), "image/jpeg")?.transposed).toBe(false);
    const long = jpegSegment(0xe1, "Exif\0\0II", le16(42), le32(8), le16(1), ifdEntry(0x0112, 4, 1, le32(6)), le32(0));
    const beyond = jpegSegment(0xe1, "Exif\0\0II", le16(42), le32(4096));
    for (const exif of [long, beyond, jpegSegment(0xe1, "Exif\0\0")]) {
      expect(stripImageMetadata(framed(exif), "image/jpeg")).toEqual({ bytes: framed([]), transposed: false });
    }
    expect(stripImageMetadata(framed([...cameraExif(1), ...ORIENTED(6)]), "image/jpeg")?.bytes).toEqual(framed([]));
    expect(stripImageMetadata(framed([0xff, 0xe1, 0, 1]), "image/jpeg")).toBeNull();
    expect(stripImageMetadata(MP4, "video/mp4")).toBeNull();
  });
});

describe("what the API says it does", () => {
  it("tells clients of no quote support, and refuses a quote instead of posting it as a plain status", async () => {
    const instance = await get<{ api_versions: { mastodon: number } }>("/api/v2/instance");
    expect(instance.api_versions).toEqual({ mastodon: 6 });

    const before = await idsOf(`/api/v1/accounts/${alice.id}/statuses`, alice);
    const quote = { status: "Look at this", visibility: "public", quoted_status_id: before[0] ?? "1" };
    const refused = await call("/api/v1/statuses", { json: quote, headers: bearer(alice) });
    expect(await refusalOf(refused)).toEqual({ status: 422, error: "Validation failed: Quoting is not supported yet" });
    expect(await idsOf(`/api/v1/accounts/${alice.id}/statuses`, alice)).toEqual(before);
    const plain = await publish(alice, "No quote here", "public", { quoted_status_id: " " });
    expect(plain.quote).toBeNull();
  });
});

type Frame = { stream?: string[]; event?: string; payload?: string; error?: string; status?: number };
type Socket = { ws: WebSocket; take: (count: number) => Promise<Frame[]> };

const streaming = (query: string, headers: Record<string, string> = {}, path = "/api/v1/streaming") =>
  exports.default.fetch(new Request(`${ORIGIN}${path}${query}`, { headers: { upgrade: "websocket", ...headers } }));

// Every frame the socket received since the last take, once at least `count` have arrived.
function socketOf(response: Response): Socket {
  expect(response.status).toBe(101);
  const ws = response.webSocket;
  if (ws === null) {
    throw new Error("the upgrade carries no socket");
  }
  ws.accept();
  const frames: Frame[] = [];
  ws.addEventListener("message", (event) => {
    frames.push(JSON.parse(String(event.data)) as Frame);
  });
  const take = async (count: number) => {
    await vi.waitFor(() => expect(frames.length).toBeGreaterThanOrEqual(count), { timeout: 5000 });
    return frames.splice(0);
  };
  return { ws, take };
}

const listen = async (who: Member, query = "") => socketOf(await streaming(`?access_token=${who.token}${query}`));

// Messages on one socket are handled in order, so the answer to a request no stream takes says every request before
// it was handled.
async function ask(socket: Socket, ...requests: Doc[]): Promise<void> {
  for (const request of [...requests, { type: "subscribe", stream: "no-such-stream" }]) {
    socket.ws.send(JSON.stringify(request));
  }
  expect(await socket.take(1)).toEqual([{ error: "Unknown stream type", status: 400 }]);
}

const shown = (frames: Frame[]) => frames.map((frame) => [frame.stream?.join(" "), frame.event]);
const statusIn = (frame: Frame | undefined) => JSON.parse(frame?.payload ?? "{}") as Status;
const notificationIn = (frame: Frame | undefined) => JSON.parse(frame?.payload ?? "{}") as Notification;

describe("streaming", () => {
  it("upgrades a connection for a valid token, however the client sends it", async () => {
    expect((await streaming("")).status).toBe(401);
    expect((await streaming("?access_token=nonsense&stream=user")).status).toBe(401);
    const plain = await exports.default.fetch(new Request(`${ORIGIN}/api/v1/streaming?access_token=${alice.token}`));
    expect(plain.status).toBe(426);
    expect(await (await call("/api/v1/streaming/health")).text()).toBe("OK");
    expect((await streaming(`?access_token=${alice.token}&stream=nonsense`)).status).toBe(400);
    expect((await streaming(`?access_token=${alice.token}&stream=hashtag`)).status).toBe(400);

    const viaQuery = await streaming(`?access_token=${alice.token}&stream=user`, {}, "/api/v1/streaming/");
    expect(viaQuery.headers.get("sec-websocket-protocol")).toBeNull();
    socketOf(viaQuery).ws.close();
    socketOf(await streaming("?stream=public", bearer(alice))).ws.close();
    const viaProtocol = await streaming("?stream=hashtag&tag=Kopje", { "sec-websocket-protocol": alice.token });
    expect(viaProtocol.headers.get("sec-websocket-protocol")).toBe(alice.token);
    socketOf(viaProtocol).ws.close();

    // What a token may read decides what it may subscribe to.
    const statuses = await tokenFor(alice.id, "read:statuses");
    const notifications = await tokenFor(alice.id, "read:notifications");
    const neither = await tokenFor(alice.id, "write");
    expect((await streaming(`?access_token=${statuses}&stream=user:notification`)).status).toBe(401);
    expect((await streaming(`?access_token=${notifications}&stream=user`)).status).toBe(401);
    expect((await streaming(`?access_token=${neither}&stream=public`)).status).toBe(401);
    socketOf(await streaming(`?access_token=${notifications}&stream=user:notification`)).ws.close();
    const limited = socketOf(await streaming(`?access_token=${statuses}`));
    limited.ws.send(JSON.stringify({ type: "subscribe", stream: "user:notification" }));
    expect(await limited.take(1)).toEqual([{ error: "Access token does not have the required scopes", status: 401 }]);
    limited.ws.close();
  });

  it("tells each stream of a local status as it is posted, edited and deleted", async () => {
    const author = await listen(alice, "&stream=user");
    const follower = await listen(ben, "&stream=user");
    // One connection takes several streams, and changes them as it goes.
    const stranger = await listen(cara);
    await ask(
      stranger,
      { type: "subscribe", stream: "public:local" },
      { type: "subscribe", stream: "hashtag", tag: "#M3a1Live" },
      { type: "subscribe", stream: "public:remote" },
      { type: "subscribe", stream: "direct" },
      { type: "subscribe", stream: "list", list: "12" },
      { type: "subscribe", stream: "public:local" },
    );

    const posted = await publish(alice, "Live #m3a1live", "public");
    for (const socket of [author, follower]) {
      const frames = await socket.take(1);
      expect(shown(frames)).toEqual([["user", "update"]]);
      expect(statusIn(frames[0])).toMatchObject({ id: posted.id, content: posted.content, favourited: false });
    }
    const first = await stranger.take(2);
    expect(shown(first)).toEqual([
      ["public:local", "update"],
      ["hashtag m3a1live", "update"],
    ]);
    expect(first.map((frame) => statusIn(frame).id)).toEqual([posted.id, posted.id]);

    // A followers-only status reaches the author's followers alone, and an unlisted one no public stream.
    const hidden = await publish(alice, "For followers", "private");
    await publish(alice, "Unlisted #m3a1live", "unlisted");
    await ask(stranger, { type: "unsubscribe", stream: "hashtag", tag: "m3a1live" });
    const edited = await send<Status>(
      `/api/v1/statuses/${posted.id}`,
      alice,
      { status: "Live, edited #m3a1live" },
      "PUT",
    );
    expect(shown(await stranger.take(1))).toEqual([["public:local", "status.update"]]);
    const followed = await follower.take(3);
    expect(shown(followed)).toEqual([
      ["user", "update"],
      ["user", "update"],
      ["user", "status.update"],
    ]);
    expect(statusIn(followed[0]).id).toBe(hidden.id);
    expect(statusIn(followed[2])).toMatchObject({ id: posted.id, content: edited.content });
    expect(statusIn(followed[2]).edited_at).not.toBeNull();
    await author.take(3);

    // A direct status is on its author's home timeline and on the direct stream of whom it mentions, followed by the
    // conversation it moved on direct.
    const direct = await publish(alice, `@${cara.username} between us`, "direct");
    expect(shown(await author.take(1))).toEqual([["user", "update"]]);
    const whispered = await stranger.take(2);
    expect(shown(whispered)).toEqual([
      ["direct", "update"],
      ["direct", "conversation"],
    ]);
    expect(statusIn(whispered[0]).id).toBe(direct.id);

    await send(`/api/v1/statuses/${posted.id}`, alice, {}, "DELETE");
    await send(`/api/v1/statuses/${hidden.id}`, alice, {}, "DELETE");
    expect(await stranger.take(1)).toEqual([{ stream: ["public:local"], event: "delete", payload: posted.id }]);
    expect(await follower.take(2)).toEqual([
      { stream: ["user"], event: "delete", payload: posted.id },
      { stream: ["user"], event: "delete", payload: hidden.id },
    ]);
    for (const socket of [author, follower, stranger]) {
      socket.ws.close();
    }
  });

  it("tells an account of each notification, on the streams its token may read them on", async () => {
    const statusesOnly = await tokenFor(alice.id, "read:statuses");
    const told = await listen(alice, "&stream=user");
    const alone = await listen(alice, "&stream=user:notification");
    const untold = socketOf(await streaming(`?access_token=${statusesOnly}&stream=user`));
    const liked = await publish(alice, "Something to like", "public");
    expect(shown(await told.take(1))).toEqual([["user", "update"]]);

    await send(`/api/v1/statuses/${liked.id}/favourite`, ben);
    const favourite = await told.take(1);
    expect(shown(favourite)).toEqual([["user", "notification"]]);
    expect(notificationIn(favourite[0])).toMatchObject({
      type: "favourite",
      account: { id: ben.id },
      status: { id: liked.id, favourites_count: 1 },
    });
    expect(shown(await alone.take(1))).toEqual([["user:notification", "notification"]]);

    // A mention notifies whom it names, and a boost is a status of its own on the booster's followers' timelines.
    await publish(cara, `@${alice.username} hello`, "public");
    const boost = await send<Status>(`/api/v1/statuses/${liked.id}/reblog`, alice);
    const more = await told.take(2);
    expect(shown(more)).toEqual([
      ["user", "notification"],
      ["user", "update"],
    ]);
    expect(notificationIn(more[0])).toMatchObject({ type: "mention", account: { id: cara.id } });
    expect(statusIn(more[1])).toMatchObject({ id: boost.id, reblog: { id: liked.id } });
    expect(shown(await alone.take(1))).toEqual([["user:notification", "notification"]]);
    // A token that may not read notifications is told of the statuses alone.
    expect(shown(await untold.take(2))).toEqual([
      ["user", "update"],
      ["user", "update"],
    ]);

    // Unreblogging locally and deleting a boosted post both emit delete for the boost row.
    await send<Status>(`/api/v1/statuses/${liked.id}/unreblog`, alice);
    expect(await told.take(1)).toEqual([{ stream: ["user"], event: "delete", payload: boost.id }]);
    await untold.take(1);
    const reboost = await send<Status>(`/api/v1/statuses/${liked.id}/reblog`, alice);
    await told.take(1);
    await untold.take(1);
    await send<Status>(`/api/v1/statuses/${liked.id}`, alice, {}, "DELETE");
    expect((await told.take(2)).map((frame) => [frame.event, frame.payload])).toEqual([
      ["delete", liked.id],
      ["delete", reboost.id],
    ]);
    for (const socket of [told, alone, untold]) {
      socket.ws.close();
    }
  });

  it("tells the streams of what other servers send", async () => {
    const follower = await listen(ben, "&stream=user");
    const stranger = await listen(cara, "&stream=public");
    await ask(stranger, { type: "subscribe", stream: "public:remote" }, { type: "subscribe", stream: "public:media" });
    const author = await listen(alice, "&stream=user");
    const local = await publish(alice, "Rita will like this", "unlisted");
    await author.take(1);
    await follower.take(1);

    await create("rita", note("rita", 50, { attachment: [{ type: "Image", url: `${REMOTE}/files/50.png` }] }));
    const arrived = await follower.take(1);
    expect(shown(arrived)).toEqual([["user", "update"]]);
    const remoteStatus = statusIn(arrived[0]);
    expect(remoteStatus).toMatchObject({ uri: noteUri("rita", 50), media_attachments: [{ type: "image" }] });
    expect(shown(await stranger.take(3))).toEqual([
      ["public", "update"],
      ["public:remote", "update"],
      ["public:media", "update"],
    ]);

    await inbox("rita", {
      id: `${noteUri("rita", 50)}#updates/1`,
      type: "Update",
      object: note("rita", 50, { content: "<p>Edited by Rita</p>", updated: "2026-12-12T00:00:00Z" }),
    });
    const changed = await follower.take(1);
    expect(shown(changed)).toEqual([["user", "status.update"]]);
    expect(statusIn(changed[0])).toMatchObject({ id: remoteStatus.id, content: "<p>Edited by Rita</p>" });
    expect(shown(await stranger.take(2))).toEqual([
      ["public", "status.update"],
      ["public:remote", "status.update"],
    ]);

    // A Like and a Follow notify the account they name; a redelivered Like tells nothing twice.
    for (let delivery = 1; delivery <= 2; delivery++) {
      await act("rita", "Like", "like-live", local.uri);
    }
    await act("rita", "Undo", "unfollow-alice", {
      id: `${REMOTE}/activities/follow-rita-alice`,
      type: "Follow",
      object: alice.uri,
    });
    await act("rita", "Follow", "follow-rita-alice-again", alice.uri);
    const notified = await author.take(2);
    expect(shown(notified)).toEqual([
      ["user", "notification"],
      ["user", "notification"],
    ]);
    expect(notified.map((frame) => notificationIn(frame).type)).toEqual(["favourite", "follow"]);
    expect(notificationIn(notified[0])).toMatchObject({
      account: { acct: "rita@remote.example" },
      status: { id: local.id },
    });

    // A boost is a status on its booster's followers' timelines until it is taken back, and no public one.
    const announce = { to: [PUBLIC], cc: [`${actorUri("rita")}/followers`] };
    await act("rita", "Announce", "boost-live", local.uri, announce);
    const boosted = await follower.take(1);
    expect(shown(boosted)).toEqual([["user", "update"]]);
    expect(statusIn(boosted[0])).toMatchObject({ account: { acct: "rita@remote.example" }, reblog: { id: local.id } });
    expect(notificationIn((await author.take(1))[0])).toMatchObject({ type: "reblog", status: { id: local.id } });
    await act("rita", "Undo", "unboost-live", {
      id: `${REMOTE}/activities/boost-live`,
      type: "Announce",
      object: local.uri,
    });
    expect(await follower.take(1)).toEqual([{ stream: ["user"], event: "delete", payload: statusIn(boosted[0]).id }]);

    await act("rita", "Delete", "delete-50", { id: noteUri("rita", 50), type: "Tombstone" });
    expect(await follower.take(1)).toEqual([{ stream: ["user"], event: "delete", payload: remoteStatus.id }]);
    expect(shown(await stranger.take(3))).toEqual([
      ["public", "delete"],
      ["public:remote", "delete"],
      ["public:media", "delete"],
    ]);
    for (const socket of [follower, stranger, author]) {
      socket.ws.close();
    }
  });
});

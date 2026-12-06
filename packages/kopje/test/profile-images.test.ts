import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import { PROFILE_IMAGES, profileReleaseSql, TRANSFORMS_PER_UPLOAD } from "../src/domain/media";
import { DOOMED_AT } from "../src/domain/media-gc";
import { API_BODY_LIMIT, FILE_PART_SLACK } from "../src/mastodon/params";
import * as dataUri from "../src/platform/data-uri";
import { isAnimated } from "../src/platform/image-bytes";
import { imagesCodec, PROFILE_IMAGE_LIMIT } from "../src/platform/images";
import { restoreMarkerKey } from "../src/platform/media-files";
import type { StoreStub } from "../src/platform/store-client";
import { bearer, form, json, sql } from "./api-helpers";
import { countingStore } from "./app-helpers";
import { ANIMATED_GIF, ANIMATED_WEBP, AVIF, GIF, PNG_PLAIN } from "./fixtures/images";
import { pngOf } from "./local-emoji-helpers";
import {
  bytes,
  columnsPng,
  framesKeepingCodec,
  mediaForm,
  multipartForm,
  pathOf,
  r2Keys,
  TestCodec,
} from "./media-helpers";
import { singletonStatistics } from "./plan-audit-store";
import { aliceWithFollower } from "./profile-fixtures";
import { scopedToken } from "./read-helpers";
import { storeWith } from "./setup-helpers";
import { outbound } from "./status-helpers";
import { csrfOf, ORIGIN, signIn } from "./web-helpers";
import { decodeFixture, twoFrameWebp } from "./webp-fixtures";

// PATCH /api/v1/accounts/update_credentials with avatar and header files (mastodon/accounts.ts, mastodon/media.ts
// storeProfileImage).

async function setup(wrapStore?: (store: StoreStub) => StoreStub, codec = new TestCodec()) {
  const h = await aliceWithFollower({ images: () => codec, wrapStore });
  return { ...h, codec };
}

type H = Awaited<ReturnType<typeof setup>>;

const png = (name = "a.png") => new File([bytes(PNG_PLAIN)], name, { type: "image/png" });

const formOf = multipartForm;

function patch(h: H, token: string, body: BodyInit, headers: Record<string, string> = {}, query = "") {
  return h.request(`/api/v1/accounts/update_credentials${query}`, {
    method: "PATCH",
    body,
    headers: { authorization: `Bearer ${token}`, ...headers },
  });
}

async function answer(response: Response) {
  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}

async function profile(store: StoreStub) {
  const [row] = await sql<{ avatar_url: string | null; header_url: string | null; display_name: string }>(
    store,
    "SELECT avatar_url, header_url, display_name FROM accounts WHERE username = 'alice'",
  );
  return row;
}

async function media(store: StoreStub) {
  return sql<{ id: string; url: string; gc_at: string | null; processed: number; file_token: string }>(
    store,
    "SELECT id, url, gc_at, processed, file_token FROM media_attachments ORDER BY id",
  );
}

async function keysAfter(request: () => Promise<Response>): Promise<{ response: Response; added: string[] }> {
  const before = new Set(await r2Keys());
  const response = await request();
  return { response, added: (await r2Keys()).filter((key) => !before.has(key)) };
}

async function updates(store: StoreStub) {
  return (await outbound(store)).filter((o) => o.activity.type === "Update");
}

// Its only part is an undeclared file (ignored), so its size is all the body bound sees.
function paddedMultipart(size: number): { body: Uint8Array; type: string } {
  const boundary = "b";
  const head = `--${boundary}\r\nContent-Disposition: form-data; name="thumbnail"; filename="t.bin"\r\n\r\n`;
  const tail = `\r\n--${boundary}--\r\n`;
  const body = new Uint8Array(size);
  const encoder = new TextEncoder();
  body.set(encoder.encode(head));
  body.set(encoder.encode(tail), size - tail.length);
  return { body, type: `multipart/form-data; boundary=${boundary}` };
}

function untouchable(): ReadableStream<Uint8Array> {
  // highWaterMark 0: pull runs only when a reader asks for bytes, not when the stream is made.
  return new ReadableStream(
    {
      pull() {
        throw new Error("the body was read");
      },
    },
    { highWaterMark: 0 },
  );
}

describe("update_credentials: bounds", () => {
  it("takes a multipart body up to the text limit plus two files and refuses one byte more", async () => {
    const h = await setup();
    const limit = API_BODY_LIMIT + 2 * (PROFILE_IMAGE_LIMIT + FILE_PART_SLACK);
    expect(limit).toBe(17_858_560);
    const fits = paddedMultipart(limit);
    expect((await patch(h, h.users.alice.token, fits.body, { "content-type": fits.type })).status).toBe(200);
    const over = paddedMultipart(limit + 1);
    expect(await answer(await patch(h, h.users.alice.token, over.body, { "content-type": over.type }))).toEqual({
      status: 413,
      body: { error: "Request body is too large" },
    });
  }, 60_000);

  it("keeps 1 MiB for JSON, and for the text of a multipart body", async () => {
    const h = await setup();
    const note = "x".repeat(API_BODY_LIMIT);
    const json = JSON.stringify({ note });
    expect((await patch(h, h.users.alice.token, json, { "content-type": "application/json" })).status).toBe(413);
    const text = await patch(h, h.users.alice.token, formOf([["note", note.slice(0, API_BODY_LIMIT - 4)]]));
    expect(text.status).toBe(422);
    const over = await patch(
      h,
      h.users.alice.token,
      formOf([["note", `${note.slice(0, API_BODY_LIMIT - 4)}\u{1F600}`]]),
    );
    expect(over.status).toBe(413);
    // A 2 MiB text avatar replaced by an empty one still counts.
    const replaced = await patch(
      h,
      h.users.alice.token,
      formOf([
        ["avatar", "x".repeat(2 * API_BODY_LIMIT)],
        ["avatar", ""],
      ]),
    );
    expect(replaced.status).toBe(413);
  }, 60_000);
});

describe("update_credentials: the token before the body", () => {
  it("answers an invalid or under-scoped token without reading a multipart body", async () => {
    const h = await setup();
    const send = (token: string) =>
      h.request("/api/v1/accounts/update_credentials", {
        method: "PATCH",
        body: untouchable(),
        headers: { authorization: `Bearer ${token}`, "content-type": "multipart/form-data; boundary=b" },
        duplex: "half",
      } as RequestInit);
    expect((await send("not-a-token")).status).toBe(401);
    expect((await send(await scopedToken(h, "read:accounts"))).status).toBe(403);
  });

  it("uploads both images with a token of write:accounts only", async () => {
    const h = await setup();
    const token = await scopedToken(h, "write:accounts");
    const response = await patch(
      h,
      token,
      formOf([
        ["avatar", png()],
        ["header", png("h.png")],
      ]),
    );
    expect(response.status).toBe(200);
    const account = await response.json<{ avatar: string; header: string; avatar_static: string }>();
    const row = await profile(h.store);
    expect([account.avatar, account.header, account.avatar_static]).toEqual([
      row?.avatar_url,
      row?.header_url,
      row?.avatar_url,
    ]);
    expect(row?.avatar_url).toMatch(/^https:\/\/kopje\.test\/media\/[A-Za-z0-9_-]+\/full\.png$/);
    expect((await media(h.store)).map((m) => m.gc_at)).toEqual([null, null]);
  });
});

describe("update_credentials: avatar and header", () => {
  it("applies images and text in one transaction with one Update(Person)", async () => {
    const h = await setup();
    const before = (await updates(h.store)).length;
    const response = await patch(
      h,
      h.users.alice.token,
      formOf([
        ["display_name", "Alice"],
        ["avatar", png()],
        ["header", png("h.png")],
      ]),
    );
    expect(response.status).toBe(200);
    const sent = await updates(h.store);
    expect(sent.length - before).toBe(1);
    const row = await profile(h.store);
    expect(sent.at(-1)?.activity.object).toMatchObject({
      name: "Alice",
      icon: { type: "Image", url: row?.avatar_url },
      image: { type: "Image", url: row?.header_url },
    });
    expect(h.codec.encodeCalls.map((call) => call.format)).toEqual([
      "image/png",
      "image/png",
      "rgba",
      "image/png",
      "image/png",
      "rgba",
    ]);
    expect(
      await sql<{ blurhash: string | null }>(
        h.store,
        "SELECT m.blurhash FROM media_attachments m JOIN accounts a ON m.url IN (a.avatar_url, a.header_url) ORDER BY m.id",
      ),
    ).toEqual([{ blurhash: expect.stringMatching(/^U.{35}$/) }, { blurhash: expect.stringMatching(/^U.{35}$/) }]);
  });

  it("takes 8,388,607 bytes and refuses 8,388,608, AVIF and a string, applying nothing", async () => {
    const h = await setup();
    const padded = (size: number) => {
      const file = new Uint8Array(size);
      file.set(bytes(PNG_PLAIN));
      return new File([file], "big.png", { type: "image/png" });
    };
    expect((await patch(h, h.users.alice.token, formOf([["avatar", padded(PROFILE_IMAGE_LIMIT - 1)]]))).status).toBe(
      200,
    );
    const avatar = (await profile(h.store))?.avatar_url;
    expect(
      await answer(await patch(h, h.users.alice.token, formOf([["avatar", padded(PROFILE_IMAGE_LIMIT)]]))),
    ).toEqual({
      status: 422,
      body: {
        error: "Validation failed: Avatar must be less than 8 MB, Avatar file size must be less than 8 MB",
        details: {
          avatar: [{ error: "ERR_LESS_THAN", description: "must be less than 8 MB" }],
          avatar_file_size: [{ error: "ERR_LESS_THAN", description: "must be less than 8 MB" }],
        },
      },
    });
    const avif = new File([bytes(AVIF)], "a.avif", { type: "image/avif" });
    expect(
      await answer(
        await patch(
          h,
          h.users.alice.token,
          formOf([
            ["display_name", "Changed"],
            ["header", avif],
          ]),
        ),
      ),
    ).toEqual({
      status: 422,
      body: {
        error: "Validation failed: Header content type is invalid, Header is invalid",
        details: {
          header_content_type: [{ error: "ERR_INVALID", description: "is invalid" }],
          header: [{ error: "ERR_IS INVALID", description: "is invalid" }],
        },
      },
    });
    // Text that is not a data URI by Paperclip's pattern (its other spellings: test/data-uri.test.ts).
    for (const parts of [
      [["avatar", "x"]],
      [
        ["avatar", png()],
        ["avatar", "x"],
      ],
      [["avatar", `DATA:image/png;base64,${PNG_PLAIN}`]],
    ] as [string, string | File][][]) {
      expect(await answer(await patch(h, h.users.alice.token, formOf(parts)))).toEqual({
        status: 400,
        body: { error: "Bad Request" },
      });
    }
    expect((await patch(h, h.users.alice.token, formOf([["note", "n"]]), {}, "?header=x")).status).toBe(400);
    expect(
      (
        await h.request(
          "/api/v1/accounts/update_credentials",
          bearer(h.users.alice.token, { ...json({ avatar: "x" }), method: "PATCH" }),
        )
      ).status,
    ).toBe(400);
    const last = await patch(
      h,
      h.users.alice.token,
      formOf([
        ["header", "x"],
        ["header", png()],
        ["avatar", ""],
      ]),
    );
    expect(last.status).toBe(200);
    const row = await profile(h.store);
    expect([row?.display_name, row?.avatar_url]).toEqual(["", avatar]);
    expect(row?.header_url).not.toBeNull();
  }, 60_000);

  // Miniflare's local binding decodes one frame of a GIF, so its served file is still and the static is the image;
  // an animated served file's still static: test/account-static.test.ts, and on a real account: docs/setup.md.
  it("keeps the image as the static of a GIF the local binding serves still", async () => {
    const h = await setup();
    const gif = new File([bytes(ANIMATED_GIF)], "a.gif", { type: "image/gif" });
    const account = await (
      await patch(h, h.users.alice.token, formOf([["avatar", gif]]))
    ).json<{
      avatar: string;
      avatar_static: string;
    }>();
    expect(account.avatar_static).toBe(account.avatar);
    expect(await sql(h.store, "SELECT avatar_static_url FROM accounts WHERE username = 'alice'")).toEqual([
      { avatar_static_url: null },
    ]);
  });
});

// `avatar` and `header` as base64 data URIs (platform/data-uri.ts), decoded as Paperclip decodes them (RES-1).
describe("update_credentials: data URIs", () => {
  const uri = (payload: string, type = "image/png") => `data:${type};base64,${payload}`;
  // As Ruby's Base64.encode64 writes it, which Mastodon's own specs send: lines of 60 characters, each ending in LF.
  const encode64 = (payload: string) => `${payload.match(/.{1,60}/g)!.join("\n")}\n`;
  const sendJson = (h: H, body: Record<string, unknown>, query = "") =>
    h.request(
      `/api/v1/accounts/update_credentials${query}`,
      bearer(h.users.alice.token, { ...json(body), method: "PATCH" }),
    );
  const sendForm = (h: H, body: Record<string, string>) =>
    h.request("/api/v1/accounts/update_credentials", bearer(h.users.alice.token, form(body, { method: "PATCH" })));
  const served = async (h: H, url: string | null | undefined) =>
    (await h.request(pathOf(url ?? null))).headers.get("content-type");
  const charges = (store: StoreStub) =>
    sql(store, "SELECT name, value FROM kopje_state WHERE name LIKE 'images_%transforms:%' ORDER BY name");
  const counting = async () => {
    let calls: ReturnType<typeof countingStore> | undefined;
    const h = await setup((store) => (calls ??= countingStore(store)).stub);
    return { h, reservations: () => calls!.calls.filter((name) => name === "reserveMedia").length };
  };

  it("sets an avatar and a header from data URIs in JSON, urlencoded, multipart and the query", async () => {
    const h = await setup();
    const fromJson = await sendJson(h, { avatar: uri(encode64(PNG_PLAIN)), header: `data:;base64,${GIF}` });
    expect(fromJson.status).toBe(200);
    const first = await profile(h.store);
    expect([await served(h, first?.avatar_url), await served(h, first?.header_url)]).toEqual([
      "image/png",
      "image/webp",
    ]);
    const spaced = `${PNG_PLAIN.slice(0, 20)} ${PNG_PLAIN.slice(20, 40)}  ${PNG_PLAIN.slice(40)}`;
    expect((await sendForm(h, { avatar: uri(spaced) })).status).toBe(200);
    const second = await profile(h.store);
    expect(second?.avatar_url).not.toBe(first?.avatar_url);
    expect(await served(h, second?.avatar_url)).toBe("image/png");
    expect((await patch(h, h.users.alice.token, formOf([["header", uri(PNG_PLAIN)]]))).status).toBe(200);
    const third = await profile(h.store);
    expect(third?.header_url).not.toBe(first?.header_url);
    expect(await served(h, third?.header_url)).toBe("image/png");
    const query = `?avatar=${encodeURIComponent(uri(GIF, "image/gif"))}`;
    expect((await patch(h, h.users.alice.token, formOf([["note", "n"]]), {}, query)).status).toBe(200);
    const fourth = await profile(h.store);
    expect(fourth?.avatar_url).not.toBe(second?.avatar_url);
    expect(await served(h, fourth?.avatar_url)).toBe("image/webp");
    expect((await sendJson(h, { avatar: uri(PNG_PLAIN) }, query)).status).toBe(200);
    const fifth = await profile(h.store);
    expect(fifth?.avatar_url).not.toBe(fourth?.avatar_url);
    expect(await served(h, fifth?.avatar_url)).toBe("image/png");
  }, 60_000);

  it("takes a PNG data URI with `!` inside and without padding, and one declared as image/gif", async () => {
    const h = await setup();
    const unpadded = PNG_PLAIN.replace(/=+$/, "");
    expect(unpadded).not.toBe(PNG_PLAIN);
    const marked = `${unpadded.slice(0, 30)}!${unpadded.slice(30)}`;
    expect((await sendJson(h, { avatar: uri(marked), header: uri(PNG_PLAIN, "image/gif") })).status).toBe(200);
    const row = await profile(h.store);
    expect([await served(h, row?.avatar_url), await served(h, row?.header_url)]).toEqual(["image/png", "image/png"]);
  });

  it("refuses a data URI whose bytes are not an image, whatever it declares, charging nothing", async () => {
    const { h, reservations } = await counting();
    const before = await charges(h.store);
    const refusal = (kind: string) => ({
      status: 422,
      body: {
        error: `Validation failed: ${kind} content type is invalid, ${kind} is invalid`,
        details: {
          [`${kind.toLowerCase()}_content_type`]: [{ error: "ERR_INVALID", description: "is invalid" }],
          [kind.toLowerCase()]: [{ error: "ERR_IS INVALID", description: "is invalid" }],
        },
      },
    });
    const sent = [
      await answer(await sendJson(h, { avatar: uri(AVIF) })),
      await answer(await sendJson(h, { avatar: uri("@@@@") })),
      await answer(await sendJson(h, { header: uri("") })),
      await answer(await patch(h, h.users.alice.token, formOf([["header", uri(AVIF, "image/avif")]]))),
    ];
    expect(sent).toEqual([refusal("Avatar"), refusal("Avatar"), refusal("Header"), refusal("Header")]);
    expect(reservations()).toBe(0);
    expect(h.codec.calls).toBe(0);
    expect(await media(h.store)).toEqual([]);
    expect(await charges(h.store)).toEqual(before);
    expect(await profile(h.store)).toEqual({ avatar_url: null, header_url: null, display_name: "" });
  });

  it("decides by the last part when a data URI and a file are sent for the same name", async () => {
    const h = await setup();
    const gif = uri(GIF, "image/gif");
    expect(
      (
        await patch(
          h,
          h.users.alice.token,
          formOf([
            ["avatar", gif],
            ["avatar", png()],
          ]),
        )
      ).status,
    ).toBe(200);
    const fileLast = await profile(h.store);
    expect(await served(h, fileLast?.avatar_url)).toBe("image/png");
    expect(
      (
        await patch(
          h,
          h.users.alice.token,
          formOf([
            ["avatar", png()],
            ["avatar", gif],
          ]),
        )
      ).status,
    ).toBe(200);
    const textLast = await profile(h.store);
    expect(textLast?.avatar_url).not.toBe(fileLast?.avatar_url);
    expect(await served(h, textLast?.avatar_url)).toBe("image/webp");
  });

  it("answers 413 for a data URI past the text bound, decoding nothing", async () => {
    const { h, reservations } = await counting();
    const decoded = vi.spyOn(dataUri, "decodeRubyBase64");
    try {
      const padded = (bytes: number) => {
        const value = uri(PNG_PLAIN);
        return `${value}${" ".repeat(bytes - value.length)}`;
      };
      // `{"avatar":""}` is 13 bytes, and the name `avatar` 6.
      const half = Math.floor(API_BODY_LIMIT / 2);
      const over = [
        await answer(await sendJson(h, { avatar: padded(API_BODY_LIMIT - 13 + 1) })),
        await answer(await patch(h, h.users.alice.token, formOf([["avatar", padded(API_BODY_LIMIT - 6 + 1)]]))),
        await answer(
          await patch(
            h,
            h.users.alice.token,
            formOf([
              ["avatar", padded(half)],
              ["avatar", padded(half)],
            ]),
          ),
        ),
      ];
      expect(over).toEqual(
        Array.from({ length: 3 }, () => ({ status: 413, body: { error: "Request body is too large" } })),
      );
      expect(decoded).not.toHaveBeenCalled();
      expect(reservations()).toBe(0);
      expect(h.codec.calls).toBe(0);
      expect(await media(h.store)).toEqual([]);
      expect(await profile(h.store)).toEqual({ avatar_url: null, header_url: null, display_name: "" });
      expect((await sendJson(h, { avatar: padded(API_BODY_LIMIT - 13) })).status).toBe(200);
      expect(decoded).toHaveBeenCalledTimes(1);
      expect(reservations()).toBe(1);
      expect((await profile(h.store))?.avatar_url).toMatch(/\/full\.png$/);
    } finally {
      decoded.mockRestore();
    }
  }, 60_000);
});

// Mastodon's 400×400 avatar crop and 750,000-pixel header box (platform/images.ts fullEdge).
describe("update_credentials: the avatar's and header's shape", () => {
  const LEFT = [0, 160, 0] as const;
  const CENTRE = [255, 0, 0] as const;
  const RIGHT = [0, 0, 255] as const;
  // A 4000×1000 PNG whose centre band (the 400×400 crop's 1500 to 2500, and more) is CENTRE, with LEFT and RIGHT sides.
  const marker = async (name = "m.png") =>
    new File([await columnsPng(4000, 1000, (x) => (x < 1400 ? LEFT : x < 2600 ? CENTRE : RIGHT))], name, {
      type: "image/png",
    });

  async function look(h: H, url: string) {
    const file = new Uint8Array(await (await h.request(new URL(url).pathname)).arrayBuffer());
    const webp = await imagesCodec(env.IMAGES).encode(file, { format: "image/webp", still: true });
    const { data, width, height } = await decodeFixture(webp);
    const at = (x: number) => [
      ...data.subarray(4 * (Math.floor(height / 2) * width + x), 4 * (Math.floor(height / 2) * width + x) + 3),
    ];
    return { size: [width, height], colours: [at(2), at(Math.floor(width / 2)), at(width - 3)] };
  }

  const near = (colours: number[][], expected: (readonly number[])[]) =>
    colours.every((colour, i) => colour.every((value, j) => Math.abs(value - expected[i]![j]!) < 24));

  it("crops an avatar to 400×400 around its centre and names it in Update(Person)", async () => {
    const h = await setup();
    const response = await patch(h, h.users.alice.token, formOf([["avatar", await marker()]]));
    expect(response.status).toBe(200);
    const account = await response.json<{ avatar: string }>();
    const shown = await look(h, account.avatar);
    expect(shown.size).toEqual([400, 400]);
    expect(near(shown.colours, [CENTRE, CENTRE, CENTRE]), JSON.stringify(shown.colours)).toBe(true);
    expect(h.codec.outputs[0]?.transforms).toEqual([{ width: 400, height: 400, fit: "cover" }]);
    expect((await updates(h.store)).at(-1)?.activity.object).toMatchObject({ icon: { url: account.avatar } });
  }, 30_000);

  it("crops the settings page's avatar to 400×400 around its centre", async () => {
    const h = await setup();
    const browser = await signIn(h);
    const response = await h.request("/settings/avatar", {
      method: "POST",
      headers: { cookie: browser.cookie, origin: ORIGIN },
      body: formOf([
        ["csrf", await csrfOf(h, browser)],
        ["file", await marker()],
      ]),
    });
    expect(response.status).toBe(303);
    const avatar = (await profile(h.store))?.avatar_url;
    const shown = await look(h, avatar!);
    expect(shown.size).toEqual([400, 400]);
    expect(near(shown.colours, [CENTRE, CENTRE, CENTRE]), JSON.stringify(shown.colours)).toBe(true);
  }, 30_000);

  it("enlarges a small avatar to 400×400", async () => {
    const h = await setup();
    const small = new File([await columnsPng(200, 50)], "s.png", { type: "image/png" });
    const response = await patch(h, h.users.alice.token, formOf([["avatar", small]]));
    expect((await look(h, (await response.json<{ avatar: string }>()).avatar)).size).toEqual([400, 400]);
  });

  it("scales a header down to Mastodon's 750,000-pixel box", async () => {
    const h = await setup();
    const response = await patch(h, h.users.alice.token, formOf([["header", await marker()]]));
    const shown = await look(h, (await response.json<{ header: string }>()).header);
    expect(shown.size).toEqual([1732, 433]);
    expect(near(shown.colours, [LEFT, CENTRE, RIGHT]), JSON.stringify(shown.colours)).toBe(true);
    const own = await setup();
    const header = new File([await columnsPng(1000, 750)], "h.png", { type: "image/png" });
    const kept = await patch(own, own.users.alice.token, formOf([["header", header]]));
    expect((await look(own, (await kept.json<{ header: string }>()).header)).size).toEqual([1000, 750]);
    expect(own.codec.outputs[0]?.transforms).toEqual([]);
  }, 30_000);

  it("answers 500 for an avatar and a header Images left unshaped, applying nothing", async () => {
    for (const [kind, output] of [
      ["avatar", await columnsPng(401, 400)],
      ["header", await columnsPng(1733, 433)],
    ] as const) {
      const h = await setup();
      h.codec.encodeResponder = (_options, index) => (index === 0 ? output : null);
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const file = await marker();
      const { response, added } = await keysAfter(() => patch(h, h.users.alice.token, formOf([[kind, file]])));
      expect(errors.mock.calls).toContainEqual([
        { event: "kopje.media.transform_failed", detail: `output is not of the ${kind}'s shape` },
      ]);
      errors.mockRestore();
      expect(response.status, kind).toBe(500);
      expect(h.codec.encodeCalls, kind).toHaveLength(1);
      expect(await profile(h.store)).toEqual({ avatar_url: null, header_url: null, display_name: "" });
      expect(await media(h.store)).toEqual([]);
      expect(added).toEqual([]);
    }
  }, 30_000);

  it("sets a still avatar and header when Images leaves an animation unshaped", async () => {
    // Images answers every animated output at the animation's own 8×6.
    const h = await setup(undefined, framesKeepingCodec());
    const header = await twoFrameWebp(2000, 1000);
    const response = await patch(
      h,
      h.users.alice.token,
      formOf([
        ["avatar", new File([bytes(ANIMATED_WEBP)], "a.webp", { type: "image/webp" })],
        ["header", new File([header], "h.webp", { type: "image/webp" })],
      ]),
    );
    expect(response.status).toBe(200);
    const account = await response.json<{
      avatar: string;
      avatar_static: string;
      header: string;
      header_static: string;
    }>();
    expect([account.avatar_static, account.header_static]).toEqual([account.avatar, account.header]);
    for (const url of [account.avatar, account.header]) {
      expect(
        isAnimated(new Uint8Array(await (await h.request(new URL(url).pathname)).arrayBuffer()), "image/webp"),
      ).toBe(false);
    }
    expect((await look(h, account.avatar)).size).toEqual([400, 400]);
    expect(Math.max(...(await look(h, account.header)).size)).toBe(1225);
    const rows = await media(h.store);
    expect(rows).toHaveLength(2);
    expect(
      (
        await sql<{ name: string; value: string }>(
          h.store,
          "SELECT name, value FROM kopje_state WHERE name LIKE 'images_%transforms:%' ORDER BY name",
        )
      ).map((row) => [row.name.split(":")[0], row.value]),
    ).toEqual([
      ["images_account_transforms", String(2 * TRANSFORMS_PER_UPLOAD)],
      ["images_transforms", String(2 * TRANSFORMS_PER_UPLOAD)],
    ]);
    const keys = await r2Keys();
    for (const row of rows) {
      expect(keys).toEqual(expect.arrayContaining([`files/${row.file_token}/full`, `files/${row.file_token}/small`]));
    }
  }, 30_000);

  it("keeps a stored avatar's files when only text changes", async () => {
    const h = await setup();
    const set = await patch(h, h.users.alice.token, formOf([["avatar", await marker()]]));
    const { avatar } = await set.json<{ avatar: string }>();
    const before = new Uint8Array(await (await h.request(new URL(avatar).pathname)).arrayBuffer());
    const calls = h.codec.calls;
    const keys = await r2Keys();
    const changed = await patch(h, h.users.alice.token, formOf([["display_name", "Alice"]]));
    expect((await changed.json<{ avatar: string }>()).avatar).toBe(avatar);
    expect(new Uint8Array(await (await h.request(new URL(avatar).pathname)).arrayBuffer())).toEqual(before);
    expect([h.codec.calls, await r2Keys()]).toEqual([calls, keys]);
  }, 30_000);
});

describe("update_credentials: upload ownership", () => {
  it("discards the avatar when the header fails after it, and applies nothing", async () => {
    const h = await setup();
    let encodes = 0;
    const encode = h.codec.encode.bind(h.codec);
    h.codec.encode = (input, options) => (++encodes > 2 ? Promise.reject(new Error("down")) : encode(input, options));
    const { response, added } = await keysAfter(() =>
      patch(
        h,
        h.users.alice.token,
        formOf([
          ["display_name", "Never"],
          ["avatar", png()],
          ["header", png("h.png")],
        ]),
      ),
    );
    expect(response.status).toBe(500);
    expect(await profile(h.store)).toEqual({ avatar_url: null, header_url: null, display_name: "" });
    expect(await media(h.store)).toEqual([]);
    expect(added).toEqual([]);
  });

  it("discards the uploads when the Store answers upload_gone", async () => {
    const h = await setup((store) =>
      storeWith(store, {
        updateCredentials: async (...args: unknown[]) => {
          await sql(store, "UPDATE media_attachments SET gc_at = ?", DOOMED_AT);
          return (store.updateCredentials as (...a: unknown[]) => Promise<unknown>)(...args);
        },
      }),
    );
    const { response, added } = await keysAfter(() => patch(h, h.users.alice.token, formOf([["avatar", png()]])));
    // As Rails answers a base error (M1: an unsaved Account's errors.add(:base, :invalid, message: ...)).
    expect(await response.clone().text()).toBe(
      '{"error":"Validation failed: The upload expired","details":{"base":[{"error":"ERR_INVALID","description":"The upload expired"}]}}',
    );
    expect(response.status).toBe(422);
    expect(await profile(h.store)).toEqual({ avatar_url: null, header_url: null, display_name: "" });
    expect(await media(h.store)).toEqual([]);
    expect(added).toEqual([]);
  });

  it("discards an upload whose completion committed but whose answers were lost", async () => {
    let completions = 0;
    const h = await setup((store) =>
      storeWith(store, {
        completeMedia: async (...args: unknown[]) => {
          await (store.completeMedia as (...a: unknown[]) => Promise<unknown>)(...args);
          completions++;
          throw new Error("lost answer");
        },
      }),
    );
    const { response, added } = await keysAfter(() => patch(h, h.users.alice.token, formOf([["avatar", png()]])));
    expect(response.status).toBe(500);
    expect(completions).toBe(2);
    expect(await profile(h.store)).toEqual({ avatar_url: null, header_url: null, display_name: "" });
    expect(await media(h.store)).toEqual([]);
    expect(added).toEqual([]);
  });
});

describe("profile image release", () => {
  it("dooms an imported avatar whose URL is malformed UTF-8, reading the account index at 10,000 uploads", async () => {
    const h = await setup();
    const alice = h.users.alice.id;
    const raw = "CAST(X'68747470733a2f2f6b6f706a652e746573742f6d656469612f78ff2f66756c6c2e706e67' AS TEXT)";
    await runInDurableObject(h.store, (_instance, state) => {
      state.storage.sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000)
				INSERT INTO media_attachments (id, account_id, type, url)
				SELECT CAST(910000000000000000 + i AS TEXT), ?1, 'image', 'https://kopje.test/media/k' || i || '/full.png' FROM n`,
        alice,
      );
      state.storage.sql.exec(
        `INSERT INTO media_attachments (id, account_id, type, url) VALUES ('900000000000000001', ?1, 'image', ${raw})`,
        alice,
      );
      state.storage.sql.exec(`UPDATE accounts SET avatar_url = ${raw} WHERE id = ?`, alice);
    });
    // RES-7: under the plan audit's singleton statistics only the pin keeps the account index.
    const plan = await runInDurableObject(h.store, (_instance, state) => {
      singletonStatistics(state.storage.sql);
      return state.storage.sql
        .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${profileReleaseSql("avatar")}`, alice, "x")
        .toArray()
        .map((row) => row.detail)
        .join("\n");
    });
    expect(plan).toMatch(/SEARCH media_attachments USING INDEX media_attachments_account \(account_id=\?\)/);
    expect(plan).not.toMatch(/SCAN/);
    expect((await patch(h, h.users.alice.token, formOf([["avatar", png()]]))).status).toBe(200);
    expect(await sql(h.store, "SELECT count(*) AS n FROM media_attachments WHERE id = '900000000000000001'")).toEqual([
      { n: 0 },
    ]);
    expect(
      await sql(h.store, "SELECT count(*) AS n FROM media_attachments WHERE id LIKE '91%' AND gc_at IS NULL"),
    ).toEqual([{ n: 10_000 }]);
  }, 60_000);

  it("keeps an upload both images name until the last of them is replaced", async () => {
    const h = await setup();
    expect((await patch(h, h.users.alice.token, formOf([["avatar", png()]]))).status).toBe(200);
    await sql(h.store, "UPDATE accounts SET header_url = avatar_url WHERE username = 'alice'");
    const [shared] = await media(h.store);
    const keys = [`files/${shared!.file_token}/full`, `files/${shared!.file_token}/small`, `originals/${shared!.id}`];
    const present = async () => (await r2Keys()).filter((key) => keys.includes(key)).toSorted();
    expect(await present()).toEqual([...keys].toSorted());
    expect((await patch(h, h.users.alice.token, formOf([["header", png("h.png")]]))).status).toBe(200);
    expect((await media(h.store)).find((row) => row.id === shared!.id)?.gc_at).toBeNull();
    expect(await present()).toEqual([...keys].toSorted());
    expect((await patch(h, h.users.alice.token, formOf([["avatar", png("a2.png")]]))).status).toBe(200);
    expect((await media(h.store)).find((row) => row.id === shared!.id)).toBeUndefined();
    expect(await present()).toEqual([]);
  });
});

// What the pipeline refuses after Paperclip's checks pass (docs/mastodon-deviations.md, Profile credentials).
describe("update_credentials: the pipeline's refusals", () => {
  it("answers them as the image's problems", async () => {
    const h = await setup();
    h.codec.infoResult = { format: "image/svg+xml" };
    expect(await (await patch(h, h.users.alice.token, formOf([["avatar", png()]]))).text()).toBe(
      '{"error":"Validation failed: Avatar content type is invalid, Avatar is invalid","details":{"avatar_content_type":[{"error":"ERR_INVALID","description":"is invalid"}],"avatar":[{"error":"ERR_IS INVALID","description":"is invalid"}]}}',
    );
    const big = await setup();
    big.codec.infoResult = { format: "image/png", width: 7681, height: 4320 };
    const response = await patch(big, big.users.alice.token, formOf([["header", png()]]));
    expect(response.status).toBe(422);
    expect(await response.text()).toBe(
      '{"error":"Validation failed: Header dimensions exceed 33177600 pixels","details":{"header":[{"error":"ERR_INVALID","description":"dimensions exceed 33177600 pixels"}]}}',
    );
    expect(big.codec.encodeCalls).toEqual([]);
    expect(await profile(big.store)).toEqual({ avatar_url: null, header_url: null, display_name: "" });
  });

  it("takes an avatar and a header of 33,177,600 pixels, each in its shape", async () => {
    const h = await setup();
    const at = await pngOf(7680, 4320);
    const response = await patch(
      h,
      h.users.alice.token,
      formOf([
        ["avatar", new File([at], "a.png", { type: "image/png" })],
        ["header", new File([at], "h.png", { type: "image/png" })],
      ]),
    );
    expect(response.status).toBe(200);
    expect(await profile(h.store)).toMatchObject({
      avatar_url: expect.stringMatching(/\/full\.png$/),
      header_url: expect.stringMatching(/\/full\.png$/),
    });
    const sizes = await sql<{ kind: string; original: string }>(
      h.store,
      `SELECT CASE WHEN m.url = a.avatar_url THEN 'avatar' ELSE 'header' END AS kind,
				json_extract(m.meta, '$.original') AS original
			FROM media_attachments m JOIN accounts a ON m.url IN (a.avatar_url, a.header_url) ORDER BY kind`,
    );
    expect(sizes.map(({ kind, original }) => [kind, JSON.parse(original) as unknown])).toEqual([
      ["avatar", { width: 400, height: 400 }],
      ["header", { width: 1155, height: 650 }],
    ]);
  }, 30_000);
});

describe("the settings page", () => {
  it("shows an image's problems as the API words them", async () => {
    const h = await setup();
    const browser = await signIn(h);
    const upload = async (kind: string, file: Uint8Array, type: string) => {
      const response = await h.request(`/settings/${kind}`, {
        method: "POST",
        headers: { cookie: browser.cookie, origin: ORIGIN },
        body: mediaForm(file, { csrf: await csrfOf(h, browser) }, "f", type),
      });
      expect(response.status).toBe(422);
      return response.text();
    };
    expect(await upload("avatar", new TextEncoder().encode("not an image"), "text/plain")).toContain(
      "Validation failed: Avatar content type is invalid, Avatar is invalid",
    );
    h.codec.infoResult = { format: "image/png", width: 7681, height: 4320 };
    expect(await upload("header", bytes(PNG_PLAIN), "image/png")).toContain(
      "Validation failed: Header dimensions exceed 33177600 pixels",
    );
    expect(h.codec.encodeCalls).toEqual([]);
    expect(await profile(h.store)).toEqual({ avatar_url: null, header_url: null, display_name: "" });
    expect(h.doorbell).not.toHaveBeenCalled();
  });

  it("rings the delivery doorbell once for each avatar and header it sets", async () => {
    const h = await setup();
    const browser = await signIn(h);
    for (const [i, kind] of PROFILE_IMAGES.entries()) {
      const response = await h.request(`/settings/${kind}`, {
        method: "POST",
        headers: { cookie: browser.cookie, origin: ORIGIN },
        body: formOf([
          ["csrf", await csrfOf(h, browser)],
          ["file", png()],
        ]),
      });
      expect(response.status, kind).toBe(303);
      expect(h.doorbell, kind).toHaveBeenCalledTimes(i + 1);
    }
  });

  it("refuses an expired session without reading the body", async () => {
    const h = await setup();
    const response = await h.request("/settings/avatar", {
      method: "POST",
      body: untouchable(),
      headers: {
        origin: ORIGIN,
        cookie: "__Host-kopje_session=expired",
        "content-type": "multipart/form-data; boundary=b",
      },
      duplex: "half",
    } as RequestInit);
    expect(response.status).toBe(302);
  });
});

describe("update_credentials with an unreadable restore marker", () => {
  it("applies an avatar: an ordinary image's start does not read the marker", async () => {
    const h = await setup();
    const key = restoreMarkerKey(h.store.id.toString());
    await env.MEDIA.put(key, "{");
    try {
      const response = await patch(h, h.users.alice.token, formOf([["avatar", png()]]));
      expect(response.status).toBe(200);
      expect((await profile(h.store))?.avatar_url).toMatch(/\/full\.png$/);
    } finally {
      await env.MEDIA.delete(key);
    }
  });
});

import type { Context, Hono } from "hono";

import type { MediaRow } from "../core/model";
import { coreStore } from "../db/core-store";
import { accountFor, type Api, domainOf, formFields, invalidJson, notFoundJson } from "./http";
import { presentMedia } from "./presenters";
import type { MediaMeta } from "./types";
import {
  deleteStored,
  exceedsUpload,
  PLAYABLE_BYTES,
  PROFILE_IMAGE_BYTES,
  storeAttachment,
  storeImage,
  uploadOf,
} from "./uploads";

// The media endpoints: an upload waits, its account's alone, until a status takes it (POST /api/v1/statuses'
// media_ids). Processing is done before the answer, so both versions of the upload answer 200 with the attachment.

const MEDIA = "/api/v1/media/:id{[0-9]+}";
const MAX_DESCRIPTION = 1500;

type Details = { description?: string; focus?: { x: number; y: number } };

// `focus` is "x,y", each from -1 to 1 and clamped to that.
function detailsOf(form: Record<string, string>): Details | { error: string } {
  const details: Details = {};
  if (form.description !== undefined) {
    if ([...form.description].length > MAX_DESCRIPTION) {
      return { error: `Description is too long (maximum is ${MAX_DESCRIPTION} characters)` };
    }
    details.description = form.description;
  }
  if (form.focus !== undefined) {
    const [x, y, ...rest] = form.focus.split(",").map((part) => (part.trim() === "" ? Number.NaN : Number(part)));
    if (x === undefined || y === undefined || rest.length > 0 || !Number.isFinite(x) || !Number.isFinite(y)) {
      return { error: "Focus is invalid" };
    }
    const clamp = (value: number) => Math.min(1, Math.max(-1, value));
    details.focus = { x: clamp(x), y: clamp(y) };
  }
  return details;
}

type Thumbnail = { preview_key: string; meta: MediaMeta } | { error: string } | null;

// The image a video or an audio file is shown by; an image is its own, and takes none.
async function thumbnailOf(c: Context<Api>, type: string): Promise<Thumbnail> {
  const file = await uploadOf(c, "thumbnail");
  if (file === null || type === "image") {
    return null;
  }
  const stored = await storeImage(c.env, file, "small");
  if ("error" in stored) {
    return { error: `Thumbnail ${stored.error}` };
  }
  return { preview_key: stored.key, meta: stored.size === undefined ? {} : { small: stored.size } };
}

async function upload(c: Context<Api>) {
  const account = await accountFor(c, "write:media");
  if (account instanceof Response) {
    return account;
  }
  if (exceedsUpload(c, PLAYABLE_BYTES)) {
    return c.json({ error: "Request entity too large" }, 413);
  }
  const details = detailsOf(await formFields(c));
  if ("error" in details) {
    return invalidJson(c, details.error);
  }
  const file = await uploadOf(c, "file");
  if (file === null) {
    return invalidJson(c, "File can't be blank");
  }
  const stored = await storeAttachment(c.env, file);
  if ("error" in stored) {
    return invalidJson(c, `File ${stored.error}`);
  }
  const thumbnail = await thumbnailOf(c, stored.type);
  if (thumbnail !== null && "error" in thumbnail) {
    await deleteStored(c.env, [stored.storage_key]);
    return invalidJson(c, thumbnail.error);
  }
  const { meta, ...columns } = stored;
  const focus = details.focus === undefined ? {} : { focus: details.focus };
  const row = await coreStore(c.env).createMedia({
    ...columns,
    account_id: account.id,
    preview_key: thumbnail?.preview_key ?? stored.preview_key,
    description: details.description ?? "",
    meta_json: JSON.stringify({ ...meta, ...thumbnail?.meta, ...focus }),
  });
  return c.json(presentMedia(row, domainOf(account)));
}

// The account's own upload the path names, whether a status shows it yet or not.
async function ownMedia(c: Context<Api>, accountId: string): Promise<MediaRow | null> {
  const row = await coreStore(c.env).media(c.req.param("id") ?? "", accountId);
  return row !== null && row.account_id === accountId && row.storage_key !== null ? row : null;
}

async function change(c: Context<Api>) {
  const account = await accountFor(c, "write:media");
  if (account instanceof Response) {
    return account;
  }
  if (exceedsUpload(c, PROFILE_IMAGE_BYTES)) {
    return c.json({ error: "Request entity too large" }, 413);
  }
  const current = await ownMedia(c, account.id);
  if (current === null) {
    return notFoundJson(c);
  }
  const details = detailsOf(await formFields(c));
  if ("error" in details) {
    return invalidJson(c, details.error);
  }
  const thumbnail = await thumbnailOf(c, current.type);
  if (thumbnail !== null && "error" in thumbnail) {
    return invalidJson(c, thumbnail.error);
  }
  const focus = details.focus === undefined ? {} : { focus: details.focus };
  const meta = { ...(JSON.parse(current.meta_json) as MediaMeta), ...thumbnail?.meta, ...focus };
  const saved = await coreStore(c.env).updateMedia(current.id, account.id, {
    ...(details.description === undefined ? {} : { description: details.description }),
    ...(thumbnail === null ? {} : { preview_key: thumbnail.preview_key }),
    meta_json: JSON.stringify(meta),
  });
  if (thumbnail !== null) {
    await deleteStored(c.env, [current.preview_key]);
  }
  return saved === null ? notFoundJson(c) : c.json(presentMedia(saved, domainOf(account)));
}

export function registerMediaRoutes(api: Hono<Api>): void {
  api.post("/api/v1/media", (c) => upload(c));
  api.post("/api/v2/media", (c) => upload(c));

  // An upload is its owner's to read; once a status shows it, whoever may read the status may.
  api.get(MEDIA, async (c) => {
    const account = await accountFor(c, ["read:statuses", "write:media"]);
    if (account instanceof Response) {
      return account;
    }
    const row = await coreStore(c.env).media(c.req.param("id"), account.id);
    return row === null ? notFoundJson(c) : c.json(presentMedia(row, domainOf(account)));
  });

  api.put(MEDIA, (c) => change(c));

  api.delete(MEDIA, async (c) => {
    const account = await accountFor(c, "write:media");
    if (account instanceof Response) {
      return account;
    }
    const deleted = await coreStore(c.env).deleteMedia(c.req.param("id"), account.id);
    if (deleted === "missing") {
      return notFoundJson(c);
    }
    if (deleted === "attached") {
      return c.json({ error: "Media attachment is currently used by a status" }, 422);
    }
    await deleteStored(c.env, [deleted.storage_key, deleted.preview_key]);
    return c.json({});
  });
}

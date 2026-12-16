import { encode } from "blurhash";
import type { Context } from "hono";

import type { NewMedia } from "../core/model";
import { stripImageMetadata } from "../platform/image-strip";
import { logWarn } from "../platform/log";
import { fileKey, type MediaVariant, pathOfStoredKey, VARIANT_TYPES } from "../platform/media-files";
import { type SniffedMedia, sniffMedia } from "../platform/media-sniff";
import { randomToken } from "../security/tokens";
import type { MediaMeta, MediaSize } from "./types";

// Uploaded files on their way into R2. A file is what its first bytes say it is; an image is stored without the
// metadata it carried, a still one with a preview and a blurhash when Cloudflare Images makes them, and video and
// audio are stored as uploaded.

const MIB = 1024 * 1024;
export const IMAGE_BYTES = 16 * MIB;
export const PLAYABLE_BYTES = 40 * MIB;
export const PROFILE_IMAGE_BYTES = 8 * MIB;

// Every signature, and an image's size past the metadata most files carry before it.
const HEAD_BYTES = 256 * 1024;
// What a multipart body adds around its files and fields.
const FORM_OVERHEAD_BYTES = MIB;

const PREVIEW = { width: 400, height: 400, fit: "scale-down" } as const;
const BLURHASH_EDGE = 32;

// What a refused file is told, to follow the field's name ("File", "Avatar").
export type UploadRefusal = { error: string };

// Whether a request says it carries more than an upload of `limit` bytes can, before any of it is read.
export function exceedsUpload(c: Context, limit: number): boolean {
  return Number(c.req.header("content-length") ?? 0) > limit + FORM_OVERHEAD_BYTES;
}

// A file a multipart request sent under `name`; null for a text field or none.
export async function uploadOf(c: Context, name: string): Promise<File | null> {
  const body = await c.req.parseBody().catch(() => ({}));
  const raw = (body as Record<string, unknown>)[name];
  const value: unknown = Array.isArray(raw) ? raw.at(-1) : raw;
  return value instanceof File ? value : null;
}

async function sniffFile(file: Blob): Promise<SniffedMedia | null> {
  return sniffMedia(new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer()));
}

function sizeOf({ width, height }: { width?: number; height?: number }): MediaSize | undefined {
  return width === undefined || height === undefined
    ? undefined
    : { width, height, size: `${width}x${height}`, aspect: width / height };
}

// The stored key of a file, as /media/ serves it: `<token>/<variant>.<ext>`.
async function put(env: Env, token: string, variant: MediaVariant, file: Blob, mime: string): Promise<string> {
  await env.MEDIA.put(fileKey(token, variant), file, { httpMetadata: { contentType: mime } });
  return `${token}/${variant}.${VARIANT_TYPES[variant].get(mime) ?? ""}`;
}

const INVALID: UploadRefusal = { error: "content type is invalid" };

type StrippedUpload = { file: Blob; size: MediaSize | undefined };

async function strippedImage(file: Blob, sniffed: SniffedMedia): Promise<StrippedUpload | null> {
  const stripped = stripImageMetadata(new Uint8Array(await file.arrayBuffer()), sniffed.mime);
  if (stripped === null) {
    return null;
  }
  const encoded = sizeOf(sniffed);
  const turned = stripped.transposed && encoded !== undefined;
  return {
    file: new Blob([stripped.bytes], { type: sniffed.mime }),
    size: turned ? sizeOf({ width: encoded.height, height: encoded.width }) : encoded,
  };
}

const failureOf = (error: unknown) => ({ message: error instanceof Error ? error.message : "unknown" });

// Deletes the R2 objects stored keys name. A failure leaves an orphan and is logged, never raised.
export async function deleteStored(env: Env, storedKeys: readonly (string | null)[]): Promise<void> {
  const keys = storedKeys.flatMap((stored) => pathOfStoredKey(stored ?? "")?.key ?? []);
  try {
    if (keys.length > 0) {
      await env.MEDIA.delete(keys);
    }
  } catch (error) {
    logWarn("kopje.media.delete_failed", failureOf(error));
  }
}

type Preview = { file: Blob; size: MediaSize | undefined };

// The preview and the blurhash Cloudflare Images makes of a still image, each null where the binding is missing or
// fails, as in local development: the image is then shown at full size, or without a blurhash.
async function previewOf(env: Env, file: Blob): Promise<Preview | null> {
  try {
    const input = env.IMAGES.input(file.stream() as ReadableStream<Uint8Array>);
    const small = await (await input.transform(PREVIEW).output({ format: "image/webp" })).response().blob();
    const sniffed = await sniffFile(small);
    return sniffed?.mime === "image/webp" ? { file: small, size: sizeOf(sniffed) } : null;
  } catch (error) {
    logWarn("kopje.media.preview_failed", failureOf(error));
    return null;
  }
}

async function blurhashOf(env: Env, file: Blob): Promise<string | null> {
  const square = { width: BLURHASH_EDGE, height: BLURHASH_EDGE, fit: "squeeze" } as const;
  try {
    const input = env.IMAGES.input(file.stream() as ReadableStream<Uint8Array>);
    const raw = await input.transform(square).output({ format: "rgba" });
    const pixels = new Uint8ClampedArray(await raw.response().arrayBuffer());
    const whole = pixels.length === BLURHASH_EDGE * BLURHASH_EDGE * 4;
    return whole ? encode(pixels, BLURHASH_EDGE, BLURHASH_EDGE, 4, 3) : null;
  } catch (error) {
    logWarn("kopje.media.blurhash_failed", failureOf(error));
    return null;
  }
}

export type StoredAttachment = Pick<NewMedia, "type" | "mime_type" | "storage_key" | "preview_key" | "blurhash"> & {
  meta: MediaMeta;
};

// A status attachment: an image of up to 16 MiB, or video or audio of up to 40 MiB.
export async function storeAttachment(env: Env, file: Blob): Promise<StoredAttachment | UploadRefusal> {
  const sniffed = await sniffFile(file);
  if (sniffed === null) {
    return INVALID;
  }
  const limit = sniffed.kind === "image" ? IMAGE_BYTES : PLAYABLE_BYTES;
  if (file.size > limit) {
    return { error: `file size must be less than ${limit / MIB} MB` };
  }
  const upload = sniffed.kind === "image" ? await strippedImage(file, sniffed) : { file, size: sizeOf(sniffed) };
  if (upload === null) {
    return INVALID;
  }
  const token = randomToken();
  const storageKey = await put(env, token, "full", upload.file, sniffed.mime);
  const still = sniffed.kind === "image" && sniffed.animated !== true;
  const [preview, blurhash] = still
    ? await Promise.all([previewOf(env, upload.file), blurhashOf(env, upload.file)])
    : [null, null];
  return {
    type: sniffed.kind,
    mime_type: sniffed.mime,
    storage_key: storageKey,
    preview_key: preview === null ? null : await put(env, token, "small", preview.file, "image/webp"),
    blurhash,
    meta: {
      ...(upload.size === undefined ? {} : { original: upload.size }),
      ...(preview?.size === undefined ? {} : { small: preview.size }),
    },
  };
}

export type StoredImage = { key: string; size: MediaSize | undefined };

// An image of one of the served types and up to 8 MiB, stored without its metadata: an avatar, a header or an emoji
// as `full`, the thumbnail of a video or an audio file as `small`. Each has a token of its own, so a replaced image
// gets a new URL.
export async function storeImage(env: Env, file: Blob, variant: MediaVariant): Promise<StoredImage | UploadRefusal> {
  const sniffed = await sniffFile(file);
  if (sniffed?.kind !== "image") {
    return INVALID;
  }
  if (file.size > PROFILE_IMAGE_BYTES) {
    return { error: `file size must be less than ${PROFILE_IMAGE_BYTES / MIB} MB` };
  }
  const upload = await strippedImage(file, sniffed);
  if (upload === null) {
    return INVALID;
  }
  return { key: await put(env, randomToken(), variant, upload.file, sniffed.mime), size: upload.size };
}

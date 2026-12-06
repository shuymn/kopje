import { HTTPException } from "hono/http-exception";

import type { UserCredential } from "../domain/auth";
import { type MediaChanges, type MonthlyTransforms, SWEEP_BATCH, type ThumbnailFor } from "../domain/media";
import { parseFocus } from "../domain/media-focus";
import type { OwnerMedia, UpdatedMedia } from "../domain/media-processing";
import type { MediaAttachment } from "../domain/status-presenter";
import { readBoundedBody } from "../platform/body";
import { accountMonthlyTransforms, readConfig } from "../platform/config";
import { DeadlinePassed } from "../platform/deadline";
import { errorFields } from "../platform/error-message";
import { sniffImageType } from "../platform/image-bytes";
import {
  type CallGuard,
  IMAGE_MATRIX_LIMIT,
  IMAGE_SIZE_LIMIT,
  type ImageRole,
  processImage,
  type ProcessedImage,
  SIGNATURE_BYTES,
} from "../platform/images";
import { deleteKeys, fileKey, mediaKeys, originalKey, sweptKeys } from "../platform/media-files";
import { callStore, type StoreResolver } from "../platform/store-client";
import { StoreUnavailableError } from "../platform/store-errors";
import { MAX_MEDIA_DESCRIPTION_LENGTH, yieldsMoreThan } from "../platform/stored-bounds";
import {
  afterResponse,
  type AfterResponse,
  type ApiContext,
  type ApiDeps,
  type ApiHandler,
  authorized,
  credential as authCredential,
  withParams,
  storeCall,
  userCredential,
} from "./context";
import { mastodonError, recordNotFound } from "./errors";
import {
  API_BODY_LIMIT,
  FILE_PART_SLACK,
  type FileRule,
  mediaTypeOf,
  type ParamEntry,
  type Params,
  parseBody,
  readQuery,
  refusedStatus,
} from "./params";

// /api/v1/media and /api/v2/media: upload, read and describe own unattached images (MEDIA-3, MEDIA-4, RES-1, RES-6;
// docs/mastodon-deviations.md, "Media"). Video and audio go to media-av.ts: the Images binding transforms images only.
// Processing is synchronous, so v2 answers 200 like v1, as Mastodon does when processing finished in the request.

// Room for a description of MAX_MEDIA_DESCRIPTION_LENGTH four-byte code points and its part headers.
export const MEDIA_BODY_LIMIT = IMAGE_SIZE_LIMIT + 64 * 1024;

export const THUMBNAIL_MUST_BE_BLANK = "Validation failed: Thumbnail must be blank";
// Not an image by its signature, or text.
export const THUMBNAIL_INVALID_TYPE = "Validation failed: Thumbnail content type is invalid";
// Paperclip's less_than message (IMAGE_SIZE_LIMIT itself is taken).
export const THUMBNAIL_TOO_LARGE = "Validation failed: Thumbnail file size must be less than 16 MB";
export const RECEIVE_TOO_LONG = "Media processing took too long to receive. Try again.";
export const UNAVAILABLE = "Media processing is unavailable. Try again later.";

// Mastodon v4.7.5 app/models/media_attachment.rb:195: an image refuses any thumbnail, a video or audio file takes one.
// A data URI goes through Paperclip's DataUriAdapter; other text answers 500 there, 422 here.
export function thumbnailSent(value: string | File | undefined): value is string | File {
  return value !== undefined && value !== "";
}

export function mediaProblem(params: Params, description: string | undefined, playable = false): string | undefined {
  const thumbnail = params.file("thumbnail") ?? params.get("thumbnail");
  const problem = !thumbnailSent(thumbnail)
    ? undefined
    : !playable
      ? THUMBNAIL_MUST_BE_BLANK
      : typeof thumbnail === "string"
        ? THUMBNAIL_INVALID_TYPE
        : undefined;
  return descriptionProblem(description) ?? problem;
}

// Refused before anything is reserved or charged (MEDIA-4).
export function thumbnailFileProblem(size: number, head: Uint8Array): string | undefined {
  if (size > IMAGE_SIZE_LIMIT) {
    return THUMBNAIL_TOO_LARGE;
  }
  return sniffImageType(head.subarray(0, SIGNATURE_BYTES)) === null ? THUMBNAIL_INVALID_TYPE : undefined;
}

// RES-1: the allowance past main's bound holds the thumbnail alone.
const THUMBNAIL_FILE: FileRule = {
  names: ["thumbnail"],
  maxBytes: IMAGE_SIZE_LIMIT,
  outside: API_BODY_LIMIT + FILE_PART_SLACK,
};

export const TOO_LARGE = "Validation failed: File file size must be less than 16 MB";
export const INVALID_TYPE = "Validation failed: File content type is invalid";
export const FILE_BLANK = "Validation failed: File can't be blank";
export const PIXELS_PROBLEM = `dimensions exceed ${IMAGE_MATRIX_LIMIT} pixels`;

function mediaId(c: ApiContext): string {
  return c.req.param("id") ?? "";
}

function exceedsCharacters(text: string, max: number): boolean {
  if (text.length <= max) {
    return false;
  }
  return text.length > 2 * max || yieldsMoreThan(text, max);
}

// MediaAttachment::MAX_DESCRIPTION_LENGTH, so storedMediaDescription never shortens one this accepts.
export function descriptionProblem(description: string | undefined): string | undefined {
  return description !== undefined && exceedsCharacters(description, MAX_MEDIA_DESCRIPTION_LENGTH)
    ? `Validation failed: Description is too long (maximum is ${MAX_MEDIA_DESCRIPTION_LENGTH} characters)`
    : undefined;
}

// RES-1: each text field and their number are bounded, so a small image cannot carry megabytes of text.
export const MAX_FIELD_LENGTH = 2 * MAX_MEDIA_DESCRIPTION_LENGTH;
const MAX_FIELDS = 16;

type MediaForm = { file: Uint8Array; params: Params } | { error: string; status?: 400 | 413 };

const UPLOAD_FILES = ["file", "thumbnail"];

// RES-1: read within the reservation's deadline, so a slow body cannot keep it open past it.
async function readWithin(request: Request, ms: number): Promise<Uint8Array | "too-large" | "expired"> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const expired = new Promise<"expired">((resolve) => {
    timer = setTimeout(() => resolve("expired"), Math.max(0, ms));
  });
  try {
    return await Promise.race([readBoundedBody(request, MEDIA_BODY_LIMIT), expired]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

export function refusedForm(status: 400 | 413): { error: string; status: 400 | 413 } {
  return { status, error: status === 413 ? "Request body is too large" : "Malformed request body" };
}

async function readMediaForm(request: Request, ms: number): Promise<MediaForm> {
  const body = await readWithin(request, ms);
  if (body === "expired") {
    return { error: EXPIRED_MESSAGE };
  }
  if (body === "too-large") {
    return { error: TOO_LARGE };
  }
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
    return { error: FILE_BLANK };
  }
  let form: Params;
  try {
    // Rails' last-part rule (params.ts).
    form = await parseBody(contentType, body, { names: UPLOAD_FILES, maxBytes: IMAGE_SIZE_LIMIT });
  } catch (error) {
    const status = refusedStatus(error);
    return status === undefined ? { error: FILE_BLANK } : refusedForm(status);
  }
  // Rack reads the query first.
  const query = readQuery(request);
  if (!query.ok) {
    return refusedForm(query.status);
  }
  const file = form.file("file");
  if (file === undefined || file.size > IMAGE_SIZE_LIMIT) {
    return { error: file === undefined ? FILE_BLANK : TOO_LARGE };
  }
  const params = uploadParams(query.params, form);
  return "error" in params ? params : { file: new Uint8Array(await file.arrayBuffer()), params };
}

export function uploadParams(query: Params, form: Params): Params | { error: string } {
  const params = form.withQuery(query, UPLOAD_FILES);
  const long = ([key, value]: ParamEntry) =>
    key !== "thumbnail" && key !== "description" && value.length > MAX_FIELD_LENGTH;
  if (params.sent.length > MAX_FIELDS || params.sent.some(long)) {
    return { error: "Validation failed: A form field is too long" };
  }
  return params;
}

export type Failure = { status: number; error: string; problem?: "content_type" | "pixels" | "expired" };

export type UploadContext = { env: Env };

const PROCESSING_FAILURES: Record<"unsupported" | "too_large" | "quota" | "failed", Failure> = {
  unsupported: { status: 422, error: INVALID_TYPE, problem: "content_type" },
  too_large: { status: 422, error: `Validation failed: File ${PIXELS_PROBLEM}`, problem: "pixels" },
  quota: { status: 503, error: "Media processing is unavailable. Try again later." },
  failed: { status: 500, error: "Error processing uploaded media" },
};

export function budgetRefusal(scope: "account" | "instance"): Failure {
  return scope === "account"
    ? { status: 429, error: "Your media processing budget for the month is used up" }
    : { status: 429, error: "This server's media processing budget for the month is used up" };
}

export type UploadOutcome = { ok: true; media: MediaAttachment } | ({ ok: false } & Failure);

export type Upload = {
  id: string;
  token: string;
  deadline: number;
  monthlyTransforms: MonthlyTransforms;
  credential: () => UserCredential;
  imagesRefusal?: "account" | "instance" | null;
};

export async function reserve(
  c: UploadContext,
  deps: ApiDeps,
  credential: () => UserCredential,
  { avCandidate, thumbnailFor }: { avCandidate?: { build: string }; thumbnailFor?: ThumbnailFor } = {},
): Promise<{ ok: true; upload: Upload } | ({ ok: false } & Failure)> {
  const token = deps.randomToken();
  const config = readConfig(c.env);
  const monthlyTransforms = config.ok
    ? { instance: config.config.IMAGES_MONTHLY_TRANSFORMS, account: accountMonthlyTransforms(config.config) }
    : { instance: 0, account: 0 };
  const reserved = authorized(
    await storeCall(c, deps, (s, b) =>
      s.reserveMedia(b, {
        credential: credential(),
        token,
        monthlyTransforms,
        ...(avCandidate === undefined ? {} : { avCandidate }),
        ...(thumbnailFor === undefined ? {} : { thumbnailFor }),
        now: deps.now(),
      }),
    ),
  );
  if (reserved.status === "staging_gone") {
    return { ok: false, status: 503, error: RECEIVE_TOO_LONG };
  }
  if (reserved.status === "retry") {
    return { ok: false, status: 503, error: "The upload could not be reserved; try again" };
  }
  if (reserved.status !== "ok") {
    return {
      ok: false,
      ...(reserved.status === "rate_limited"
        ? { status: 429, error: "Too many requests" }
        : budgetRefusal(reserved.scope)),
    };
  }
  const upload: Upload = { id: reserved.id, token, deadline: reserved.deadline, monthlyTransforms, credential };
  return {
    ok: true,
    upload: "imagesRefusal" in reserved ? { ...upload, imagesRefusal: reserved.imagesRefusal } : upload,
  };
}

export async function receiveImageUpload(
  c: UploadContext,
  deps: ApiDeps,
  upload: Upload,
  request: Request,
): Promise<UploadOutcome> {
  let outcome: Failure | MediaAttachment;
  try {
    outcome = await processUpload(c, deps, upload, request);
  } catch (error) {
    await discard(c, deps, upload, "keep");
    throw error;
  }
  if ("error" in outcome) {
    await discard(c, deps, upload, "keep");
    return { ok: false, ...outcome };
  }
  return { ok: true, media: outcome };
}

// Kept after the RGBA output for the deadline check, three R2 puts and two completeMedia calls.
export const UPLOAD_SAVE_RESERVE_MS = 60_000;

export const EXPIRED_MESSAGE = "Validation failed: The upload expired";
const EXPIRED: Failure = { status: 422, error: EXPIRED_MESSAGE, problem: "expired" };

async function processUpload(
  c: UploadContext,
  deps: ApiDeps,
  upload: Upload,
  request: Request,
): Promise<Failure | MediaAttachment> {
  const form = await readMediaForm(request, upload.deadline - deps.now());
  if ("error" in form) {
    return { status: form.status ?? 422, error: form.error };
  }
  const problem = mediaProblem(form.params, form.params.get("description"));
  if (problem !== undefined) {
    return { status: 422, error: problem };
  }
  return transformReserved(c, deps, upload, form.file, {
    description: form.params.get("description") ?? "",
    focus: parseFocus(form.params.get("focus")),
  });
}

function deadlineGuard(deps: Pick<ApiDeps, "now" | "wait">, end: number): CallGuard {
  return async (work) => {
    if (deps.now() >= end) {
      throw new DeadlinePassed();
    }
    const running = work();
    running.catch(() => {});
    const stop = new AbortController();
    const wait =
      deps.wait ??
      ((ms: number, signal?: AbortSignal) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          signal?.addEventListener("abort", () => clearTimeout(timer));
        }));
    try {
      const result = await Promise.race([
        running,
        wait(end - deps.now(), stop.signal).then((): never => {
          throw new DeadlinePassed();
        }),
      ]);
      if (deps.now() >= end) {
        throw new DeadlinePassed();
      }
      return result;
    } finally {
      stop.abort();
    }
  };
}

async function transformReserved(
  c: UploadContext,
  deps: ApiDeps,
  upload: Upload,
  bytes: Uint8Array,
  fields: { description: string; focus: { x: number; y: number } | undefined },
  { end = Infinity, role }: { end?: number; role?: ImageRole } = {},
): Promise<Failure | MediaAttachment> {
  const { id, token, credential } = upload;
  const begin = <T>(step: () => Promise<T>): Promise<T> =>
    deps.now() >= end ? Promise.reject(new DeadlinePassed()) : step();
  const started = authorized(
    await begin(() =>
      storeCall(c, deps, (s, b) =>
        s.startTransforms(b, {
          credential: credential(),
          id,
          monthlyTransforms: upload.monthlyTransforms,
          now: deps.now(),
        }),
      ),
    ),
  );
  if (started.status === "expired") {
    return EXPIRED;
  }
  if (started.status === "budget_exhausted") {
    return budgetRefusal(started.scope);
  }
  const guard = deadlineGuard(deps, end);
  const processed = await begin(() =>
    processImage(deps.images(c.env), bytes, {
      blurhash: {
        end: Math.min(end, upload.deadline - UPLOAD_SAVE_RESERVE_MS),
        now: deps.now,
        ...(end === Infinity ? {} : { guard: (until: number) => deadlineGuard(deps, until) }),
      },
      ...(end === Infinity ? {} : { guard }),
      ...(role === undefined ? {} : { role }),
    }),
  );
  if (!processed.ok) {
    if (processed.reason === "quota") {
      console.warn({ event: "kopje.media.images_quota" });
    } else if (processed.reason === "failed") {
      console.error({ event: "kopje.media.transform_failed", detail: processed.detail ?? null });
    }
    return PROCESSING_FAILURES[processed.reason];
  }
  if (processed.image.blurhash === null) {
    console.warn({ event: "kopje.media.no_blurhash" });
  }
  // The writer deadline fences the sweep: no write starts after it (domain/media.ts).
  if (deps.now() >= upload.deadline) {
    return EXPIRED;
  }
  await begin(() => writeFiles(c.env.MEDIA, id, token, bytes, processed.image));
  const { full, small, blurhash } = processed.image;
  const complete = async () =>
    authorized(
      await begin(() =>
        storeCall(c, deps, (s, b) =>
          s.completeMedia(b, {
            credential: credential(),
            id,
            contentType: full.contentType,
            original: { width: full.width, height: full.height },
            small: { width: small.width, height: small.height },
            animated: full.animated,
            blurhash,
            description: fields.description,
            focus: fields.focus,
          }),
        ),
      ),
    );
  let media: MediaAttachment | null;
  try {
    media = await complete();
  } catch (error) {
    // The completion may have committed with its answer lost: completing again is idempotent.
    if (error instanceof HTTPException) {
      throw error;
    }
    media = await complete();
  }
  return media ?? EXPIRED;
}

// Owns the reservation until it answers ok and discards it on any failure; after ok the caller discards it if the
// Store's apply does not commit.
export async function storeProfileImage(
  c: UploadContext,
  deps: ApiDeps,
  credential: () => UserCredential,
  bytes: Uint8Array,
  kind: ImageRole,
): Promise<{ ok: true; upload: ProfileUpload } | ({ ok: false } & Failure)> {
  const reserved = await reserve(c, deps, credential);
  if (!reserved.ok) {
    return reserved;
  }
  const { upload } = reserved;
  let outcome: Failure | MediaAttachment;
  try {
    outcome = await transformReserved(c, deps, upload, bytes, { description: "", focus: undefined }, { role: kind });
  } catch (error) {
    await discard(c, deps, upload);
    throw error;
  }
  if ("error" in outcome) {
    await discard(c, deps, upload);
    return { ok: false, ...outcome };
  }
  return { ok: true, upload };
}

export type ProfileUpload = Pick<Upload, "id" | "token" | "credential">;

// Owns the reservation until it answers ok, discarding it on any failure once its own writes settle; after ok the
// caller dooms it if no link commits.
export async function storeThumbnail(
  c: UploadContext & AfterResponse,
  deps: ApiDeps,
  credential: () => UserCredential,
  bytes: Uint8Array,
  { end = Infinity, parent }: { end?: number; parent?: ThumbnailFor } = {},
): Promise<{ ok: true; upload: ProfileUpload } | ({ ok: false } & Failure)> {
  if (deps.now() >= end) {
    throw new DeadlinePassed();
  }
  const reserved = await reserve(c, deps, credential, parent === undefined ? {} : { thumbnailFor: parent });
  if (!reserved.ok) {
    return reserved;
  }
  const { upload } = reserved;
  let outcome: Failure | MediaAttachment;
  try {
    outcome = await transformReserved(c, deps, upload, bytes, { description: "", focus: undefined }, { end });
  } catch (error) {
    await discard(c, deps, upload);
    sweepSoon(c, deps);
    throw error;
  }
  if ("error" in outcome) {
    await discard(c, deps, upload);
    return { ok: false, ...thumbnailFailure(outcome) };
  }
  return { ok: true, upload };
}

function thumbnailFailure(failure: Failure): Failure {
  switch (failure.problem) {
    case "content_type":
      return { ...failure, error: THUMBNAIL_INVALID_TYPE };
    case "pixels":
      return { ...failure, error: `Validation failed: Thumbnail ${PIXELS_PROBLEM}` };
    default:
      return failure;
  }
}

// Every write settles before this returns, so cleanup after a failure never races a write in flight.
export async function writeFiles(
  bucket: R2Bucket,
  id: string,
  token: string,
  original: Uint8Array,
  image: ProcessedImage,
): Promise<void> {
  const results = await Promise.allSettled([
    bucket.put(originalKey(id), original, { httpMetadata: { contentType: image.original.type } }),
    bucket.put(fileKey(token, "full"), image.full.bytes, { httpMetadata: { contentType: image.full.contentType } }),
    bucket.put(fileKey(token, "small"), image.small.bytes, { httpMetadata: { contentType: image.small.contentType } }),
  ]);
  const failed = results.find((result) => result.status === "rejected");
  if (failed !== undefined) {
    throw failed.reason;
  }
}

// The Store decides first: it dooms a reservation that never completed, or keeps one whose completion committed with
// its answer lost. Only doomed or vanished objects are deleted here; the sweep takes the rest.
export async function discard(
  c: UploadContext,
  deps: ApiDeps,
  upload: ProfileUpload,
  completed: "keep" | "doom" = "doom",
): Promise<void> {
  const { id, token } = upload;
  try {
    const outcome = authorized(
      await storeCall(c, deps, (s, b) => s.abandonMedia(b, { credential: upload.credential(), id })),
    );
    if (outcome !== "kept") {
      await c.env.MEDIA.delete(mediaKeys(id, token));
      return;
    }
    if (completed === "keep") {
      return;
    }
    authorized(await storeCall(c, deps, (s, b) => s.deleteMedia(b, { credential: upload.credential(), id })));
  } catch (error) {
    console.error({ event: "kopje.media.abandon_failed", ...errorFields(error) });
  }
}

export async function discardProfileUploads(
  c: UploadContext & AfterResponse,
  deps: ApiDeps,
  owned: readonly ProfileUpload[],
): Promise<void> {
  for (const upload of owned) {
    await discard(c, deps, upload);
  }
  sweepSoon(c, deps);
}

// MediaController#check_processing.
const PROCESSING_ERROR = "Error processing thumbnail for uploaded media";

// 206 while processing: Mastodon's status_code_for_media_attachment.
function ownerAnswer(c: ApiContext, outcome: OwnerMedia): Response {
  switch (outcome.status) {
    case "ok":
      return c.json(outcome.media);
    case "processing":
      return c.json(outcome.media, 206);
    case "failed":
      return mastodonError(422, PROCESSING_ERROR);
    case "not_found":
      return recordNotFound();
  }
}

export const getMedia: ApiHandler = async (c, deps) => {
  const credential = userCredential(c, deps);
  return ownerAnswer(c, authorized(await storeCall(c, deps, (s, b) => s.getMedia(b, { credential, id: mediaId(c) }))));
};

// The token is checked before the body is read (a thumbnail may make it IMAGE_SIZE_LIMIT), as credentialsUpdate does,
// and again for an unreadable body.
export const updateMedia: ApiHandler = async (c, deps) => {
  if (mediaTypeOf(c.req.header("content-type")) === "multipart/form-data") {
    const value = authCredential(c, deps);
    authorized(await storeCall(c, deps, (s, b) => s.checkCredential(b, value)));
  }
  return updateWithParams(c, deps);
};

const updateWithParams = withParams(
  async (c, deps, p) => {
    const thumbnail = p.file("thumbnail") ?? p.get("thumbnail");
    if (thumbnailSent(thumbnail)) {
      return updateThumbnail(c, deps, p, thumbnail);
    }
    if (p.sentNull("thumbnail")) {
      return updateThumbnail(c, deps, p, null);
    }
    const description = p.get("description");
    const credential = userCredential(c, deps);
    const problem = descriptionProblem(description);
    if (problem !== undefined) {
      // MediaController#set_media_attachment finds the media (404) before update! validates it (422): a read, answered
      // in readonly maintenance too.
      const found = authorized(await storeCall(c, deps, (s, b) => s.getMedia(b, { credential, id: mediaId(c) })));
      return found.status === "not_found" ? recordNotFound() : mastodonError(422, problem);
    }
    const changes: MediaChanges = { description, focus: parseFocus(p.get("focus")) };
    const outcome = authorized(
      await storeCall(c, deps, (s, b) => s.updateMedia(b, { credential, id: mediaId(c), changes })),
    );
    if (outcome.status === "blank" || outcome.status === "gone") {
      throw new Error("updateMedia answered a thumbnail that was not sent");
    }
    return ownerAnswer(c, outcome);
  },
  { files: THUMBNAIL_FILE },
);

// A Store reply not received: a retryable transport error is one too, since the call may have committed.
const LOST: unique symbol = Symbol("lost");

function transportLost(error: StoreUnavailableError): boolean {
  const cause = error.cause as { retryable?: unknown; overloaded?: unknown } | undefined;
  return error.reason === "transient" && cause?.retryable === true && cause.overloaded !== true;
}

async function replyOf<T>(call: () => Promise<T>): Promise<T | typeof LOST> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof HTTPException || (error instanceof StoreUnavailableError && !transportLost(error))) {
      throw error;
    }
    console.warn({ event: "kopje.media.thumbnail.reply_lost", ...errorFields(error) });
    return LOST;
  }
}

// Kopje's order (docs/mastodon-deviations.md); Mastodon v4.7.5 answers a failed upload's 422 before it validates the
// thumbnail. A lost link reply is repeated once (keyed on the thumbnail); a removal is sent once and a lost reply
// answers 503, so it never retires a thumbnail linked after it.
async function updateThumbnail(
  c: ApiContext,
  deps: ApiDeps,
  p: Params,
  thumbnail: string | File | null,
): Promise<Response> {
  const id = mediaId(c);
  const credential = () => userCredential(c, deps);
  const target = authorized(
    await storeCall(c, deps, (s, b) => s.mediaUpdateTarget(b, { credential: credential(), id })),
  );
  if (target.status === "not_found") {
    return recordNotFound();
  }
  const description = p.get("description");
  const playable = target.type === "video" || target.type === "audio";
  const problem =
    descriptionProblem(description) ??
    (thumbnail === null
      ? undefined
      : !playable
        ? THUMBNAIL_MUST_BE_BLANK
        : typeof thumbnail === "string"
          ? THUMBNAIL_INVALID_TYPE
          : thumbnailFileProblem(
              thumbnail.size,
              new Uint8Array(await thumbnail.slice(0, SIGNATURE_BYTES).arrayBuffer()),
            ));
  if (problem !== undefined) {
    return mastodonError(422, problem);
  }
  if (target.failed) {
    return mastodonError(422, PROCESSING_ERROR);
  }
  const changes: MediaChanges = { description, focus: parseFocus(p.get("focus")) };
  const update = (link: { id: string; token: string } | null) => () =>
    storeCall(c, deps, (s, b) => s.updateMedia(b, { credential: credential(), id, changes, thumbnail: link }));
  if (typeof thumbnail === "string") {
    throw new Error("a text thumbnail is refused above");
  }
  if (thumbnail === null) {
    // A failed removal may have committed: the sweep runs whatever the outcome.
    try {
      const removed = await replyOf(update(null));
      return removed === LOST ? mastodonError(503, UNAVAILABLE) : updatedAnswer(c, authorized(removed));
    } finally {
      sweepSoon(c, deps);
    }
  }
  const made = await storeThumbnail(c, deps, credential, new Uint8Array(await thumbnail.arrayBuffer()));
  if (!made.ok) {
    return mastodonError(made.status, made.error);
  }
  const link = { id: made.upload.id, token: made.upload.token };
  let outcome: UpdatedMedia | typeof LOST;
  try {
    let linked = await replyOf(update(link));
    if (linked === LOST) {
      linked = await replyOf(update(link));
    }
    outcome = linked === LOST ? LOST : authorized(linked);
  } catch (error) {
    await discard(c, deps, made.upload);
    sweepSoon(c, deps);
    throw error;
  }
  if (outcome === LOST || (outcome.status !== "ok" && outcome.status !== "processing")) {
    await discard(c, deps, made.upload);
  }
  sweepSoon(c, deps);
  return outcome === LOST ? mastodonError(503, UNAVAILABLE) : updatedAnswer(c, outcome);
}

function updatedAnswer(c: ApiContext, outcome: UpdatedMedia): Response {
  switch (outcome.status) {
    case "blank":
      return mastodonError(422, THUMBNAIL_MUST_BE_BLANK);
    case "gone":
      return mastodonError(503, UNAVAILABLE);
    default:
      return ownerAnswer(c, outcome);
  }
}

// S11: an upload still processing or failed included.
export const deleteMedia: ApiHandler = async (c, deps) => {
  const credential = userCredential(c, deps);
  const outcome = authorized(await storeCall(c, deps, (s, b) => s.deleteMedia(b, { credential, id: mediaId(c) })));
  if (outcome === "not_found") {
    return recordNotFound();
  }
  if (outcome === "in_use") {
    return mastodonError(422, "Media attachment is currently used by a status");
  }
  sweepSoon(c, deps);
  return c.json({});
};

export type SweepDeps = { build: (env: Env) => string; store: StoreResolver };

// Each pass runs whether the other failed; a lost release mark is redone by the next run, which deletes absent keys.
export async function sweepMedia(env: Env, deps: SweepDeps): Promise<number> {
  const store = deps.store(env);
  const build = deps.build(env);
  try {
    const expired = await callStore(() => store.expiredMedia(build, { limit: SWEEP_BATCH }));
    if (expired.length === 0) {
      return 0;
    }
    const keys = expired.flatMap((m) => (m.token === null ? [originalKey(m.id)] : sweptKeys(m.id, m.token)));
    await deleteKeys(env.MEDIA, keys);
    return await callStore(() => store.purgeMedia(build, { ids: expired.map((m) => m.id) }));
  } catch (error) {
    if (error instanceof StoreUnavailableError) {
      return 0;
    }
    throw error;
  } finally {
    try {
      const released = await callStore(() => store.releasedThumbnails(build, {}));
      if (released.length > 0) {
        await deleteKeys(
          env.MEDIA,
          released.flatMap((m) => [fileKey(m.token, "full"), fileKey(m.token, "small")]),
        );
        await callStore(() => store.forgetThumbnailFiles(build, { ids: released.map((m) => m.id) }));
      }
    } catch (error) {
      if (!(error instanceof StoreUnavailableError)) {
        console.error({ event: "kopje.media.thumbnail_release_failed", ...errorFields(error) });
      }
    }
  }
}

export function sweepSoon(c: AfterResponse, deps: SweepDeps): void {
  afterResponse(
    c,
    sweepMedia(c.env, deps).catch((error: unknown) => {
      console.error({ event: "kopje.media.sweep_failed", ...errorFields(error) });
    }),
  );
}

// An object is never deleted because no row names it.
export async function reconcileMedia(env: Env, deps: SweepDeps): Promise<number> {
  const store = deps.store(env);
  const build = deps.build(env);
  try {
    const due = await callStore(() => store.dueOrphans(build));
    if (due.length === 0) {
      return 0;
    }
    await deleteKeys(
      env.MEDIA,
      due.flatMap((orphan) => sweptKeys(orphan.id, orphan.token)),
    );
    return await callStore(() => store.forgetOrphans(build, { tokens: due.map((orphan) => orphan.token) }));
  } catch (error) {
    if (error instanceof StoreUnavailableError) {
      return 0;
    }
    throw error;
  }
}

import { HTTPException } from "hono/http-exception";

import { parseFocus } from "../domain/media-focus";
import {
  type ActivationInput,
  AV_UPLOAD_LIMIT,
  type AvKind,
  type Endpoint,
  PART_BYTES,
  type QueueRefusal,
  R2_CALL_MS,
  SNIFF_BYTES,
  STORE_CALL_MS,
  T_REPLY,
  type UploadText,
  V1_POLL_MS,
  V1_TIME_MS,
} from "../domain/media-processing";
import { presentMedia, processingMedia, type ThumbnailFacts, withThumbnail } from "../domain/status-presenter";
import { sniffAvUpload } from "../platform/av-bytes";
import { readConfig } from "../platform/config";
import { DeadlinePassed } from "../platform/deadline";
import { errorFields } from "../platform/error-message";
import { sniffImageType } from "../platform/image-bytes";
import { IMAGE_SIZE_LIMIT } from "../platform/images";
import { incomingKey } from "../platform/media-files";
import { MultipartRefused, MultipartStream, multipartBoundary, type PartHead } from "../platform/multipart-stream";
import { storedMediaDescription } from "../platform/stored-bounds";
import { afterResponse, type ApiContext, type ApiDeps, type ApiHandler, storeCall, userCredential } from "./context";
import { maintenanceError, mastodonError } from "./errors";
import {
  budgetRefusal,
  discard,
  discardProfileUploads,
  EXPIRED_MESSAGE,
  FILE_BLANK,
  INVALID_TYPE,
  MEDIA_BODY_LIMIT,
  mediaProblem,
  type ProfileUpload,
  receiveImageUpload,
  RECEIVE_TOO_LONG,
  refusedForm,
  reserve,
  storeThumbnail,
  THUMBNAIL_INVALID_TYPE,
  THUMBNAIL_TOO_LARGE,
  thumbnailFileProblem,
  TOO_LARGE,
  UNAVAILABLE,
  type Upload,
  type UploadOutcome,
  uploadParams,
} from "./media";
import { API_BODY_LIMIT, MULTIPART_PARTS, type Params, parseBody, readQuery, refusedStatus } from "./params";

// POST /api/v1/media and /api/v2/media with video and audio, active when the processor is bound,
// MEDIA_UPLOAD_MONTHLY_JOBS is positive and the Store finds a passed probe for this build (docs/media-processor.md,
// "Uploads"; spec/media-upload). The first `file` part chooses the path: image signatures first, so AVIF stays an
// image. An image, an unknown type, or video or audio when S1 answers `inactive` is replayed whole to the image
// pipeline. Video and audio take S1-S10 (domain/media-processing.ts), v1 bounded by the route's cut (W5); only
// durations cross a clock boundary.

export function avUploadActivation(
  env: Env,
  deps: Pick<ApiDeps, "build" | "mediaProcessor">,
): ActivationInput | undefined {
  const config = readConfig(env);
  const budget = config.ok ? config.config.MEDIA_UPLOAD_MONTHLY_JOBS : 0;
  if (budget <= 0 || (deps.mediaProcessor?.(env) ?? null) === null) {
    return undefined;
  }
  return { binding: true, budget, build: deps.build(env) };
}

function answerOf(c: ApiContext, outcome: UploadOutcome): Response {
  return outcome.ok ? c.json(outcome.media) : mastodonError(outcome.status, outcome.error);
}

export const uploadMedia: ApiHandler = async (c, deps) => {
  const arrival = deps.now();
  const activation = avUploadActivation(c.env, deps);
  if (activation === undefined) {
    return receiveInactive(c, deps);
  }
  const endpoint: Endpoint = new URL(c.req.url).pathname.startsWith("/api/v1/") ? "v1" : "v2";
  const cleanup = new Cleanup(c, deps);
  try {
    return await receiveCandidate(c, deps, { activation, endpoint, arrival, cleanup });
  } finally {
    cleanup.close();
  }
};

async function receiveInactive(c: ApiContext, deps: ApiDeps): Promise<Response> {
  const reserved = await reserve(c, deps, () => userCredential(c, deps));
  if (!reserved.ok) {
    cancelBody(c.req.raw);
    return mastodonError(reserved.status, reserved.error);
  }
  return answerOf(c, await receiveImageUpload(c, deps, reserved.upload, c.req.raw));
}

// v1's reservation is cut at the route's cut, one clock per request.
async function receiveCandidate(
  c: ApiContext,
  deps: ApiDeps,
  r: { activation: ActivationInput; endpoint: Endpoint; arrival: number; cleanup: Cleanup },
): Promise<Response> {
  const cut = r.endpoint === "v1" ? r.arrival + V1_TIME_MS - T_REPLY : Infinity;
  const giveUp = r.endpoint === "v1" ? r.arrival + V1_TIME_MS : Infinity;
  const reserving = reserve(c, deps, () => userCredential(c, deps), { avCandidate: { build: r.activation.build } });
  const reserved = await by(deps, () => reserving, cut);
  if (reserved === CUT) {
    r.cleanup.late(reserving, STORE_CALL_MS, (late) => {
      if (late.ok) {
        r.cleanup.discard(late.upload);
      }
    });
    cancelBody(c.req.raw);
    return mastodonError(503, RECEIVE_TOO_LONG);
  }
  if (!reserved.ok) {
    cancelBody(c.req.raw);
    return mastodonError(reserved.status, reserved.error);
  }
  const { upload } = reserved;
  if (upload.imagesRefusal === undefined) {
    return answerOf(c, await receiveImageUpload(c, deps, upload, c.req.raw));
  }
  return receiveActive(c, deps, { ...r, upload, cut, giveUp });
}

// Not awaited: a cancel that never settles must hold nothing up.
function cancelBody(request: Request): void {
  request.body?.cancel().catch(() => {});
}

const BUSY = "Media processing is busy. Try again in a moment.";
const PROCESS_TOO_LONG = "Media processing took too long. Try a shorter file.";
const AV_TOO_LARGE = "Validation failed: File file size must be less than 90 MB";
const OUTSIDE_ENVELOPE = "Validation failed: File is too long or too large to process";
const PROCESSING_ERROR = "Error processing thumbnail for uploaded media";
// Mastodon reads the last `file` part: docs/mastodon-deviations.md.
const REPEATED_FILE = "Validation failed: File was sent more than once";
// Mastodon reads the last.
const REPEATED_THUMBNAIL = "Validation failed: Thumbnail was sent more than once";

// Room for a leading thumbnail past IMAGE_SIZE_LIMIT, the text parts' API_BODY_LIMIT and the sniff.
export const PREFIX_THUMBNAIL_LIMIT = MEDIA_BODY_LIMIT + API_BODY_LIMIT + SNIFF_BYTES;

type Active = {
  upload: Upload;
  activation: ActivationInput;
  endpoint: Endpoint;
  arrival: number;
  cut: number;
  giveUp: number;
  cleanup: Cleanup;
};

const CUT: unique symbol = Symbol("cut");
const UNKNOWN: unique symbol = Symbol("unknown");

function timer(deps: ApiDeps, ms: number, signal: AbortSignal): Promise<void> {
  if (deps.wait !== undefined) {
    return deps.wait(ms, signal);
  }
  return new Promise<void>((resolve) => {
    const id = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => clearTimeout(id));
  });
}

// No write starts after its cut (the spec's RouteWrite); a value received before the cut's timer fires is the answer
// (D45).
async function by<T>(deps: ApiDeps, start: () => Promise<T>, end: number): Promise<T | typeof CUT> {
  if (end !== Infinity && end - deps.now() <= 0) {
    return CUT;
  }
  const work = start();
  work.catch(() => {});
  if (end === Infinity) {
    return work;
  }
  const stop = new AbortController();
  try {
    return await Promise.race([work, timer(deps, end - deps.now(), stop.signal).then((): typeof CUT => CUT)]);
  } finally {
    stop.abort();
  }
}

type Failed = (fields: Record<string, unknown>) => void;

// With `strict`, a value received past the deadline before its timer fired is CUT too (S2's `released`).
async function bounded<T>(
  deps: ApiDeps,
  call: () => Promise<T>,
  ms: number,
  failed: Failed,
  strict = false,
): Promise<T | typeof CUT> {
  const end = deps.now() + ms;
  try {
    const value = await by(deps, call, end);
    if (value === CUT || (strict && deps.now() > end)) {
      failed({ timedOut: true });
      return CUT;
    }
    return value;
  } catch (error) {
    failed(errorFields(error));
    return CUT;
  }
}

// Registered with waitUntil before the reservation is asked for, so it runs whatever the client does.
class Cleanup {
  readonly #c: ApiContext;
  readonly #deps: ApiDeps;
  #chain: Promise<unknown> = Promise.resolve();
  readonly #holds = new Set<Promise<unknown>>();
  readonly #closed = Promise.withResolvers<void>();

  constructor(c: ApiContext, deps: ApiDeps) {
    this.#c = c;
    this.#deps = deps;
    afterResponse(c, this.#drain());
  }

  add(unit: () => Promise<unknown>): void {
    this.#chain = this.#chain.then(unit);
  }

  step(ms: number, call: () => Promise<unknown>, failed: Failed): void {
    this.add(() => bounded(this.#deps, call, ms, failed));
  }

  hold(work: Promise<unknown>): void {
    const held: Promise<unknown> = work.catch(() => {}).finally(() => this.#holds.delete(held));
    this.#holds.add(held);
  }

  late<T>(work: Promise<T>, ms: number, release: (value: T) => void): void {
    this.hold(
      by(this.#deps, () => work, this.#deps.now() + ms).then((value) => {
        if (value !== CUT) {
          release(value);
        }
      }),
    );
  }

  discard(upload: Upload): void {
    this.step(
      STORE_CALL_MS + R2_CALL_MS,
      () => discard(this.#c, this.#deps, upload, "keep"),
      (fields) => console.warn({ event: "kopje.media.upload.abandon_failed", ...fields }),
    );
  }

  // Added only once the making has settled, so it never races the making's own writes.
  discardThumbnail(child: ProfileUpload): void {
    this.step(
      2 * STORE_CALL_MS + R2_CALL_MS,
      () => discardProfileUploads(this.#c, this.#deps, [child]),
      (fields) => console.warn({ event: "kopje.media.upload.abandon_failed", ...fields }),
    );
  }

  close(): void {
    this.#closed.resolve();
  }

  async #drain(): Promise<void> {
    await this.#closed.promise;
    for (;;) {
      const chain = this.#chain;
      await Promise.all([chain, ...this.#holds]);
      if (chain === this.#chain && this.#holds.size === 0) {
        return;
      }
    }
  }
}

async function reply<T>(call: () => Promise<T>): Promise<T | typeof UNKNOWN> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof HTTPException) {
      throw error;
    }
    console.warn({ event: "kopje.media.upload.reply_lost", ...errorFields(error) });
    return UNKNOWN;
  }
}

// S1 and S3, each idempotent for the reservation.
async function repeatedOnce<T>(
  deps: ApiDeps,
  call: () => Promise<T>,
  endpoint: Endpoint,
  cut: number,
): Promise<T | typeof UNKNOWN | typeof CUT> {
  const attempt = () => by(deps, () => reply(call), endpoint === "v1" ? cut : deps.now() + STORE_CALL_MS);
  const first = await attempt();
  const answer = first === UNKNOWN ? await attempt() : first;
  return answer === CUT && endpoint === "v2" ? UNKNOWN : answer;
}

class Cut extends Error {}

async function before<T>(deps: ApiDeps, start: () => Promise<T>, end: number): Promise<T> {
  const settled = await by(deps, start, end);
  if (settled === CUT) {
    throw new Cut();
  }
  return settled;
}

function cutGuard(deps: ApiDeps, end: number) {
  return <T>(read: Promise<T>): Promise<T> => before(deps, () => read, end);
}

function sentThumbnail(text: Text): boolean {
  return text.head.name === "thumbnail" && (text.head.file || text.body.byteLength > 0);
}

type Text = { head: PartHead; body: Uint8Array };

async function firstFile(
  reader: MultipartStream,
): Promise<{ prefix: Uint8Array; texts: Text[]; file: PartHead } | null> {
  const texts: Text[] = [];
  for (;;) {
    const head = await reader.next();
    if (head === null || texts.length >= MULTIPART_PARTS) {
      return null;
    }
    if (head.name === "file" && head.file) {
      return { prefix: await reader.peek(SNIFF_BYTES), texts, file: head };
    }
    if (head.name === "thumbnail" && head.file) {
      reader.limit = Math.max(reader.limit, PREFIX_THUMBNAIL_LIMIT);
    }
    texts.push({ head, body: await collected(reader) });
  }
}

async function collected(
  reader: MultipartStream,
  limit = Infinity,
  refusal = () => new StagingRefusal(413, "Request body is too large"),
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  await reader.body((chunk) => {
    size += chunk.byteLength;
    if (size > limit) {
      throw refusal();
    }
    chunks.push(chunk.slice());
  });
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return body;
}

function weight(head: PartHead, body: number): number {
  return head.bytes.byteLength + body + 4 + 80;
}

function replayed(request: Request, reader: MultipartStream): Request {
  return new Request(request.url, { method: request.method, headers: request.headers, body: reader.replay() });
}

async function receiveActive(c: ApiContext, deps: ApiDeps, a: Active): Promise<Response> {
  const request = c.req.raw;
  const today = async (from: Request) => answerOf(c, await receiveImageUpload(c, deps, a.upload, from));
  const boundary = multipartBoundary(request.headers.get("content-type") ?? "");
  if (boundary === null || request.body === null) {
    return today(request);
  }
  const end = Math.min(a.upload.deadline, a.cut);
  const reader = new MultipartStream(
    request.body as ReadableStream<Uint8Array>,
    boundary.boundary,
    MEDIA_BODY_LIMIT,
    cutGuard(deps, end),
  );
  let found: Awaited<ReturnType<typeof firstFile>>;
  try {
    found = await firstFile(reader);
  } catch (error) {
    if (error instanceof Cut || (error instanceof MultipartRefused && error.reason === "limit")) {
      await reader.cancel();
      a.cleanup.discard(a.upload);
      if (error instanceof Cut && end === a.cut) {
        return mastodonError(503, RECEIVE_TOO_LONG);
      }
      return mastodonError(422, error instanceof Cut ? EXPIRED_MESSAGE : TOO_LARGE);
    }
    if (error instanceof MultipartRefused) {
      return today(replayed(request, reader));
    }
    await reader.cancel();
    a.cleanup.discard(a.upload);
    throw error;
  }
  if (found === null) {
    return today(replayed(request, reader));
  }
  if (sniffImageType(found.prefix) !== null) {
    if (a.upload.imagesRefusal === null || a.upload.imagesRefusal === undefined) {
      return today(replayed(request, reader));
    }
    // The attempt was counted; Images is not asked.
    await reader.cancel();
    a.cleanup.discard(a.upload);
    const refused = budgetRefusal(a.upload.imagesRefusal);
    return mastodonError(refused.status, refused.error);
  }
  const kind = sniffAvUpload(found.prefix);
  if (kind === null) {
    return today(replayed(request, reader));
  }
  const av = new AvUpload(c, deps, a, reader, kind, { ...found, boundary });
  if (a.endpoint === "v2") {
    return av.run(today);
  }
  return av.v1(today);
}

class StagingRefusal extends Error {
  constructor(
    readonly status: number,
    readonly answer: string,
  ) {
    super(answer);
  }
}

function queueRefusal(reason: QueueRefusal): Response {
  switch (reason) {
    case "spent":
      return mastodonError(429, budgetRefusal("instance").error);
    case "inactive":
      return mastodonError(422, INVALID_TYPE);
    case "time":
    case "staging_deadline":
      return mastodonError(503, RECEIVE_TOO_LONG);
    case "restored":
    case "thumbnail":
      return mastodonError(503, UNAVAILABLE);
  }
}

class AvUpload {
  readonly #c: ApiContext;
  readonly #deps: ApiDeps;
  readonly #a: Active;
  readonly #reader: MultipartStream;
  readonly #kind: AvKind;
  readonly #texts: Text[];
  #thumbnail: Uint8Array | null = null;
  readonly #file: { head: PartHead; at: number };
  readonly #boundary: { boundary: string; quoted: boolean };
  readonly #cut: number;
  readonly #giveUp: number;
  #answered = false;
  constructor(
    c: ApiContext,
    deps: ApiDeps,
    a: Active,
    reader: MultipartStream,
    kind: AvKind,
    found: { texts: Text[]; file: PartHead; boundary: { boundary: string; quoted: boolean } },
  ) {
    this.#c = c;
    this.#deps = deps;
    this.#a = a;
    this.#reader = reader;
    this.#kind = kind;
    this.#texts = found.texts;
    this.#file = { head: found.file, at: found.texts.length };
    this.#boundary = found.boundary;
    this.#cut = a.cut;
    this.#giveUp = a.giveUp;
  }

  get #id(): string {
    return this.#a.upload.id;
  }

  get #token(): string {
    return this.#a.upload.token;
  }

  // D45: nothing between S10's reply and the answer waits on I/O, so the answer settles before the give-up's timer
  // fires.
  async v1(today: (from: Request) => Promise<Response>): Promise<Response> {
    const flow = this.run(today);
    flow.catch(() => {});
    const first = await by(this.#deps, () => flow, this.#giveUp);
    if (first !== CUT) {
      return first;
    }
    this.#answered = true;
    this.#a.cleanup.hold(
      flow.catch((error: unknown) => {
        console.error({ event: "kopje.media.upload.failed", ...errorFields(error) });
      }),
    );
    return mastodonError(503, PROCESS_TOO_LONG);
  }

  async run(today: (from: Request) => Promise<Response>): Promise<Response> {
    // Rack reads the query before the body.
    const query = readQuery(this.#c.req.raw);
    if (!query.ok) {
      return this.#refuseBeforeSlot(new StagingRefusal(query.status, refusedForm(query.status).error));
    }
    const refused = this.#beforeSlot();
    if (refused !== null) {
      return this.#refuseBeforeSlot(refused);
    }
    const readBefore = this.#deps.now();
    const v1Left = this.#a.endpoint === "v1" ? V1_TIME_MS - (readBefore - this.#a.arrival) : null;
    const taken = await repeatedOnce(
      this.#deps,
      () =>
        storeCall(this.#c, this.#deps, (s, b) =>
          s.takeAvSlot(b, {
            id: this.#id,
            token: this.#token,
            kind: this.#kind,
            v1Left,
            activation: this.#a.activation,
          }),
        ),
      this.#a.endpoint,
      this.#cut,
    );
    if (taken === CUT) {
      await this.#reader.cancel();
      return this.#decide();
    }
    if (taken !== UNKNOWN && taken.status === "inactive") {
      return today(replayed(this.#c.req.raw, this.#reader));
    }
    if (taken === UNKNOWN || taken.status !== "taken") {
      await this.#reader.cancel();
      if (taken !== UNKNOWN && taken.status === "maintenance") {
        return maintenanceError();
      }
      this.#abandon();
      return this.#slotRefusal(taken === UNKNOWN ? "unknown" : taken.status);
    }
    this.#reader.forget();
    const end = Math.min(readBefore + taken.stagingMs, this.#cut);
    const staged = await this.#stage(end, query.params);
    if ("refusal" in staged) {
      return this.#exit(taken.stagedAt, staged.refusal);
    }
    const thumbnail = this.#thumbnail;
    this.#thumbnail = null;
    if (thumbnail === null) {
      return this.#queue(taken.stagedAt, staged, null);
    }
    const made = await this.#make(taken.stagedAt, thumbnail, end);
    if ("refusal" in made) {
      return this.#exit(taken.stagedAt, made.refusal);
    }
    return this.#queue(taken.stagedAt, staged, made.child);
  }

  // At `end`, or on failure, the staging exits at once; a thumbnail still being made is discarded once the making
  // settles.
  async #make(
    stagedAt: number,
    bytes: Uint8Array,
    end: number,
  ): Promise<{ child: ProfileUpload } | { refusal: StagingRefusal }> {
    const making = storeThumbnail(this.#c, this.#deps, () => this.#a.upload.credential(), bytes, {
      end,
      parent: { id: this.#id, token: this.#token, stagedAt },
    });
    making.catch(() => {});
    let made: Awaited<typeof making> | typeof CUT;
    try {
      made = await by(this.#deps, () => making, end);
    } catch (error) {
      if (error instanceof HTTPException) {
        this.#release(stagedAt);
        throw error;
      }
      if (!(error instanceof DeadlinePassed)) {
        console.error({ event: "kopje.media.upload.thumbnail_failed", ...errorFields(error) });
      }
      return {
        refusal: new StagingRefusal(503, error instanceof DeadlinePassed ? RECEIVE_TOO_LONG : UNAVAILABLE),
      };
    }
    if (made === CUT) {
      this.#a.cleanup.hold(
        making.then((late) => {
          if (late.ok) {
            this.#a.cleanup.discardThumbnail(late.upload);
          }
        }),
      );
      return { refusal: new StagingRefusal(503, RECEIVE_TOO_LONG) };
    }
    return made.ok ? { child: made.upload } : { refusal: new StagingRefusal(made.status, made.error) };
  }

  async #refuseBeforeSlot(refused: StagingRefusal): Promise<Response> {
    await this.#reader.cancel();
    this.#abandon();
    return mastodonError(refused.status, refused.answer);
  }

  // Before any slot is taken: one sent `thumbnail` part, not text, and an image file within IMAGE_SIZE_LIMIT.
  #beforeSlot(): StagingRefusal | null {
    if (this.#texts.some((t) => t.head.name === "file")) {
      return new StagingRefusal(422, REPEATED_FILE);
    }
    const thumbnails = this.#texts.filter(sentThumbnail);
    if (thumbnails.length > 1) {
      return new StagingRefusal(422, REPEATED_THUMBNAIL);
    }
    const [thumbnail] = thumbnails;
    if (thumbnail !== undefined && !thumbnail.head.file) {
      return new StagingRefusal(422, THUMBNAIL_INVALID_TYPE);
    }
    if (thumbnail?.head.file === true) {
      const problem = thumbnailFileProblem(thumbnail.body.byteLength, thumbnail.body);
      if (problem !== undefined) {
        return new StagingRefusal(422, problem);
      }
      this.#thumbnail = thumbnail.body;
      thumbnail.body = new Uint8Array();
    }
    if (this.#texts.reduce((sum, t) => sum + weight(t.head, t.body.byteLength), 0) > API_BODY_LIMIT) {
      return new StagingRefusal(413, "Request body is too large");
    }
    return null;
  }

  #slotRefusal(status: "gone" | "time" | "busy" | "spent" | "unknown"): Response {
    switch (status) {
      case "busy":
        return mastodonError(503, BUSY);
      case "spent":
        return mastodonError(429, budgetRefusal("instance").error);
      case "time":
        return mastodonError(503, RECEIVE_TOO_LONG);
      case "gone":
      case "unknown":
        return mastodonError(503, UNAVAILABLE);
    }
  }

  async #stage(end: number, query: Params): Promise<{ bytes: number; params: Params } | { refusal: StagingRefusal }> {
    const deps = this.#deps;
    this.#reader.limit = Number.MAX_SAFE_INTEGER;
    this.#reader.guard = cutGuard(deps, end);
    const write = <T>(call: () => Promise<T>): Promise<T> => before(deps, call, end);
    let upload: R2MultipartUpload | null = null;
    try {
      if (deps.now() >= end) {
        throw new Cut();
      }
      // A create answering after the cut is aborted by the cleanup; one that never reaches a live Worker is left to
      // R2's lifecycle rule (W8).
      const creating = this.#c.env.MEDIA.createMultipartUpload(incomingKey(this.#id));
      const created = await by(deps, () => creating, end);
      if (created === CUT) {
        this.#a.cleanup.late(creating, R2_CALL_MS, (late) => this.#abortUpload(late));
        throw new Cut();
      }
      upload = created;
      const multipart = upload;
      const parts: R2UploadedPart[] = [];
      let buffer: Uint8Array | null = null;
      let fill = 0;
      let bytes = 0;
      const flush = async () => {
        const part = (buffer ?? new Uint8Array()).subarray(0, fill);
        buffer = null;
        fill = 0;
        parts.push(await write(() => multipart.uploadPart(parts.length + 1, part)));
      };
      await this.#reader.body(async (chunk) => {
        bytes += chunk.byteLength;
        if (bytes > AV_UPLOAD_LIMIT) {
          throw new StagingRefusal(422, AV_TOO_LARGE);
        }
        for (let at = 0; at < chunk.byteLength;) {
          buffer ??= new Uint8Array(PART_BYTES);
          const n = Math.min(PART_BYTES - fill, chunk.byteLength - at);
          buffer.set(chunk.subarray(at, at + n), fill);
          fill += n;
          at += n;
          if (fill === PART_BYTES) {
            await flush();
          }
        }
      });
      let weighed = this.#texts.reduce((sum, t) => sum + weight(t.head, t.body.byteLength), 0);
      let trailing: Uint8Array | null = null;
      for (;;) {
        const head = await this.#reader.next();
        if (head === null) {
          break;
        }
        if (head.name === "file") {
          throw new StagingRefusal(422, REPEATED_FILE);
        }
        const repeated = head.name === "thumbnail" && this.#texts.some(sentThumbnail);
        const thumbnail = head.name === "thumbnail" && head.file;
        if (repeated && (thumbnail || (await this.#reader.peek(1)).byteLength > 0)) {
          throw new StagingRefusal(422, REPEATED_THUMBNAIL);
        }
        if (thumbnail && fill > 0) {
          // Sent before a trailing thumbnail is collected, so the two are never held together.
          await flush();
        }
        const body = thumbnail
          ? await collected(this.#reader, IMAGE_SIZE_LIMIT, () => new StagingRefusal(422, THUMBNAIL_TOO_LARGE))
          : await collected(this.#reader, API_BODY_LIMIT);
        weighed += weight(head, thumbnail ? 0 : body.byteLength);
        if (weighed > API_BODY_LIMIT || this.#texts.length >= MULTIPART_PARTS) {
          throw new StagingRefusal(413, "Request body is too large");
        }
        if (thumbnail) {
          trailing = body;
        }
        // RES-1: a file part's bytes past the weight's bound are not kept.
        this.#texts.push(head.file ? { head, body: new Uint8Array() } : { head, body });
      }
      await this.#reader.cancel();
      const params = await this.#params(query);
      if ("error" in params) {
        throw new StagingRefusal(params.status ?? 422, params.error);
      }
      if (trailing !== null) {
        const problem = thumbnailFileProblem(trailing.byteLength, trailing);
        if (problem !== undefined) {
          throw new StagingRefusal(422, problem);
        }
        this.#thumbnail = trailing;
      }
      if (fill > 0) {
        await flush();
      }
      await write(() => multipart.complete(parts));
      upload = null;
      return { bytes, params };
    } catch (error) {
      await this.#reader.cancel();
      if (upload !== null) {
        this.#abortUpload(upload);
      }
      if (error instanceof StagingRefusal) {
        return { refusal: error };
      }
      if (error instanceof Cut) {
        return { refusal: new StagingRefusal(503, RECEIVE_TOO_LONG) };
      }
      if (error instanceof MultipartRefused) {
        return { refusal: new StagingRefusal(422, FILE_BLANK) };
      }
      console.error({ event: "kopje.media.upload.staging_failed", ...errorFields(error) });
      return { refusal: new StagingRefusal(503, UNAVAILABLE) };
    }
  }

  // Re-parsed by the runtime's form parser, files as zero-byte stand-ins, so the form's rules are judged as on the
  // image path.
  async #params(query: Params): Promise<Params | { error: string; status?: 400 | 413 }> {
    const { boundary, quoted } = this.#boundary;
    const encoder = new TextEncoder();
    const chunks: Uint8Array[] = [];
    const empty = new Uint8Array();
    const parts = this.#texts.toSpliced(this.#file.at, 0, { head: this.#file.head, body: empty });
    for (const text of parts) {
      chunks.push(encoder.encode(`--${boundary}\r\n`), text.head.bytes, encoder.encode("\r\n\r\n"), text.body);
      chunks.push(encoder.encode("\r\n"));
    }
    chunks.push(encoder.encode(`--${boundary}--\r\n`));
    const body = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
    let at = 0;
    for (const chunk of chunks) {
      body.set(chunk, at);
      at += chunk.byteLength;
    }
    let form: Params;
    try {
      form = await parseBody(`multipart/form-data; boundary=${quoted ? `"${boundary}"` : boundary}`, body, {
        names: ["file", "thumbnail"],
        maxBytes: 0,
      });
    } catch (error) {
      const status = refusedStatus(error);
      return status === undefined ? { error: FILE_BLANK } : { error: "Malformed request body", status };
    }
    const params = uploadParams(query, form);
    if ("error" in params) {
      return params;
    }
    const taken = this.#texts.find(sentThumbnail);
    const problem =
      mediaProblem(params, params.get("description"), true) ??
      (taken !== undefined && !taken.head.file ? THUMBNAIL_INVALID_TYPE : undefined);
    return problem === undefined ? params : { error: problem };
  }

  // The refusal answers at once; the cleanup then runs S2, deletes the input only on its `released`, and abandons
  // the reservation.
  #exit(stagedAt: number, refusal: StagingRefusal): Response {
    this.#release(stagedAt);
    return mastodonError(refusal.status, refusal.answer);
  }

  #release(stagedAt: number): void {
    this.#a.cleanup.add(async () => {
      const released = await bounded(
        this.#deps,
        () =>
          storeCall(this.#c, this.#deps, (s, b) => s.releaseStaging(b, { id: this.#id, token: this.#token, stagedAt })),
        STORE_CALL_MS,
        (fields) => console.warn({ event: "kopje.media.upload.release_failed", ...fields }),
        true,
      );
      if (released !== CUT && released.status === "released") {
        await this.#inputDelete(true);
      }
    });
    this.#abandon();
  }

  // S3 links the thumbnail in its own transaction; on every other outcome the child is discarded.
  async #queue(
    stagedAt: number,
    staged: { bytes: number; params: Params },
    child: ProfileUpload | null,
  ): Promise<Response> {
    const answer = await this.#queued(stagedAt, staged, child);
    if (child !== null && !answer.kept) {
      this.#a.cleanup.discardThumbnail(child);
    }
    return answer.response;
  }

  async #queued(
    stagedAt: number,
    staged: { bytes: number; params: Params },
    child: Pick<ProfileUpload, "id" | "token"> | null,
  ): Promise<{ response: Response | Promise<Response>; kept: boolean }> {
    if (this.#answered) {
      return { response: mastodonError(503, PROCESS_TOO_LONG), kept: false };
    }
    const text: UploadText = {
      description: staged.params.get("description") ?? "",
      focus: parseFocus(staged.params.get("focus")),
    };
    const queued = await repeatedOnce(
      this.#deps,
      () =>
        storeCall(this.#c, this.#deps, (s, b) =>
          s.queueNormalize(b, {
            id: this.#id,
            token: this.#token,
            stagedAt,
            bytes: staged.bytes,
            text,
            activation: this.#a.activation,
            ...(child === null ? {} : { thumbnail: { id: child.id, token: child.token } }),
          }),
        ),
      this.#a.endpoint,
      this.#cut,
    );
    if (queued === CUT) {
      return { response: this.#decide(), kept: false };
    }
    if (queued === UNKNOWN) {
      return { response: mastodonError(503, UNAVAILABLE), kept: false };
    }
    switch (queued.status) {
      case "queued":
        this.#dispatch(queued.teardownId);
        return {
          response: this.#a.endpoint === "v2" ? this.#accepted(text, queued.thumbnail) : this.#wait(),
          kept: true,
        };
      case "settled":
        return {
          response: this.#a.endpoint === "v2" ? this.#settled(text, queued.thumbnail) : this.#wait(),
          kept: true,
        };
      case "refused_cleanup_yours":
        this.#deleteInput();
        this.#abandon();
        return { response: queueRefusal(queued.reason), kept: false };
      case "maintenance":
        return { response: maintenanceError(), kept: false };
      case "gone":
        return { response: mastodonError(503, UNAVAILABLE), kept: false };
    }
  }

  // S12 repairs a lost dispatch.
  #dispatch(teardownId: string): void {
    const processor = this.#deps.mediaProcessor?.(this.#c.env) ?? null;
    if (processor === null) {
      return;
    }
    afterResponse(
      this.#c,
      processor.uploads.run(this.#id, this.#token, teardownId).catch((error: unknown) => {
        console.warn({ event: "kopje.media.upload.run_failed", ...errorFields(error) });
      }),
    );
  }

  // The spec's RouteReact.
  async #settled(text: UploadText, thumbnail: ThumbnailFacts | null): Promise<Response> {
    const shown = await by(
      this.#deps,
      () =>
        reply(() =>
          storeCall(this.#c, this.#deps, (s, b) =>
            s.getMedia(b, { credential: this.#a.upload.credential(), id: this.#id }),
          ),
        ),
      this.#deps.now() + STORE_CALL_MS,
    );
    if (
      shown !== CUT &&
      shown !== UNKNOWN &&
      shown.status === "ok" &&
      (shown.value.status === "ok" || shown.value.status === "processing")
    ) {
      return this.#c.json(shown.value.media, 202);
    }
    return this.#accepted(text, thumbnail);
  }

  #accepted(text: UploadText, thumbnail: ThumbnailFacts | null): Response {
    const own = presentMedia({
      id: this.#id,
      type: this.#kind,
      url: "",
      preview_url: null,
      description: storedMediaDescription(text.description),
      meta: null,
      focus_x: text.focus === undefined ? null : text.focus.x,
      focus_y: text.focus?.y ?? 0,
      blurhash: null,
      remote: 0,
      has_file: 1,
      cached: null,
      cached_preview: null,
    });
    const media =
      thumbnail === null ? processingMedia(own) : processingMedia(withThumbnail(own, thumbnail), { thumbnail: true });
    return this.#c.json(media, 202);
  }

  async #wait(): Promise<Response> {
    const deps = this.#deps;
    while (!this.#answered && deps.now() < this.#cut) {
      const started = deps.now();
      const read = await by(
        deps,
        () => reply(() => storeCall(this.#c, deps, (s, b) => s.v1Outcome(b, { id: this.#id, token: this.#token }))),
        this.#cut,
      );
      if (read === CUT || (read !== UNKNOWN && read.status !== "processing")) {
        break;
      }
      const next = Math.min(started + V1_POLL_MS, this.#cut);
      if (next > deps.now()) {
        await timer(deps, next - deps.now(), new AbortController().signal);
      }
    }
    return this.#decide();
  }

  // W5.
  async #decide(): Promise<Response> {
    if (this.#answered) {
      return mastodonError(503, PROCESS_TOO_LONG);
    }
    const final = await by(
      this.#deps,
      () => reply(() => storeCall(this.#c, this.#deps, (s, b) => s.v1Final(b, { id: this.#id, token: this.#token }))),
      this.#giveUp,
    );
    if (final === CUT || final === UNKNOWN) {
      return mastodonError(503, PROCESS_TOO_LONG);
    }
    switch (final.status) {
      case 200:
        return this.#c.json(final.media);
      case 422:
        return mastodonError(422, OUTSIDE_ENVELOPE);
      case 500:
        return mastodonError(500, PROCESSING_ERROR);
      case 503:
        return mastodonError(503, PROCESS_TOO_LONG);
      case "maintenance":
        return maintenanceError();
    }
  }

  #deleteInput(): void {
    this.#a.cleanup.add(() => this.#inputDelete());
  }

  // Only under the authority S2's `released` or S3's `refused_cleanup_yours` gave.
  #inputDelete(strict = false): Promise<unknown> {
    return bounded(
      this.#deps,
      () => this.#c.env.MEDIA.delete(incomingKey(this.#id)),
      R2_CALL_MS,
      (fields) => console.warn({ event: "kopje.media.upload.input_delete_failed", ...fields }),
      strict,
    );
  }

  #abortUpload(upload: R2MultipartUpload): void {
    this.#a.cleanup.step(
      R2_CALL_MS,
      () => upload.abort(),
      (fields) => console.warn({ event: "kopje.media.upload.abort_failed", ...fields }),
    );
  }

  #abandon(): void {
    this.#a.cleanup.step(
      STORE_CALL_MS,
      () =>
        storeCall(this.#c, this.#deps, (s, b) =>
          s.abandonMedia(b, { credential: this.#a.upload.credential(), id: this.#id }),
        ),
      (fields) => console.warn({ event: "kopje.media.upload.abandon_failed", ...fields }),
    );
  }
}

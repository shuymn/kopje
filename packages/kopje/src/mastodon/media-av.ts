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

// POST /api/v1/media and /api/v2/media, with video and audio when they are active.
//
// Uploads are active when the processor is bound, MEDIA_UPLOAD_MONTHLY_JOBS is positive and the Store finds a passed
// probe for this build (domain/media.ts reserveMedia, reserved with `avCandidate`). Then the body is streamed
// (platform/multipart-stream.ts) up to the first `file` part's first SNIFF_BYTES, within MEDIA_BODY_LIMIT and the
// reservation's deadline, before any slot is taken. The first `file` part chooses the path (C2-M6): image signatures
// first, so AVIF stays an image (platform/image-bytes.ts), then sniffAvUpload. An image is refused with the 429 of the
// Images budget `imagesRefusal` names, or else, like an unknown type and like video or audio when S1 answers
// `inactive`, handed to the image pipeline with every byte read so far replayed in front of the rest, so its parser
// sees the body as sent (Rails' last-part rule included). Every request while uploads are inactive takes the image
// pipeline.
//
// Video and audio (domain/media-processing.ts names S1-S10):
//   S1 takes the staging slot (503 busy, 429 spent) and answers the staging time; the file part is streamed into
//   incoming/<id> by an R2 multipart upload of PART_BYTES parts, holding at most PART_BYTES and one read;
//   AV_UPLOAD_LIMIT + 1 bytes or a second `file` part refuse it (422); the staging time cancels the reader. One sent
//   `thumbnail` part is taken (a file or non-empty text; an empty field is absent): after the file a second is refused
//   (422, D-9), a file part at its head and a text part once its first byte is peeked, and a trailing thumbnail file is
//   collected only once the file's last part is sent. The text fields are validated once every part is read. Every
//   staging exit aborts the multipart upload and calls S2, and deletes incoming/<id> only on its `released`. S3 queues
//   the upload with the validated text: `queued` dispatches the processor after the response; v2 answers 202 with
//   nothing processed yet; v1 waits. `refused_cleanup_yours` deletes the input and answers by its reason; `gone` and a
//   reply not received deletes nothing. S1 and S3 are repeated once when no reply is received. v1: S9 every V1_POLL_MS,
//   and S10 once S9 shows an outcome or at the route's cut, arrival + V1_TIME_MS - T_REPLY on the route's clock,
//   whatever the Store's deadline_at; every wait before it (S1, the staging, S3, S9) is cut there too, and the answer
//   starts by arrival + V1_TIME_MS. A reply to S10 not received by then is answered 503 (W5). S10's `maintenance` is
//   the maintenance 503.
// Only durations cross a clock boundary: v1Left to S1, the staging time back from it, each counted from the route's own
// reading taken before the call.

// undefined without the processor's binding or with MEDIA_UPLOAD_MONTHLY_JOBS 0. Also read by instance.ts.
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

// v1's reservation is cut at the route's cut, as every wait before S10 is (one clock per request); a reservation
// answering later is abandoned when it does. v2's waits as the image path's does: a v2 image's answer does not depend
// on the probe.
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

// ---- Messages

const BUSY = "Media processing is busy. Try again in a moment.";
const PROCESS_TOO_LONG = "Media processing took too long. Try a shorter file.";
const AV_TOO_LARGE = "Validation failed: File file size must be less than 90 MB";
const OUTSIDE_ENVELOPE = "Validation failed: File is too long or too large to process";
const PROCESSING_ERROR = "Error processing thumbnail for uploaded media";
// Mastodon reads the last `file` part: docs/mastodon-deviations.md.
const REPEATED_FILE = "Validation failed: File was sent more than once";
// D-9; Mastodon reads the last.
const REPEATED_THUMBNAIL = "Validation failed: Thumbnail was sent more than once";

// Applies once a `thumbnail` file part comes before the file part: room for a thumbnail past IMAGE_SIZE_LIMIT (judged
// after the sniff), the text parts' API_BODY_LIMIT and the sniff. Otherwise the ceiling is MEDIA_BODY_LIMIT.
export const PREFIX_THUMBNAIL_LIMIT = MEDIA_BODY_LIMIT + API_BODY_LIMIT + SNIFF_BYTES;

// ---- Timing

// v1's route cut (arrival + V1_TIME_MS - T_REPLY) cuts every wait before S10, and its give-up (arrival + V1_TIME_MS)
// cuts S10 and the answer; both Infinity on v2.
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

// CUT when the cut comes first. Nothing is started at or past `end` (the spec's RouteWrite: no write after its cut). A
// value received before the cut's timer fires is the answer, whatever the clock reads by then (D45).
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

// CUT when the call fails or does not answer within `ms`, logged by `failed` and left to the bounds that reclaim it
// (the sweep, the orphan pass, R2's lifecycle rule). With `strict`, a value received past the deadline before its timer
// fired is CUT too, for a reply whose value the cleanup acts on (S2's `released`).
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

// One background task, registered with waitUntil before the reservation is asked for, so it runs whatever the client
// does and the answer never waits for it. Units run in turn, each call awaited at most its bound (R2_CALL_MS,
// STORE_CALL_MS); it ends once `close` is called and every unit and held value has settled or passed its bound.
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

  // Work left running past the answer (v1's flow after its give-up).
  hold(work: Promise<unknown>): void {
    const held: Promise<unknown> = work.catch(() => {}).finally(() => this.#holds.delete(held));
    this.#holds.add(held);
  }

  // A value that arrives after its cut (a reservation, a multipart upload's handle) is released when it arrives within
  // `ms`; past that it is left to the bounds that reclaim it.
  late<T>(work: Promise<T>, ms: number, release: (value: T) => void): void {
    this.hold(
      by(this.#deps, () => work, this.#deps.now() + ms).then((value) => {
        if (value !== CUT) {
          release(value);
        }
      }),
    );
  }

  // A reservation released before staging anything: domain/media.ts abandonMedia, then media.ts discard of its keys.
  discard(upload: Upload): void {
    this.step(
      STORE_CALL_MS + R2_CALL_MS,
      () => discard(this.#c, this.#deps, upload, "keep"),
      (fields) => console.warn({ event: "kopje.media.upload.abandon_failed", ...fields }),
    );
  }

  // A thumbnail S3 did not link: doomed unless linked (media.ts discardProfileUploads), then the sweep after the response
  // deletes its keys. Added only once the making has settled, so it never races the making's own writes.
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

// UNKNOWN when the reply may not have been received (thrown, or the RPC lost). An HTTP answer of the Store's (an
// authorization refusal) passes on.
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

// For S1 and S3, each idempotent for the reservation. Each attempt is cut at v1's cut, or on v2 at STORE_CALL_MS, where
// a cut is a reply not received and not repeated (UNKNOWN on v2, CUT on v1, which then asks S10).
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

// ---- The sniff

// Empty text is absent (mastodon/media.ts thumbnailSent).
function sentThumbnail(text: Text): boolean {
  return text.head.name === "thumbnail" && (text.head.file || text.body.byteLength > 0);
}

type Text = { head: PartHead; body: Uint8Array };

// null when the body has no `file` part (or more parts than Rack takes): the image pipeline answers it.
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
    // The reader's ceiling bounds these parts. Nothing is refused here: the file's kind decides how they are judged
    // (AvUpload #beforeSlot, or the image pipeline the body is replayed to).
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

// What the text parts weigh against API_BODY_LIMIT (params.ts readParams): the part's head, body and delimiter.
function weight(head: PartHead, body: number): number {
  return head.bytes.byteLength + body + 4 + 80;
}

function replayed(request: Request, reader: MultipartStream): Request {
  return new Request(request.url, { method: request.method, headers: request.headers, body: reader.replay() });
}

async function receiveActive(c: ApiContext, deps: ApiDeps, a: Active): Promise<Response> {
  const request = c.req.raw;
  const today = async (from: Request) => answerOf(c, await receiveImageUpload(c, deps, a.upload, from));
  // A Content-Type outside the canonical form takes the whole-body path (multipartBoundary).
  const boundary = multipartBoundary(request.headers.get("content-type") ?? "");
  if (boundary === null || request.body === null) {
    return today(request);
  }
  // On v1 the route's cut also bounds the prefix, and answers as a held staging does.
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
    // Q1: the attempt was counted; the image is refused before Images is asked.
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

// ---- Video and audio

class StagingRefusal extends Error {
  constructor(
    readonly status: number,
    readonly answer: string,
  ) {
    super(answer);
  }
}

// Input already deleted. A probe verdict revoked meanwhile gets today's type refusal; a thumbnail made invalid between
// its making and S3 is a transient failure the client may send again.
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
  // The texts before the streamed file, then the parts after it (a file part with its body dropped once weighed, or,
  // the thumbnail's, once kept in #thumbnail).
  readonly #texts: Text[];
  // D-9: made into the upload's thumbnail after the staging.
  #thumbnail: Uint8Array | null = null;
  // For #params' zero-byte placeholder.
  readonly #file: { head: PartHead; at: number };
  readonly #boundary: { boundary: string; quoted: boolean };
  readonly #cut: number;
  readonly #giveUp: number;
  // Set once v1 answered at its give-up: no Store call is started after it but the staging's cleanup.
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

  // A reply received before the give-up fires is the answer (D45): nothing between S10's reply and the answer waits on
  // I/O, so the answer settles in the same turn, before the give-up's timer can fire. Work still running goes on after
  // the response and starts no Store call but the staging's cleanup.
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
    // Rack reads the query before the body, and the image path refuses it before the file.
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
      // The probe's verdict went between the reservation and S1.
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

  // Made after the staging and before S3, awaited no later than `end` (the staging time and v1's cut). At `end`, or on
  // its failure, the staging exits at once (S2 depends on nothing the making holds), and a thumbnail still being made
  // is discarded by the request's cleanup once the making settles (storeThumbnail discards one it failed itself).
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

  // Before any slot is taken (P7), once the file is known to be video or audio: one sent `thumbnail` part (D-9; empty
  // text is none, G1), not text (D-3), and a file within IMAGE_SIZE_LIMIT and of an image type by its signature, whose
  // body is then kept apart and weighs nothing.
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

  // Everything before `end` on the route's clock (the staging time and v1's cut).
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
      // A create answering after the cut is aborted by the request's cleanup; one that never reaches a live Worker is
      // left to R2's lifecycle rule (W8).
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
      // Kept until judged (a thumbnail before the file was judged before the slot).
      let trailing: Uint8Array | null = null;
      for (;;) {
        const head = await this.#reader.next();
        if (head === null) {
          break;
        }
        if (head.name === "file") {
          throw new StagingRefusal(422, REPEATED_FILE);
        }
        // D-9: a second sent thumbnail is refused, a file at its head, none of its bytes read, and text once its first
        // byte is peeked (empty text is none, G1); one file is kept within IMAGE_SIZE_LIMIT, its head weighed and its
        // body not.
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
        // A file part's bytes past the weight's bound (RES-1) are not kept: #params reads it as a zero-byte file.
        this.#texts.push(head.file ? { head, body: new Uint8Array() } : { head, body });
      }
      await this.#reader.cancel();
      const params = await this.#params(query);
      if ("error" in params) {
        throw new StagingRefusal(params.status ?? 422, params.error);
      }
      // After the form, as the image path orders them (the description first).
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

  // The parts re-parsed by the runtime's form parser as the image pipeline reads a form, each file part as a zero-byte
  // file under its own head, so the names' shapes (`file` then `file[]`: 400) and the description and thumbnail rules
  // (mediaProblem) are judged as on the image path.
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
      // The canonical form needs no escape inside the quotes.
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
    // Then the thumbnail D-9 took: text is refused (D-3) even when an empty field after it is the form's last value.
    const taken = this.#texts.find(sentThumbnail);
    const problem =
      mediaProblem(params, params.get("description"), true) ??
      (taken !== undefined && !taken.head.file ? THUMBNAIL_INVALID_TYPE : undefined);
    return problem === undefined ? params : { error: problem };
  }

  // P7: the refusal's answer at once; then, in the request's cleanup and in this order, S2 awaited at most
  // STORE_CALL_MS, the input deleted only on a `released` received within it (before the abandonment, so a held
  // abandonment cannot hold it up), and the reservation abandoned.
  #exit(stagedAt: number, refusal: StagingRefusal): Response {
    this.#release(stagedAt);
    return mastodonError(refusal.status, refusal.answer);
  }

  // Also for an HTTP answer of the Store's, passed on.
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

  // S3 links the thumbnail `child` in its own transaction: a committed S3 has it, whatever becomes of the reply. On
  // every other outcome, a final unknown included, the child is discarded (a no-op for a child S3 linked).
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

  // v2's 202 for a repeat S3 found already queued (the spec's RouteReact), with the upload as its owner's GET shows it
  // now. On a failure or a read not received, the masked entity with S3's thumbnail; the owner's next GET shows it.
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

  // Masked while processing (url, preview_url, meta and blurhash null), with the thumbnail as S3 answered it (D-5).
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
      // Each read V1_POLL_MS after the start of the one before, its reply's time included.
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

  // A reply not received is 503 (W5).
  async #decide(): Promise<Response> {
    if (this.#answered) {
      return mastodonError(503, PROCESS_TOO_LONG);
    }
    // Awaited until the give-up and no shorter (one clock per request).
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

  // Doomed unless the processor holds it (domain/media.ts abandonMedia). The route wrote nothing of mediaKeys.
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

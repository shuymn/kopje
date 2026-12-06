import { normalizeDomain } from "../platform/domain-name";
import { remoteMediaUrlRefusal } from "../platform/http-url";
import type { ImageType } from "../platform/image-bytes";
import { imageStill } from "../platform/image-still";
import { PACKAGE_VERSION } from "../platform/package-version";
import {
  type MediaRefusal,
  type MediaType,
  RECOGNITION_PREFIX_BYTES,
  recognizeMedia,
  type RemoteCategory,
  type RemoteFileKind,
  remoteFileLimits,
  remoteImageMetadata,
  verifyRemoteImage,
} from "../platform/remote-media-bytes";
import {
  admittedHops,
  fetchWebMedia,
  streamWebMedia,
  type WebPageBudget,
  type WebPageDeps,
  type WebPageFailure,
  type WebPageRefusal,
} from "./web-page";

// One remote media file (NET-3), fetched through the web-page sink's media mode and verified; nothing is stored here.
// Every hop is admitted through `admit` before and after its DNS check, unsigned, the own host refused at every hop.
// Everything is bound to the file's deadline, which a streamed body carries too.

export type { RemoteFileKind };

// Each cap less one: files are less than the cap.
export type RemoteFileRule =
  | { mode: "buffered"; types: readonly ImageType[]; maxBytes: number; stillMaxBytes: number | null }
  | { mode: "streamed"; maxBytes: number };

const PROFILE_TYPES: readonly ImageType[] = ["image/jpeg", "image/png", "image/gif", "image/webp"];
const EMOJI_TYPES: readonly ImageType[] = ["image/png", "image/gif", "image/webp"];
const IMAGE_TYPES: readonly ImageType[] = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif"];

export function remoteFileRule(kind: RemoteFileKind, category: RemoteCategory): RemoteFileRule | null {
  const limits = remoteFileLimits(kind, category);
  if (limits === null) {
    return null;
  }
  if (limits.streamed) {
    return { mode: "streamed", maxBytes: limits.maxBytes };
  }
  const types = kind === "emoji" ? EMOJI_TYPES : kind === "avatar" || kind === "header" ? PROFILE_TYPES : IMAGE_TYPES;
  return { mode: "buffered", types, maxBytes: limits.maxBytes, stillMaxBytes: limits.stillMaxBytes };
}

export type RemoteFilePolicy = {
  kind: RemoteFileKind;
  category: RemoteCategory;
  // Date.now() epoch ms: DNS, every hop, the body and a streamed body's reading.
  deadline: number;
  budget?: WebPageBudget;
  signal?: AbortSignal;
};

export type RemoteFileDeps = {
  fetch: typeof fetch;
  checkHost?: (url: URL) => Promise<void>;
  // True when refused.
  admit: (host: string) => Promise<boolean>;
  domain: string;
  now: () => number;
};

type RemoteStill = { type: ImageType; bytes: Uint8Array };

export type RemoteFile =
  | {
      ok: true;
      mode: "buffered";
      type: ImageType;
      category: "image";
      bytes: Uint8Array;
      width: number;
      height: number;
      animated: boolean;
      still: RemoteStill | null;
      hosts: string[];
    }
  | {
      ok: true;
      mode: "streamed";
      type: MediaType;
      category: "video" | "audio";
      length: number;
      body: ReadableStream<Uint8Array>;
      hosts: string[];
    };

type RemoteFileFailureKind =
  | WebPageFailure["kind"]
  | "kind"
  | "type"
  | "category"
  | "malformed"
  | "orientation"
  | "pixels"
  | "metadata";

// A failure names a closed kind, its reason and the hostname only (DATA-5). `policyFailed`: a domain policy RPC
// failed at some hop, so the attempt does not count.
export type RemoteFileFailure = {
  ok: false;
  kind: RemoteFileFailureKind;
  reason?: WebPageFailure["reason"] | "own-host" | MediaRefusal | "verification";
  status?: number;
  host: string | null;
  transient: boolean;
  policyFailed: boolean;
};

export function remoteFileUrlRefusal(url: string, domain: string): WebPageRefusal | "own-host" | null {
  return remoteMediaUrlRefusal(url, domain);
}

function ownDomain(domain: string): string {
  return normalizeDomain(domain) ?? domain;
}

function permanent(
  kind: RemoteFileFailureKind,
  host: string | null,
  reason?: RemoteFileFailure["reason"],
): RemoteFileFailure {
  return { ok: false, kind, ...(reason === undefined ? {} : { reason }), host, transient: false, policyFailed: false };
}

// A test may replace one; production code never does.
export type RemoteFileChecks = {
  recognizeMedia: typeof recognizeMedia;
  verifyRemoteImage: typeof verifyRemoteImage;
  imageStill: typeof imageStill;
  remoteImageMetadata: typeof remoteImageMetadata;
};

const CHECKS: RemoteFileChecks = { recognizeMedia, verifyRemoteImage, imageStill, remoteImageMetadata };

export function createRemoteFileFetcher(testHooks: Partial<RemoteFileChecks>) {
  const checks = { ...CHECKS, ...testHooks };
  return (url: string, deps: RemoteFileDeps, policy: RemoteFilePolicy) => getRemoteFile(url, deps, policy, checks);
}

export function fetchRemoteFile(
  url: string,
  deps: RemoteFileDeps,
  policy: RemoteFilePolicy,
): Promise<RemoteFile | RemoteFileFailure> {
  return getRemoteFile(url, deps, policy, CHECKS);
}

// A check that throws is a bug, never a property of the file: a permanent failure, its body cancelled.
function guarded<T>(check: () => T, host: string, body?: ReadableStream<Uint8Array>): T | RemoteFileFailure {
  try {
    return check();
  } catch {
    body?.cancel().catch(() => {});
    return permanent("malformed", host, "verification");
  }
}

async function getRemoteFile(
  url: string,
  deps: RemoteFileDeps,
  policy: RemoteFilePolicy,
  checks: RemoteFileChecks,
): Promise<RemoteFile | RemoteFileFailure> {
  const rule = remoteFileRule(policy.kind, policy.category);
  if (rule === null) {
    return permanent("kind", null);
  }
  const refusal = remoteFileUrlRefusal(url, deps.domain);
  if (refusal !== null) {
    return permanent("refused", null, refusal);
  }
  const own = ownDomain(deps.domain);
  const admission = admittedHops((host) => (host === own ? Promise.resolve(true) : deps.admit(host)), deps.checkHost);
  const web: WebPageDeps = {
    fetch: deps.fetch,
    ...admission.web,
    userAgent: `Kopje/${PACKAGE_VERSION} (+https://${own}/)`,
    now: deps.now,
  };
  const options = { deadline: policy.deadline, budget: policy.budget, signal: policy.signal, maxBytes: rule.maxBytes };
  const failed = (failure: WebPageFailure): RemoteFileFailure => ({
    ok: false,
    kind: failure.kind,
    ...(failure.reason === undefined ? {} : { reason: failure.reason }),
    ...(failure.status === undefined ? {} : { status: failure.status }),
    host: failure.host,
    transient: failure.transient,
    policyFailed: admission.failed(),
  });
  if (rule.mode === "streamed") {
    const got = await streamWebMedia(url, web, { ...options, prefixBytes: RECOGNITION_PREFIX_BYTES });
    if (!got.ok) {
      return failed(got);
    }
    const host = new URL(got.finalUrl).hostname;
    const media = guarded(() => checks.recognizeMedia(got.prefix, got.length), host, got.body);
    if ("policyFailed" in media) {
      return media;
    }
    if (!media.ok || media.category !== policy.category) {
      got.body.cancel().catch(() => {});
      return media.ok ? permanent("category", host) : permanent("type", host, media.refusal);
    }
    return {
      ok: true,
      mode: "streamed",
      type: media.type,
      category: media.category,
      length: got.length,
      body: got.body,
      hosts: got.hosts,
    };
  }
  const got = await fetchWebMedia(url, web, options);
  if (!got.ok) {
    return failed(got);
  }
  const host = new URL(got.finalUrl).hostname;
  const verified = guarded(() => {
    const image = checks.verifyRemoteImage(got.bytes, rule.types);
    if (!image.ok) {
      return permanent(image.refusal, host);
    }
    let still: RemoteStill | null = null;
    if (image.animated && rule.stillMaxBytes !== null) {
      const bytes = checks.imageStill(image.bytes, image.type, rule.stillMaxBytes);
      if (bytes !== null && checks.remoteImageMetadata(bytes, image.type) === null) {
        still = { type: image.type, bytes };
      }
    }
    return { image, still };
  }, host);
  if ("policyFailed" in verified) {
    return verified;
  }
  const { image, still } = verified;
  return {
    ok: true,
    mode: "buffered",
    type: image.type,
    category: "image",
    bytes: image.bytes,
    width: image.width,
    height: image.height,
    animated: image.animated,
    still,
    hosts: got.hosts,
  };
}

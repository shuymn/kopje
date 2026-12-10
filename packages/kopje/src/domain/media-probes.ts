import type { Db } from "../db/sql";
import { isProbeProfile, type ProbeProfile } from "../platform/media-transcoder";
import { setState } from "./kopje-state";
import { readOperation, writeOperation } from "./operation";

// The media processor's probe records, per profile, in kopje_state (not dumped, so a restored Store probes again). One
// claim is shared by every prober of a profile, so two probers never both record; a later infrastructure failure
// revokes nothing and only makes the profile due again.

export type { ProbeProfile };

export const NORMALIZE_PROFILE: ProbeProfile = "normalize@standard-4";
export const STILL_PROFILE: ProbeProfile = "still@standard-1";

export const PROBE_RETRY_MS = 60 * 60 * 1000;
// Longer than PROBE_ROUTE_MS (a test holds it), so a claim whose reply was lost holds nothing longer.
export const PROBE_CLAIM_MS = 5 * 60 * 1000;

export type ProbeRecord = {
  version: string;
  imageTag: string | null;
  at: number;
  ok: boolean;
  imagesVerified?: boolean;
};

type ProbeAttempt = {
  version: string;
  at: number;
  claim?: string;
  result?: ProbeOutcome;
};

export type ProbeFailure = { version: string; at: number };

export type ProbeOutcome = "pass" | "fail" | "no-verdict";
const OUTCOMES: readonly ProbeOutcome[] = ["pass", "fail", "no-verdict"];

const PROBE_RECORD = "media_probe:";
const PROBE_ATTEMPT = "media_probe_attempt:";
const PROBE_FAILURE = "media_probe_failure:";

export function probeName(kind: "record" | "attempt" | "failure", profile: ProbeProfile): string {
  if (!isProbeProfile(profile)) {
    throw new Error("not a recorded probe profile");
  }
  return `${kind === "record" ? PROBE_RECORD : kind === "attempt" ? PROBE_ATTEMPT : PROBE_FAILURE}${profile}`;
}

// RES-2.
const PROBE_VERSION_BYTES = 64;
const PROBE_IMAGE_TAG_BYTES = 512;
const PROBE_CLAIM_BYTES = 64;
const PROBE_VALUE_BYTES = 1024;
const PRINTABLE = /^[\x21-\x7e]+$/;

function printable(value: unknown, bytes: number): value is string {
  return typeof value === "string" && value.length <= bytes && PRINTABLE.test(value);
}

export function probeImageTag(tag: string | null): string | null {
  return printable(tag, PROBE_IMAGE_TAG_BYTES) ? tag : null;
}

function shaped(
  value: unknown,
  required: readonly string[],
  optional: readonly string[],
): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const own = Object.keys(record);
  return required.every((key) => own.includes(key)) &&
    own.every((key) => required.includes(key) || optional.includes(key))
    ? record
    : null;
}

// A later one is not trusted to suppress anything.
function stamped(at: unknown, now: number): boolean {
  return Number.isSafeInteger(at) && (at as number) >= 0 && (at as number) <= now;
}

function probeRecordValid(value: unknown, now: number): value is ProbeRecord {
  const record = shaped(value, ["version", "imageTag", "at", "ok"], ["imagesVerified"]);
  return (
    record !== null &&
    printable(record.version, PROBE_VERSION_BYTES) &&
    (record.imageTag === null || printable(record.imageTag, PROBE_IMAGE_TAG_BYTES)) &&
    stamped(record.at, now) &&
    typeof record.ok === "boolean" &&
    (record.imagesVerified === undefined || (record.ok && typeof record.imagesVerified === "boolean"))
  );
}

function probeAttemptValid(value: unknown, now: number): value is ProbeAttempt {
  const attempt = shaped(value, ["version", "at"], ["claim", "result"]);
  return (
    attempt !== null &&
    printable(attempt.version, PROBE_VERSION_BYTES) &&
    stamped(attempt.at, now) &&
    (attempt.claim === undefined || printable(attempt.claim, PROBE_CLAIM_BYTES)) &&
    (attempt.result === undefined || (attempt.claim !== undefined && OUTCOMES.includes(attempt.result as ProbeOutcome)))
  );
}

function probeFailureValid(value: unknown, now: number): value is ProbeFailure {
  const failure = shaped(value, ["version", "at"], []);
  return failure !== null && printable(failure.version, PROBE_VERSION_BYTES) && stamped(failure.at, now);
}

function storedJson(db: Db, name: string): unknown {
  const value = db.first<{ value: string }>(
    "SELECT value FROM kopje_state WHERE name = ? AND length(CAST(value AS BLOB)) <= ?",
    name,
    PROBE_VALUE_BYTES,
  )?.value;
  if (value === undefined) {
    return null;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function writeProbeValue(db: Db, name: string, value: unknown, valid: boolean): void {
  const text = JSON.stringify(value);
  if (!valid || new TextEncoder().encode(text).byteLength > PROBE_VALUE_BYTES) {
    throw new Error("probe record out of bounds");
  }
  setState(db, name, text);
}

export type ProbeState = { record: ProbeRecord | null; attempt: ProbeAttempt | null; failure: ProbeFailure | null };

// A stored value out of bounds or dated after `now` reads as none, so it never holds a probe back or admits anything.
export function probeState(db: Db, profile: ProbeProfile, now: number): ProbeState {
  const record = storedJson(db, probeName("record", profile));
  const attempt = storedJson(db, probeName("attempt", profile));
  const failure = storedJson(db, probeName("failure", profile));
  return {
    record: probeRecordValid(record, now) ? record : null,
    attempt: probeAttemptValid(attempt, now) ? attempt : null,
    failure: probeFailureValid(failure, now) ? failure : null,
  };
}

export function probePassed(db: Db, profile: ProbeProfile, build: string, now: number): boolean {
  const { record } = probeState(db, profile, now);
  return record !== null && record.version === build && record.ok;
}

export function failedSince(failure: ProbeFailure | null, record: ProbeRecord): boolean {
  return failure !== null && failure.version === record.version && failure.at >= record.at;
}

export function probeDue(state: ProbeState, build: string): boolean {
  const { record, failure } = state;
  if (record === null || record.version !== build || !record.ok || record.imagesVerified === false) {
    return true;
  }
  return failedSince(failure, record);
}

export type ProbeClaim =
  | { status: "claimed"; claim: string }
  | { status: "cooldown"; retryAt: number }
  | { status: "not_due" };

export const claimProbe = writeOperation.atStoreTime("now")<
  { profile: ProbeProfile; build: string; due: boolean; now: number },
  ProbeClaim
>((db, { profile, build, due, now }) => claimProbeIn(db, profile, build, due, now));

export function claimProbeIn(
  db: Db,
  profile: ProbeProfile,
  build: string,
  due: boolean,
  now: number,
  read?: ProbeState,
): ProbeClaim {
  if (!printable(build, PROBE_VERSION_BYTES)) {
    throw new Error("not a build");
  }
  const state = read ?? probeState(db, profile, now);
  if (due && !probeDue(state, build)) {
    return { status: "not_due" };
  }
  const { attempt } = state;
  if (attempt !== null && attempt.version === build) {
    const retryAt = attempt.at + (attempt.result === undefined ? PROBE_CLAIM_MS : PROBE_RETRY_MS);
    if (now < retryAt) {
      return { status: "cooldown", retryAt };
    }
  }
  const claim = crypto.randomUUID();
  const value: ProbeAttempt = { version: build, at: now, claim };
  writeProbeValue(db, probeName("attempt", profile), value, probeAttemptValid(value, now));
  return { status: "claimed", claim };
}

// A pass whose claim is older than an infrastructure failure for its build is `stale`: the failure is newer evidence.
export type ProbeResult = {
  profile: ProbeProfile;
  claim: string;
  outcome: ProbeOutcome;
  imagesVerified: boolean;
  imageTag: string | null;
};

export const recordProbeResult = writeOperation.atStoreTime("now")<
  ProbeResult & { now: number },
  { status: "recorded" } | { status: "stale" }
>((db, { now, ...result }) => recordProbeResultIn(db, result, now));

export function recordProbeResultIn(
  db: Db,
  { profile, claim, outcome, imagesVerified, imageTag }: ProbeResult,
  now: number,
): { status: "recorded" } | { status: "stale" } {
  const { attempt, failure } = probeState(db, profile, now);
  if (attempt === null || attempt.claim === undefined || attempt.claim !== claim || !OUTCOMES.includes(outcome)) {
    return { status: "stale" };
  }
  if (attempt.result !== undefined) {
    return { status: "recorded" };
  }
  if (outcome === "pass" && failure !== null && failure.version === attempt.version && failure.at > attempt.at) {
    return { status: "stale" };
  }
  if (outcome !== "no-verdict") {
    const record: ProbeRecord = {
      version: attempt.version,
      imageTag: probeImageTag(imageTag),
      at: now,
      ok: outcome === "pass",
      ...(outcome === "pass" ? { imagesVerified } : {}),
    };
    writeProbeValue(db, probeName("record", profile), record, probeRecordValid(record, now));
    db.run("DELETE FROM kopje_state WHERE name = ?", probeName("failure", profile));
  }
  const done: ProbeAttempt = { ...attempt, result: outcome };
  writeProbeValue(db, probeName("attempt", profile), done, probeAttemptValid(done, now));
  return { status: "recorded" };
}

export const recordInfrastructureFailure = writeOperation.atStoreTime("now")<
  { profile: ProbeProfile; build: string; now: number },
  { status: "recorded" }
>((db, { profile, build, now }) => {
  const failure: ProbeFailure = { version: build, at: now };
  writeProbeValue(db, probeName("failure", profile), failure, probeFailureValid(failure, now));
  return { status: "recorded" };
});

export const probeRecords = readOperation.atStoreTime("now")<
  { profile: ProbeProfile; now: number },
  ProbeState & { now: number }
>((db, { profile, now }) => ({ ...probeState(db, profile, now), now }));

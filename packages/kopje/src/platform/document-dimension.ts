// An ActivityPub Document's dimensions and duration: what Kopje's receiver reads (federation/remote-status.ts mediaOf),
// a superset of what a local Note writes (domain/status-presenter.ts documentFacts), so Kopje never publishes a fact it
// would drop on reading it back.

// A width or height in pixels: a whole number from 1 to DOCUMENT_DIMENSION_MAX.
export const DOCUMENT_DIMENSION_MAX = 100_000;

export function isDocumentDimension(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= DOCUMENT_DIMENSION_MAX;
}

// The fixed-length subset of XSD duration a Document's duration is read in: days, hours, minutes and seconds, each of
// at most 9 digits, the seconds with at most 9 fraction digits; at least one component, and `T` followed by one. No
// years, months or weeks (no fixed length), no fraction of another component, no sign, no exponent (Mastodon's
// `PT1.0e-05S` for stored seconds below 1e-4), no comma decimal. Anchored, with disjoint groups of bounded repeats, so
// it runs in linear time (RES-2).
const DURATION = /^P(?:(\d{1,9})D)?(?:T(?=\d)(?:(\d{1,9})H)?(?:(\d{1,9})M)?(?:(\d{1,9})(?:\.(\d{1,9}))?S)?)?$/;

// The shortest and longest texts DURATION accepts with a component: P, a digit and D; and P, then 9 digits and D, T,
// 9 digits and H, 9 digits and M, 9.9 digits and S. The only shorter text it matches is a bare P, which has none.
const DURATION_TEXT_MIN = 3;
const DURATION_TEXT_MAX = 52;

// The largest value documentDuration yields: 999,999,999 of each component and the longest fraction.
export const DOCUMENT_DURATION_MAX = Number("90060999909939.999999999");

// A Document's duration in seconds, or null for none: a string of DURATION_TEXT_MIN to DURATION_TEXT_MAX characters in
// the DURATION subset, a day being 86,400 s. The whole seconds sum exactly (at most 90,060,999,909,939, below 2^53), and with the
// fraction form one decimal string, converted to binary64 once: PT1.14S is Number("1.14"), never 1 + 0.14.
export function documentDuration(value: unknown): number | null {
  if (typeof value !== "string" || value.length < DURATION_TEXT_MIN || value.length > DURATION_TEXT_MAX) {
    return null;
  }
  const match = DURATION.exec(value);
  if (match === null) {
    return null;
  }
  const [, days, hours, minutes, seconds, fraction] = match;
  const whole =
    Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0);
  return fraction === undefined ? whole : Number(`${whole}.${fraction}`);
}

// A stored duration the presenter shows for a remote attachment: a number from 0 to DOCUMENT_DURATION_MAX (so neither
// NaN nor an infinity), what documentDuration yields.
export function isDocumentDuration(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= DOCUMENT_DURATION_MAX;
}

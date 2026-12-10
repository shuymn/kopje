// Mastodon's MediaAttachment#focus= (media_attachment.rb:263-280): each coordinate cast with to_f, unclamped; Kopje
// clamps (docs/mastodon-deviations.md, "Media"). No relative imports: the cutover loads it from the sources on Node
// (cli/lib/cutover/kopje-runtime.js), so FOCUS_BLANK repeats rails-blank.ts RAILS_BLANK (a test pins them equal).

export const FOCUS_BLANK = /^\p{White_Space}*$/u;

export type Focus = { x: number; y: number };

export function focusCoordinate(n: number): number {
  return Number.isFinite(n) ? Math.min(1, Math.max(-1, n)) : 0;
}

// A blank value changes nothing (focus=: `return if point.blank?`).
export function parseFocus(value: string | undefined): Focus | undefined {
  if (value === undefined || FOCUS_BLANK.test(value)) {
    return undefined;
  }
  const [x = 0, y = 0] = value.split(",", 2).map((part) => focusCoordinate(Number.parseFloat(part)));
  return { x, y };
}

// MediaAttachment#focus= as MediaAttachmentParser#focus passes it; a value on which Ruby's to_f raises gives none
// (docs/mastodon-deviations.md, "Media"). null: none, which an Update reads as keeping the stored focus.
export function focusOf(value: unknown): Focus | null {
  if (typeof value === "string") {
    return parseFocus(value) ?? null;
  }
  if (!Array.isArray(value) || value.length === 0) {
    return null;
  }
  const coordinates: number[] = [];
  for (const entry of (value as unknown[]).slice(0, 2)) {
    if (typeof entry === "number" || entry === null) {
      coordinates.push(focusCoordinate(entry ?? 0));
    } else if (typeof entry === "string") {
      coordinates.push(focusCoordinate(Number.parseFloat(entry)));
    } else {
      return null;
    }
  }
  const [x = 0, y = 0] = coordinates;
  return { x, y };
}

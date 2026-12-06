import { railsBlank } from "../platform/rails-blank";

// Mastodon's MediaAttachment#focus= (media_attachment.rb:263-280): each coordinate cast with to_f, unclamped; Kopje
// clamps (docs/mastodon-deviations.md, "Media").

export type Focus = { x: number; y: number };

// Stored as media_attachments.focus_x/focus_y in -1..1: a non-finite value (no number, or past the double range) is 0.
export function focusCoordinate(n: number): number {
  return Number.isFinite(n) ? Math.min(1, Math.max(-1, n)) : 0;
}

// A missing part is 0. A blank value (railsBlank) changes nothing (focus=: `return if point.blank?`).
export function parseFocus(value: string | undefined): Focus | undefined {
  if (value === undefined || railsBlank(value)) {
    return undefined;
  }
  const [x = 0, y = 0] = value.split(",", 2).map((part) => focusCoordinate(Number.parseFloat(part)));
  return { x, y };
}

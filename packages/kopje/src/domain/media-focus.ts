import { railsBlank } from "../platform/rails-blank";

// Mastodon's MediaAttachment#focus= (media_attachment.rb:263-280): each coordinate cast with to_f, unclamped; Kopje
// clamps (docs/mastodon-deviations.md, "Media").

export type Focus = { x: number; y: number };

export function focusCoordinate(n: number): number {
  return Number.isFinite(n) ? Math.min(1, Math.max(-1, n)) : 0;
}

// A blank value changes nothing (focus=: `return if point.blank?`).
export function parseFocus(value: string | undefined): Focus | undefined {
  if (value === undefined || railsBlank(value)) {
    return undefined;
  }
  const [x = 0, y = 0] = value.split(",", 2).map((part) => focusCoordinate(Number.parseFloat(part)));
  return { x, y };
}

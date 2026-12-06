// A local note is written as plain text and stored as HTML generated only here, so the edit form can turn it back into
// the source (line endings and blank lines normalized).

import { railsBlank } from "../platform/rails-blank";

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const UNESCAPES: Record<string, string> = Object.fromEntries(Object.entries(ESCAPES).map(([k, v]) => [v, k]));

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);
}

// Mastodon's TextFormatter for a local note: '' for a blank text (Rails' blank?, docs/mastodon-deviations.md), else
// Rails' simple_format with no trimming. The note arrives stripped as Account#prepare_contents strips it
// (credentialChanges), so no paragraph is empty.
export function plainTextToHtml(text: string): string {
  if (railsBlank(text)) {
    return "";
  }
  return text
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/)
    .filter((paragraph) => paragraph !== "")
    .map((paragraph) => `<p>${escapeHtml(paragraph).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

export function htmlToPlainText(html: string): string {
  return html
    .replace(/^<p>|<\/p>$/g, "")
    .split("</p><p>")
    .join("\n\n")
    .replace(/<br>/g, "\n")
    .replace(/&(amp|lt|gt|quot|#39);/g, (entity) => UNESCAPES[entity] ?? entity);
}

import type { Status } from "./types";

// Mastodon OEmbedSerializer HTML markup for a local status embed iframe.

const STYLES = {
  blockquote:
    "background: #FCF8FF; border-radius: 8px; border: 1px solid #C9C4DA; margin: 0; max-width: 540px; min-width: 270px; overflow: hidden; padding: 0;",
  statusLink:
    "align-items: center; color: #1C1A25; display: flex; flex-direction: column; font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Oxygen, Ubuntu, Cantarell, 'Fira Sans', 'Droid Sans', 'Helvetica Neue', Roboto, sans-serif; font-size: 14px; justify-content: center; letter-spacing: 0.25px; line-height: 20px; padding: 24px; text-decoration: none;",
  divAccount: "color: #787588; margin-top: 16px;",
  divView: "font-weight: 500;",
};

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function embedHtml(status: Status, domain: string): string {
  const root = `https://${domain}/`;
  const path = `@${status.account.username}/${status.id}`;
  return [
    `<blockquote class="mastodon-embed" data-embed-url="${escapeHtml(`${root}${path}/embed`)}" style="${STYLES.blockquote}">`,
    `<a href="${escapeHtml(`${root}${path}`)}" target="_blank" style="${STYLES.statusLink}">`,
    `<div style="${STYLES.divAccount}">Post by @${escapeHtml(status.account.username)}@${escapeHtml(domain)}</div>`,
    `<div style="${STYLES.divView}">View on Kopje</div>`,
    "</a>",
    "</blockquote>",
    `<script data-allowed-prefixes="${escapeHtml(root)}" async src="${escapeHtml(`${root}assets/embed.js`)}"></script>`,
  ].join(" ");
}

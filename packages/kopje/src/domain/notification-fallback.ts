import { ACCOUNTS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { boundedHref } from "../platform/http-url";
import { DOMAIN_BYTES } from "../platform/identity-bounds";
import { byteCut, PROFILE_URL_LIMIT } from "../platform/stored-bounds";
import { escapeHtml } from "./plain-text";
import { actorUriSql, remoteAccountUrl, USERNAME_LIMIT, usernameSql } from "./profile-bounds";

// A notification's `fallback` (Mastodon 4.6's NotificationFallbackConcern, notification_fallback_concern.rb), with
// Mastodon's English texts (config/locales/en.yml:1877-1897 in v4.7.5). Departures: docs/mastodon-deviations.md,
// "Notification fallbacks". Streaming and Web Push carry none, as in Mastodon (notify_service.rb:269).

export const FALLBACK_TYPES = [
  "admin.report",
  "moderation_warning",
  "added_to_collection",
  "collection_update",
] as const;

export type NotificationFallback = { title: string; summary: string; description: null };

// RES-3; the origin it measures is within DOMAIN_BYTES by WEB-6.
export const FALLBACK_JSON_MAX = 28_521;

// needs_fallback?: Array#include? matches an element, String#include? a substring (supported_types sent as a scalar).
export function fallbackTypes(supported: string | readonly string[] | undefined): string[] {
  return supported === undefined ? [] : FALLBACK_TYPES.filter((type) => !supported.includes(type));
}

export function fallbackSet(types: readonly string[] | undefined): ReadonlySet<string> {
  const asked = new Set(Array.isArray(types) ? types : []);
  return new Set(FALLBACK_TYPES.filter((type) => asked.has(type)));
}

type AccountRow = {
  id: string;
  username: string;
  domain: string;
  local: 0 | 1;
  url: string | null;
  uri: string;
};

const REPORT_ACCOUNTS_SQL = `SELECT a.id, coalesce(${byteCut(usernameSql("a.username"), USERNAME_LIMIT)}, '') AS username,
	coalesce(${byteCut("a.domain", DOMAIN_BYTES)}, '') AS domain, a.domain IS NULL AS local,
	CASE WHEN typeof(a.url) = 'text' THEN a.url END AS url,
	CASE WHEN a.domain IS NOT NULL THEN ${actorUriSql("a.uri")} ELSE '' END AS uri
	FROM accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE a.id IN (?1, ?2)`;

// TagManager#url_for (HTML-3, RES-2); '' for none, as Mastodon's nil.
function fallbackHref(account: AccountRow, origin: string): string {
  const href =
    account.local === 1 ? boundedHref(`${origin}/@${account.username}`, PROFILE_URL_LIMIT) : remoteAccountUrl(account);
  return href ?? "";
}

// ActiveSupport's String#squish: each run of [[:space:]] (Onigmo: Unicode White_Space, U+0085 in, U+FEFF out, unlike
// JavaScript's \s) becomes one space.
export function linkToMention(href: string, username: string): string {
  const html = `<span class="h-card" translate="no"><a href="${escapeHtml(href)}" class="u-url mention">@<span>${escapeHtml(username)}</span></a></span>`;
  return html.replace(/\p{White_Space}+/gu, " ");
}

// notification_fallbacks.admin_report.title_html.
export function reportTitle(name: string, target: string): string {
  return `${name} reported ${target}`;
}

// notification_fallbacks.moderation_warning.title.
export const WARNING_TITLE = "You have received a moderation warning.";

// notification_fallbacks.added_to_collection.title_html and collection_update.title_html.
export const COLLECTION_TITLES: Readonly<Record<string, (name: string) => string>> = {
  added_to_collection: (name) => `${name} added you to a collection`,
  collection_update: (name) => `${name} updated a collection you are in`,
};

// notification_fallbacks.generic.summary_html and moderation_warning.summary_html.
export function fallbackSummary(origin: string): string {
  const host = new URL(origin).host;
  return `You're on an app that does not support the most recent version of Mastodon. <a href="${escapeHtml(`${origin}/`)}">Visit ${escapeHtml(host)}</a>.`;
}

export function notificationFallback(
  db: Db,
  type: string,
  input: { accountId: string; targetId: string | null; origin: string },
): NotificationFallback | undefined {
  const summary = fallbackSummary(input.origin);
  if (type === "moderation_warning") {
    return { title: WARNING_TITLE, summary, description: null };
  }
  const collectionTitle = COLLECTION_TITLES[type];
  if (collectionTitle !== undefined) {
    const owner = db.first<AccountRow>(REPORT_ACCOUNTS_SQL, input.accountId, input.accountId);
    return owner === undefined
      ? undefined
      : {
          title: collectionTitle(linkToMention(fallbackHref(owner, input.origin), owner.username)),
          summary,
          description: null,
        };
  }
  if (type !== "admin.report" || input.targetId === null) {
    return undefined;
  }
  const rows = db.all<AccountRow>(REPORT_ACCOUNTS_SQL, input.accountId, input.targetId);
  const sender = rows.find((row) => row.id === input.accountId);
  const target = rows.find((row) => row.id === input.targetId);
  if (sender === undefined || target === undefined) {
    return undefined;
  }
  const mention = (row: AccountRow) => linkToMention(fallbackHref(row, input.origin), row.username);
  const name = sender.local === 1 ? mention(sender) : escapeHtml(sender.domain);
  return { title: reportTitle(name, mention(target)), summary, description: null };
}

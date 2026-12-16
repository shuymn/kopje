import { type FilterContext, matchFilters, type StoredFilter } from "../core/filters";
import type { NotificationRecord, StatusRecord } from "../core/model";
import { pollOf } from "../core/poll";
import { remotePlainText } from "../security/html";
import { stateOf } from "./http";
import { presentNotification, presentStatus } from "./presenters";
import type { FilterResult, Notification, Status } from "./types";

// A viewer's filters, applied here in the Worker as statuses are presented: a status one of them matches says so in
// `filtered`, and is left out where a matching filter hides it.

// `context` is where the statuses are read; null applies every filter and hides nothing.
export type Screen = { viewerId: string | null; filters: readonly StoredFilter[]; context: FilterContext | null };

export async function screenFor(env: Env, viewerId: string | null, context: FilterContext | null): Promise<Screen> {
  return { viewerId, filters: viewerId === null ? [] : (await stateOf(env, viewerId)).filters, context };
}

export const isoOrNull = (time: number | null) => (time === null ? null : new Date(time).toISOString());

// What Mastodon matches keywords against: the warning, the text, each attachment's description and each choice of
// the poll.
function searchableText(status: StatusRecord): string {
  const text = status.is_local === 1 ? status.content_raw : remotePlainText(status.content_html);
  const descriptions = status.media.map((media) => media.description);
  const choices = pollOf(status)?.options.map((option) => option.title) ?? [];
  return [status.spoiler_text, text, ...descriptions, ...choices].join("\n\n");
}

// A boost is matched as its original; a status the viewer wrote is never filtered.
function resultsOf(record: StatusRecord, screen: Screen): FilterResult[] {
  const proper = record.reblog ?? record;
  if (screen.filters.length === 0 || proper.account_id === screen.viewerId) {
    return [];
  }
  const subject = { ids: [...new Set([record.id, proper.id])], text: searchableText(proper) };
  return matchFilters(screen.filters, screen.context, Date.now(), subject).map(({ filter, keywords, statusIds }) => ({
    filter: {
      id: filter.id,
      title: filter.title,
      context: filter.context,
      expires_at: isoOrNull(filter.expires_at),
      filter_action: filter.filter_action,
    },
    keyword_matches: keywords.length === 0 ? null : keywords,
    status_matches: statusIds.length === 0 ? null : statusIds,
  }));
}

// null when a filter hides the status in the screen's context.
export function screenedStatus(record: StatusRecord, domain: string, screen: Screen): Status | null {
  const status = presentStatus(record, domain, screen.viewerId);
  const filtered = resultsOf(record, screen);
  if (filtered.length === 0) {
    return status;
  }
  if (screen.context !== null && filtered.some((result) => result.filter.filter_action === "hide")) {
    return null;
  }
  return { ...status, filtered, reblog: status.reblog === null ? null : { ...status.reblog, filtered } };
}

// null when a filter hides the notification's status.
export function screenedNotification(record: NotificationRecord, domain: string, screen: Screen): Notification | null {
  const status = record.status === null ? null : screenedStatus(record.status, domain, screen);
  return record.status !== null && status === null ? null : presentNotification(record, domain, status);
}

import type { NotificationQuery, NotificationType, StatusRecord, StoredAccount } from "./model";

export const GROUPABLE_TYPES = ["favourite", "reblog", "follow"] as const;
export const DEFAULT_GROUPED_TYPES = ["favourite", "reblog"] as const;
export const SAMPLE_ACCOUNTS = 8;

type Keyed = { id: string; type: string; status_id: string | null };

export function groupKeyOf(notification: Keyed, groupedTypes: readonly string[]): string {
  if (groupedTypes.includes(notification.type)) {
    if (notification.type === "follow") {
      return "follow";
    }
    if (notification.status_id !== null) {
      return `${notification.type}-${notification.status_id}`;
    }
  }
  return `ungrouped-${notification.id}`;
}

export type GroupSelector = { id: string } | { type: "favourite" | "reblog" | "follow"; statusId: string | null };

const STATUS_KEY = /^(favourite|reblog|ungrouped)-([0-9]+)$/;

export function groupSelector(key: string): GroupSelector | null {
  if (key === "follow") {
    return { type: "follow", statusId: null };
  }
  const [, kind, id] = STATUS_KEY.exec(key) ?? [];
  if (kind === undefined || id === undefined) {
    return null;
  }
  return kind === "ungrouped" ? { id } : { type: kind as "favourite" | "reblog", statusId: id };
}

export type NotificationGroupQuery = NotificationQuery & { groupedTypes: string[] };

// `accounts` are newest first. `page` is null for a group read by its key rather than listed in a page.
export type NotificationGroupRecord = {
  key: string;
  type: NotificationType;
  count: number;
  mostRecentId: string;
  page: { minId: string; maxId: string; latestAt: number } | null;
  accounts: StoredAccount[];
  status: StatusRecord | null;
};

export type NotificationGroupPage = {
  groups: NotificationGroupRecord[];
  newest: string | null;
  oldest: string | null;
};

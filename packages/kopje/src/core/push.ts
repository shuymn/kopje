import type { NotificationType } from "./model";

export const PUSH_ALERT_TYPES = [
  "mention",
  "status",
  "reblog",
  "follow",
  "follow_request",
  "favourite",
  "poll",
  "update",
  "quote",
  "quoted_update",
  "admin.sign_up",
  "admin.report",
  "severed_relationships",
  "moderation_warning",
  "annual_report",
] as const;

export const PUSH_POLICIES = ["all", "followed", "follower", "none"] as const;

export type PushPolicy = (typeof PUSH_POLICIES)[number];

export type PushData = { alerts: Record<string, boolean>; policy: PushPolicy };

export type PushClientKeys = { p256dh: string; auth: string };

export type StoredPush = PushData & {
  id: string;
  endpoint: string;
  keys: PushClientKeys;
  standard: boolean;
  token_sealed: string;
};

export type PushAction =
  | { kind: "read"; tokenHash: string }
  | { kind: "create"; tokenHash: string; subscription: Omit<StoredPush, "id"> }
  | { kind: "update"; tokenHash: string; data: PushData }
  | { kind: "remove"; tokenHash: string; onlyId: string | null };

export type PushTarget = { tokenHash: string; subscription: StoredPush };

export type PushRelation = { recipientFollowsActor: boolean; actorFollowsRecipient: boolean };

export function pushWanted(subscription: PushData, type: NotificationType, relation: PushRelation): boolean {
  if (subscription.alerts[type] !== true) {
    return false;
  }
  switch (subscription.policy) {
    case "all":
      return true;
    case "followed":
      return relation.recipientFollowsActor;
    case "follower":
      return relation.actorFollowsRecipient;
    case "none":
      return false;
  }
}

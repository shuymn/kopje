import type { StatusRow } from "./model";

export const REPLIES_POLICIES = ["followed", "list", "none"] as const;
export type RepliesPolicy = (typeof REPLIES_POLICIES)[number];

export const MAX_LISTS = 50;

// member_ids_json names the list's members, each an account its owner follows.
export type ListRow = {
  id: string;
  account_id: string;
  title: string;
  replies_policy: RepliesPolicy;
  exclusive: number;
  member_ids_json: string;
  created_at: number;
};

export type ListFields = Pick<ListRow, "title" | "replies_policy" | "exclusive">;

// `read` answers the account's lists: every one, the one of `id`, or those that name `memberId`.
export type ListChange =
  | { kind: "read"; id: string | null; memberId: string | null }
  | { kind: "create"; fields: ListFields }
  | { kind: "update"; id: string; fields: Partial<ListFields> }
  | { kind: "delete"; id: string }
  | { kind: "add" | "remove"; id: string; memberIds: string[] };

export type ListAction = { accountId: string } & ListChange;

// "missing" for a list the account does not own, "unfollowed" for a member it does not follow, "limit" past MAX_LISTS.
export type ListRefusal = "missing" | "unfollowed" | "limit";

export function memberIds(list: Pick<ListRow, "member_ids_json">): string[] {
  return JSON.parse(list.member_ids_json) as string[];
}

// Whether a list's timeline shows a member's status: always unless it replies to another account than its author
// and the list's owner, then only to a member (`list`) or to an account the owner follows (`followed`).
export function listShows(
  list: ListRow,
  status: Pick<StatusRow, "account_id" | "in_reply_to_account_id">,
  ownerFollows: (accountId: string) => boolean,
): boolean {
  const target = status.in_reply_to_account_id;
  if (target === null || target === status.account_id || target === list.account_id) {
    return true;
  }
  if (list.replies_policy === "list") {
    return memberIds(list).includes(target);
  }
  return list.replies_policy === "followed" && ownerFollows(target);
}

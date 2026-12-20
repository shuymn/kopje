import { addressedIds } from "./stored";

// Single source of truth for post visibility and audience rules.

export type Visibility = "public" | "unlisted" | "private" | "direct";

export const API_VISIBILITIES: readonly Visibility[] = ["public", "unlisted", "private", "direct"];

export function isPubliclyReadable(visibility: Visibility): boolean {
  return visibility === "public" || visibility === "unlisted";
}

export function isDistributable(visibility: Visibility): boolean {
  return visibility === "public" || visibility === "unlisted";
}

export function requiresMention(visibility: Visibility): boolean {
  return visibility === "direct";
}

// Mastodon keeps a direct status out of its author's statuses_count.
export function countsAsPost(visibility: Visibility): boolean {
  return visibility !== "direct";
}

// The visibility a boost takes: its original's when that is followers-only, otherwise the one asked for. null for
// a direct original, which nobody boosts.
export function boostVisibility(original: Visibility, wanted: Visibility): Visibility | null {
  if (original === "direct") {
    return null;
  }
  return original === "private" || wanted === "direct" ? "private" : wanted;
}

// The visibility a quote takes: followers-only when the status it quotes is, otherwise the one asked for.
export function quoteVisibility(quoted: Visibility, wanted: Visibility): Visibility {
  return quoted === "private" && isDistributable(wanted) ? "private" : wanted;
}

type Addressed = { visibility: Visibility; account_id: string; mentions_json: string };

// Who may read a status: anyone a public or unlisted one, its author any of their own, an accepted follower a private
// one, and every account a direct one addressed, whether or not its text still names it. `viewerId` is null for an
// anonymous viewer.
export function canView(
  status: Addressed,
  viewerId: string | null,
  followsAuthor: () => boolean = () => false,
): boolean {
  if (isPubliclyReadable(status.visibility)) {
    return true;
  }
  if (viewerId === null) {
    return false;
  }
  if (viewerId === status.account_id) {
    return true;
  }
  if (!requiresMention(status.visibility)) {
    return followsAuthor();
  }
  return addressedIds(status.mentions_json).includes(viewerId);
}

// The visibilities of an account's statuses its profile lists for a viewer; a direct one is never listed there.
export function profileVisibilities(
  accountId: string,
  viewerId: string | null,
  followsAccount = false,
): readonly Visibility[] {
  return viewerId === accountId || followsAccount ? ["public", "unlisted", "private"] : ["public", "unlisted"];
}

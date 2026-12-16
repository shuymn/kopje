import type { ConversationRecord, FollowOutcome, PageBounds, StoredAccount } from "./model";
import type { FollowState } from "./reducers/follow";

// What a local account sets against other accounts and domains, and the conversations its direct statuses form, as
// CoreStore takes and answers them.

// How `id` stands to the viewer. `muting` is false once a timed mute ran out.
export type RelationLink = {
  id: string;
  following: FollowState | null;
  followedBy: FollowState | null;
  blocking: boolean;
  blockedBy: boolean;
  muting: boolean;
  mutingNotifications: boolean;
  muteExpiresAt: number | null;
  domainBlocking: boolean;
  endorsed: boolean;
  note: string;
};

// One change a local account makes. A mute runs until `expiresAt` (null: until it is lifted) and silences the muted
// account's notifications too when `notifications` is set. `domain` is a lowercase hostname.
export type RelationAction = { accountId: string } & (
  | { kind: "block" | "unblock" | "unmute" | "endorse" | "unendorse"; targetId: string }
  | { kind: "mute"; targetId: string; notifications: boolean; expiresAt: number | null }
  | { kind: "note"; targetId: string; note: string }
  | { kind: "block-domain" | "unblock-domain"; domain: string }
);

// "missing" for an account CoreStore does not hold, "self" for one set against itself, "unfollowed" for an
// endorsement of an account the endorser does not follow, and "limit" for a domain past the most an account blocks.
export type RelationRefusal = "missing" | "self" | "unfollowed" | "limit";

// The relation as it then stands (`target` and `link` are null for a domain), the follows the change ended, and the
// Block it made (`undo`: took back), all of which the other server is told of.
export type RelationOutcome = {
  account: StoredAccount;
  target: StoredAccount | null;
  link: RelationLink | null;
  follows: FollowOutcome[];
  block: { uri: string; undo: boolean } | null;
};

// `id` asks for that one conversation.
export type ConversationQuery = PageBounds & { accountId: string; id: string | null };

// Latest first. `newest` and `oldest` are the cursors of the page's two ends, null for an empty page.
export type ConversationPage = { conversations: ConversationRecord[]; newest: string | null; oldest: string | null };

// Marks a conversation read, or takes it off the account's list; its statuses stay.
export type ConversationAction = { kind: "read" | "delete"; accountId: string; id: string };

// The domains a local account blocks, in the order it blocked them; none for a remote account.
export function blockedDomains(account: Pick<StoredAccount, "domain_blocks_json">): string[] {
  return JSON.parse(account.domain_blocks_json ?? "[]") as string[];
}

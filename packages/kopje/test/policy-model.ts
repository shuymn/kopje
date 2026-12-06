import type { NotificationType } from "../src/domain/notifications";
import { threadOf, type World, type WorldStatus } from "./policy-world";

// The policy rules as docs/visibility.md states them, in TypeScript over a generated world (test/policy-world.ts),
// written from the documented rules, not from src/domain/audience.ts. Accounts and statuses are indices; a null viewer
// is anonymous.

export type Viewer = number | null;

// R23: what an outbound activity does to its audience.
export type OutboundKind = "content" | "retraction" | "other";

// Content: a Create, an Update of a status or an Announce; a retraction: a Delete or an Undo of anything.
export function outboundKindOf(activity: { type?: unknown; object?: unknown }): OutboundKind {
  const objectType =
    typeof activity.object === "object" && activity.object !== null
      ? (activity.object as { type?: unknown }).type
      : undefined;
  switch (activity.type) {
    case "Create":
    case "Announce":
      return "content";
    case "Update":
      return ["Person", "Service", "Group", "Application", "Organization"].includes(String(objectType))
        ? "other"
        : "content";
    case "Delete":
    case "Undo":
      return "retraction";
    default:
      return "other";
  }
}

// R16's reading of a Web Push subscription.
export type ModelSubscription = {
  recipient: number;
  alerts: readonly string[];
  policy: "all" | "followed" | "follower" | "none";
  tokenExpiresAt: string | null;
};

// Every notification type the server writes; the type below fails to compile when it misses one.
export const NOTIFICATION_TYPES = [
  "mention",
  "status",
  "reblog",
  "favourite",
  "follow",
  "follow_request",
  "update",
  "poll",
  "quote",
  "quoted_update",
  "admin.report",
  "moderation_warning",
  "added_to_collection",
  "collection_update",
] as const satisfies readonly NotificationType[];

// The collection a collection notification is about, by its owner; null for none.
export type ModelCollectionKey = { kind: "item" | "collection"; owner: number };
const EVERY_TYPE: Exclude<NotificationType, (typeof NOTIFICATION_TYPES)[number]> extends never ? true : false = true;
void EVERY_TYPE;

// Mastodon's AccountConversation.
export type ModelConversation = {
  owner: number;
  thread: string;
  participants: number[];
  statuses: number[];
  unread: boolean;
};

// VIS-12, a hashtag's history (Mastodon's TagSerializer#history).
export type HistoryUse = {
  received: number;
  published: number;
  public: boolean;
  original: boolean;
  available: boolean;
  author: number | string;
};

const DAY_MS = 86_400_000;

export function historyModel(uses: readonly HistoryUse[], now: number, rows: "full" | number): [number, number][] {
  const today = now - (now % DAY_MS);
  const range = uses.filter((use) => use.public && use.received >= today - 6 * DAY_MS);
  const counted = (rows === "full" ? range : range.slice(Math.max(range.length - rows, 0))).filter(
    (use) => use.original && use.available,
  );
  return Array.from({ length: 7 }, (_, ago) => {
    const start = today - ago * DAY_MS;
    const day = counted.filter((use) => use.published >= start && use.published < start + DAY_MS);
    return [day.length, new Set(day.map((use) => use.author)).size];
  });
}

export class PolicyModel {
  // `admin` is the OAuth admin (R37), the only recipient shown an admin.report; null for none.
  constructor(
    readonly world: World,
    readonly admin: number | null = null,
  ) {}

  private account(x: number) {
    const account = this.world.accounts[x];
    if (account === undefined) {
      throw new Error(`no account ${x}`);
    }
    return account;
  }

  status(s: number): WorldStatus {
    const status = this.world.statuses[s];
    if (status === undefined) {
      throw new Error(`no status ${s}`);
    }
    return status;
  }

  // R1, R38.
  available(x: number): boolean {
    const account = this.account(x);
    return !account.suspended && !(!account.local && (account.deleting || this.domainCovered(x)));
  }

  // Account#moved?: a world's move always names a stored account within DOMAIN_BYTES.
  moved(x: number): boolean {
    return this.world.moves.some((m) => m.from === x);
  }

  // R1's account reads.
  accountFound(x: number): boolean {
    const account = this.account(x);
    return account.local || !account.deleting;
  }

  // R1: relationships list a found account, and without with_suspended only an available one.
  relationshipListed(x: number, withSuspended: boolean): boolean {
    return this.accountFound(x) && (withSuspended || this.available(x));
  }

  // R38: the longest matching block rules (Mastodon's DomainBlock.rule_for); a child noop exempts its subdomains.
  covered(domain: string): boolean {
    const rule = this.world.instanceBlocks
      .filter((b) => domain === b.domain || domain.endsWith(`.${b.domain}`))
      .toSorted((a, b) => b.domain.length - a.domain.length)[0];
    return rule?.severity === "suspend";
  }

  // R38.
  domainCovered(x: number): boolean {
    const account = this.account(x);
    const host = new URL(account.uri).hostname.replace(/\.+$/, "");
    return !account.local && (this.covered((account.domain ?? "").replace(/\.+$/, "")) || this.covered(host));
  }

  // VIS-30, the public block list (docs/visibility.md, "Instance domain blocks").
  publicDomainBlocks(
    viewer: Viewer,
    list: string | null,
    rationale: string | null,
  ): "refused" | "hidden" | { domain: string; comment: boolean }[] {
    if (viewer !== null && this.account(viewer).suspended) {
      return "refused";
    }
    const shown = (setting: string | null) => setting === "all" || (setting === "users" && viewer !== null);
    if (!shown(list)) {
      return "hidden";
    }
    return this.world.instanceBlocks
      .filter((b) => b.severity === "suspend")
      .map((b) => b.domain)
      .toSorted()
      .map((domain) => ({ domain, comment: shown(rationale) }));
  }

  // Local accounts live nowhere a domain block can name.
  inDomain(x: number, domain: string): boolean {
    const account = this.account(x);
    // The host of the actor id, lowercased, without a port or its trailing dots.
    const host = new URL(account.uri).hostname.replace(/\.+$/, "");
    return !account.local && (account.domain === domain || host === domain);
  }

  blocks(owner: Viewer, x: Viewer): boolean {
    return owner !== null && x !== null && this.world.blocks.some((b) => b.from === owner && b.to === x);
  }

  domainBlocks(owner: Viewer, x: number): boolean {
    return owner !== null && this.world.domainBlocks.some((d) => d.owner === owner && this.inDomain(x, d.domain));
  }

  blocked(owner: Viewer, x: number): boolean {
    return this.blocks(owner, x) || this.domainBlocks(owner, x);
  }

  // `notifications` asks for a mute that also hides notifications.
  mutes(owner: Viewer, x: number, notifications = false): boolean {
    return this.world.mutes.some(
      (m) =>
        m.from === owner &&
        m.to === x &&
        (m.expiresAt === null || m.expiresAt > this.world.now) &&
        (!notifications || m.hideNotifications),
    );
  }

  // R7.
  filteredFor(x: number, viewer: Viewer): boolean {
    return (
      viewer !== null &&
      x !== viewer &&
      (this.blocks(viewer, x) || this.mutes(viewer, x) || this.domainBlocks(viewer, x))
    );
  }

  // R12.
  listedFor(x: number, viewer: Viewer): boolean {
    return this.available(x) && !this.filteredFor(x, viewer) && !this.blocks(x, viewer);
  }

  // R13.
  followListsShown(owner: number, viewer: Viewer): boolean {
    const account = this.account(owner);
    return this.available(owner) && (owner === viewer || (!account.hidesCollections && !this.blocks(owner, viewer)));
  }

  // R13.
  followListed(x: number, owner: number, viewer: Viewer): boolean {
    return (
      viewer === null ||
      viewer === owner ||
      !(this.blocks(viewer, x) || this.blocks(x, viewer) || this.mutes(viewer, x))
    );
  }

  // R39 (docs/visibility.md, "Suggestions"); no follower count is stored in a world, so each is 0.
  suggestions(
    viewer: number,
    discoverable: (x: number) => boolean,
    windows: { sources: number; edgesPerSource: number; edges: number; kept: number },
  ): number[] {
    const newest = (from: number, count: number) =>
      this.world.follows
        .filter((f) => f.from === from && f.accepted)
        .slice(-count)
        .toReversed()
        .map((f) => f.to);
    const counted = newest(viewer, windows.sources)
      .filter((source) => this.followListsShown(source, viewer))
      .flatMap((source) => newest(source, windows.edgesPerSource))
      .slice(0, windows.edges);
    const candidate = (x: number) =>
      x !== viewer &&
      discoverable(x) &&
      !this.moved(x) &&
      // A move being resolved (accounts.move_pending), which only R39 reads among the world's rules: the follow API
      // holds such a follow apart from R21 (test/account-moved.test.ts).
      !this.world.pending.includes(x) &&
      !this.world.follows.some((f) => f.from === viewer && f.to === x) &&
      !this.world.dismissals.some((d) => d.owner === viewer && d.target === x) &&
      this.listedFor(x, viewer);
    const frequency = new Map<number, number>();
    for (const x of counted.filter(candidate)) {
      frequency.set(x, (frequency.get(x) ?? 0) + 1);
    }
    return [...frequency]
      .toSorted(([a, fa], [b, fb]) => fb - fa || b - a)
      .slice(0, windows.kept)
      .map(([x]) => x);
  }

  // R28.
  endorsementsShown(owner: number): boolean {
    return this.available(owner);
  }

  // R28.
  endorsementListed(x: number): boolean {
    return this.available(x);
  }

  // R14: search resolution reads no move.
  findableBy(x: number, viewer: Viewer): boolean {
    return this.available(x) && !this.domainBlocks(viewer, x);
  }

  // R14 for account search's own results (accountSearchListedSql).
  searchListed(x: number, viewer: Viewer, exact: boolean): boolean {
    return this.findableBy(x, viewer) && (exact || !this.moved(x));
  }

  // R12's directory entries (the partial indexes of 0126_directory_unmoved).
  directoryEntry(x: number, discoverable: (x: number) => boolean): boolean {
    return discoverable(x) && !this.moved(x);
  }

  // R17.
  mentionableBy(x: number, author: number): boolean {
    return this.available(x) && !this.blocked(author, x);
  }

  // R21.
  followableBy(x: number, viewer: number): boolean {
    return this.available(x) && x !== viewer && !this.moved(x) && !this.blocks(x, viewer) && !this.blocked(viewer, x);
  }

  private follows(from: Viewer, to: number): boolean {
    return this.world.follows.some((f) => f.from === from && f.to === to && f.accepted);
  }

  private mentioned(s: number, x: Viewer): boolean {
    return this.status(s).mentions.some((m) => m.account === x);
  }

  // R2.
  visible(s: number, viewer: Viewer): boolean {
    const { author, visibility, withdrawn } = this.status(s);
    if (!this.available(author) || withdrawn === true) {
      return false;
    }
    if (author === viewer) {
      return true;
    }
    if (this.blocks(author, viewer)) {
      return false;
    }
    switch (visibility) {
      case "public":
      case "unlisted":
        return viewer === null || !this.domainBlocks(author, viewer);
      case "private":
        return this.follows(viewer, author) || this.mentioned(s, viewer);
      case "direct":
      case "limited":
        return this.mentioned(s, viewer);
    }
  }

  // R3.
  viewable(s: number, viewer: Viewer): boolean {
    const { reblogOf } = this.status(s);
    return this.visible(s, viewer) && (reblogOf === null || this.visible(reblogOf, viewer));
  }

  // R11 with exclude_direct: Mastodon's list_eligible visibilities, public, unlisted and private (listEligibleSql).
  listEligible(s: number): boolean {
    const { visibility } = this.status(s);
    return visibility === "public" || visibility === "unlisted" || visibility === "private";
  }

  // R8.
  listable(s: number, viewer: Viewer): boolean {
    const { author, reblogOf } = this.status(s);
    return (
      this.viewable(s, viewer) &&
      !this.filteredFor(author, viewer) &&
      (reblogOf === null || !this.filteredFor(this.status(reblogOf).author, viewer))
    );
  }

  // R9.
  homeFilter(s: number, viewer: Viewer): boolean {
    const { author, reblogOf } = this.status(s);
    if (!this.listable(s, viewer)) {
      return false;
    }
    if (author === viewer) {
      return true;
    }
    const mentions = [...this.status(s).mentions, ...(reblogOf === null ? [] : this.status(reblogOf).mentions)];
    return !mentions.some((m) => !m.silent && (this.blocks(viewer, m.account) || this.mutes(viewer, m.account)));
  }

  // R34 (remoteReportStatusIds).
  remoteReportable(s: number, target: number, domain: string): boolean {
    const { author, visibility, reblogOf, mentions, withdrawn } = this.status(s);
    if (author !== target || reblogOf !== null || withdrawn === true || !this.available(author)) {
      return false;
    }
    const onDomain = (x: number) => this.account(x).domain === domain;
    return (
      visibility === "public" ||
      visibility === "unlisted" ||
      (visibility === "private" && this.world.follows.some((f) => f.to === target && f.accepted && onDomain(f.from))) ||
      mentions.some((m) => onDomain(m.account))
    );
  }

  // R41 (Trends::Statuses#eligible?), over a world with no content warning, sensitivity, future date or language.
  trendable(s: number, discoverable: (x: number) => boolean): boolean {
    const status = this.status(s);
    const plain = (x: number) => this.available(x) && discoverable(x);
    if (
      status.visibility !== "public" ||
      status.reblogOf !== null ||
      status.replyTo !== null ||
      status.replyToUnknown ||
      !plain(status.author)
    ) {
      return false;
    }
    const quote = this.world.quotes.find((q) => q.status === s);
    if (quote === undefined) {
      return true;
    }
    if ((quote.state !== "accepted" && quote.legacy) || quote.quoted === null) {
      return false;
    }
    const quoted = this.status(quote.quoted);
    return quoted.visibility === "public" && plain(quoted.author);
  }

  // R43 (docs/mastodon-deviations.md, "Link previews").
  cardEligible(s: number): boolean {
    const status = this.status(s);
    return (
      status.reblogOf === null &&
      (status.visibility === "public" || status.visibility === "unlisted") &&
      this.available(status.author) &&
      !this.world.quotes.some((q) => q.status === s)
    );
  }

  // R44.
  reportCounted(s: number, owner: number): boolean {
    const { author, withdrawn } = this.status(s);
    return author === owner && withdrawn !== true;
  }

  // R45.
  collectionFound(owner: number): boolean {
    return this.available(owner);
  }

  // R45.
  collectionShown(owner: number, viewer: Viewer): boolean {
    return this.collectionFound(owner) && (viewer === null || !this.blocked(owner, viewer));
  }

  // R45.
  collectionListed(owner: number, discoverable: boolean, viewer: Viewer): boolean {
    return this.collectionShown(owner, viewer) && (discoverable || viewer === owner);
  }

  // R45: item state 0 pending, 1 accepted, 2 rejected, 3 revoked.
  collectionItemShown(owner: number, member: number | null, state: number, viewer: Viewer, listed: boolean): boolean {
    return (
      member !== null &&
      this.available(member) &&
      (state === 1 || (state === 0 && viewer === owner)) &&
      (this.account(owner).local || listed || viewer === member) &&
      !this.blocks(viewer, member)
    );
  }

  // R45 (feature_approval.current_user), in Mastodon's policy order; `policy` is the stored canFeature bitmap.
  featureApproval(
    x: number,
    viewer: Viewer,
    discoverable: (x: number) => boolean,
    locked: (x: number) => boolean,
    policy: (x: number) => number,
  ): "automatic" | "manual" | "unknown" | "missing" | "denied" {
    if (viewer === null || !this.available(x) || this.blocks(x, viewer) || this.blocks(viewer, x)) {
      return "denied";
    }
    if (!this.account(x).local) {
      const bitmap = policy(x);
      const halves = { automatic: bitmap >>> 16, manual: bitmap & 0xffff };
      const allows = (half: number) =>
        (half & 2) !== 0 ||
        ((half & 4) !== 0 && this.follows(viewer, x)) ||
        ((half & 8) !== 0 && this.follows(x, viewer));
      if (bitmap === 0) {
        return "missing";
      }
      if (allows(halves.automatic)) {
        return "automatic";
      }
      if (allows(halves.manual)) {
        return "manual";
      }
      return ((halves.automatic | halves.manual) & 1) !== 0 ? "unknown" : "denied";
    }
    if (!discoverable(x)) {
      return "denied";
    }
    return locked(x) && x !== viewer && !this.follows(viewer, x) ? "denied" : "automatic";
  }

  // R45.
  mayFeature(
    owner: number,
    member: number,
    discoverable: (x: number) => boolean,
    locked: (x: number) => boolean,
    policy: (x: number) => number,
  ): boolean {
    return ["automatic", "manual"].includes(this.featureApproval(member, owner, discoverable, locked, policy));
  }

  // R45.
  inCollections(owner: number, member: number | null, viewer: Viewer): boolean {
    return member !== null && member === viewer && this.collectionFound(owner);
  }

  // R41's list (StatusTrend.allowed, trendingStatuses).
  trending(
    rows: readonly { status: number; score: number }[],
    reviews: { status: ReadonlyMap<number, boolean>; account: ReadonlyMap<number, boolean>; byDefault: boolean },
    discoverable: (x: number) => boolean,
    viewer: Viewer,
  ): number[] {
    const top = new Map<number, number>();
    for (const row of rows) {
      const author = this.status(row.status).author;
      top.set(author, Math.max(top.get(author) ?? -Infinity, row.score));
    }
    return rows
      .filter((row) => {
        const author = this.status(row.status).author;
        const allowed = reviews.status.get(row.status) ?? reviews.account.get(author) ?? reviews.byDefault;
        return row.score === top.get(author) && allowed && this.trendable(row.status, discoverable);
      })
      .toSorted((a, b) => b.score - a.score || b.status - a.status)
      .slice(0, 200)
      .map((row) => row.status)
      .filter((s) => this.listable(s, viewer));
  }

  // R41's link list (trendingLinks).
  trendingLinks(
    links: readonly { url: string; score: number }[],
    copies: ReadonlyMap<number, string>,
    allowed: ReadonlySet<string>,
  ): { url: string; copy: number }[] {
    return links
      .filter((link) => link.score >= 1 && allowed.has(link.url))
      .toSorted((a, b) => b.score - a.score || (a.url < b.url ? -1 : a.url > b.url ? 1 : 0))
      .slice(0, 200)
      .flatMap((link) => {
        const copy = this.publicCopies(link.url, copies)
          .slice(0, 8)
          .find((s) => this.linkCounted(s));
        return copy === undefined ? [] : [{ url: link.url, copy }];
      });
  }

  // VIS-12: a link's history (linkHistory).
  linkHistory(
    url: string,
    copies: ReadonlyMap<number, string>,
    day: (s: number) => string,
  ): Map<string, { uses: number; accounts: Set<number> }> {
    const originals = this.publicCopies(url, copies).slice(0, 200);
    const boosts = originals
      .flatMap((o) =>
        this.world.statuses
          .flatMap((b, i) => (b.reblogOf === o && b.visibility === "public" ? [i] : []))
          .toSorted((a, b) => b - a)
          .slice(0, 20),
      )
      .toSorted((a, b) => b - a)
      .slice(0, 200);
    const days = new Map<string, { uses: number; accounts: Set<number> }>();
    const count = (s: number) => {
      const entry = days.get(day(s)) ?? { uses: 0, accounts: new Set<number>() };
      entry.uses++;
      entry.accounts.add(this.status(s).author);
      days.set(day(s), entry);
    };
    for (const o of originals.filter((o) => this.linkCounted(o))) {
      count(o);
    }
    for (const b of boosts.filter(
      (b) => this.available(this.status(b).author) && this.linkCounted(this.status(b).reblogOf!),
    )) {
      count(b);
    }
    return days;
  }

  // R8 on the link timeline (Mastodon's LinkFeed).
  linkTimeline(
    url: string,
    copies: ReadonlyMap<number, string>,
    discoverable: (x: number) => boolean,
    viewer: Viewer,
  ): number[] {
    return this.publicCopies(url, copies).filter((s) => {
      const { visibility, reblogOf, author } = this.status(s);
      return (
        visibility === "public" &&
        reblogOf === null &&
        discoverable(author) &&
        !this.moved(author) &&
        this.listable(s, viewer)
      );
    });
  }

  private publicCopies(url: string, copies: ReadonlyMap<number, string>): number[] {
    return [...copies.entries()].flatMap(([s, u]) => (u === url ? [s] : [])).toSorted((a, b) => b - a);
  }

  private linkCounted(s: number): boolean {
    const status = this.status(s);
    return status.visibility === "public" && status.reblogOf === null && this.available(status.author);
  }

  isReply(s: number): boolean {
    const { replyTo, replyToUnknown } = this.status(s);
    return replyTo !== null || replyToUnknown;
  }

  // The parent's author, except that an author continuing their own reply keeps talking to that reply's partner.
  partner(s: number): number | null {
    const { author, replyTo } = this.status(s);
    if (replyTo === null) {
      return null;
    }
    const parent = this.status(replyTo);
    return parent.author === author && this.isReply(replyTo) ? this.partner(replyTo) : parent.author;
  }

  // VIS-4: a status page's thread as an anonymous viewer reads it.
  threadAncestors(s: number, limit = 40): number[] {
    const up: number[] = [];
    for (let p = this.status(s).replyTo; p !== null && up.length < limit; p = this.status(p).replyTo) {
      up.push(p);
    }
    return up.filter((x) => this.listable(x, null)).toReversed();
  }

  threadReplies(s: number): number[] {
    return this.world.statuses.flatMap((status, x) =>
      status.replyTo === s &&
      (status.visibility === "public" || status.visibility === "unlisted") &&
      this.listable(x, null)
        ? [x]
        : [],
    );
  }

  // VIS-4, VIS-6: a status page's Boosts tab.
  threadBoosters(s: number): number[] {
    return this.world.statuses
      .flatMap((b, x) =>
        b.reblogOf === s &&
        (b.visibility === "public" || b.visibility === "unlisted") &&
        b.withdrawn !== true &&
        this.listedFor(b.author, null)
          ? [x]
          : [],
      )
      .toReversed()
      .map((x) => this.status(x).author);
  }

  // VIS-27, VIS-28: its Quotes tab.
  threadQuotes(s: number): number[] {
    return this.world.quotes
      .flatMap((q) => {
        const { visibility } = this.status(q.status);
        return q.quoted === s &&
          q.state === "accepted" &&
          (visibility === "public" || visibility === "unlisted") &&
          this.listable(q.status, null)
          ? [q.status]
          : [];
      })
      .toSorted((a, b) => b - a);
  }

  // Whether the list `l` holds the account x (as a member of any kind: the owner, active or pending).
  listMember(l: number, x: number | null): boolean {
    return x !== null && (this.world.lists[l]?.members.includes(x) ?? false);
  }

  exclusiveMember(viewer: number, x: number): boolean {
    return this.world.lists.some((list, l) => list.owner === viewer && list.exclusive && this.listMember(l, x));
  }

  // R9, by a followed hashtag (FanOutOnWriteService#deliver_to_hashtag_followers!, FeedManager#filter_from_tags?).
  byFollowedTag(s: number, viewer: number): boolean {
    const { author, visibility, reblogOf, tagged, mentions, withdrawn } = this.status(s);
    return (
      this.world.tagFollowers.includes(viewer) &&
      tagged &&
      visibility === "public" &&
      reblogOf === null &&
      withdrawn !== true &&
      this.available(author) &&
      (author === viewer ||
        (!this.blocks(viewer, author) &&
          !this.mutes(viewer, author) &&
          !this.domainBlocks(viewer, author) &&
          !this.blocks(author, viewer) &&
          !mentions.some((m) => !m.silent && (this.blocks(viewer, m.account) || this.mutes(viewer, m.account)))))
    );
  }

  // VIS-12: the world's hashtag history (historyModel).
  tagHistory(
    times: (s: number) => { received: number; published: number },
    now: number,
    rows: "full" | number,
  ): [number, number][] {
    const uses = this.world.statuses.flatMap((status, s) =>
      status.tagged
        ? [
            {
              ...times(s),
              public: status.visibility === "public",
              original: status.reblogOf === null,
              // R2 with no viewer: a withdrawn status is seen by nobody.
              available: this.available(status.author) && status.withdrawn !== true,
              author: status.author,
            },
          ]
        : [],
    );
    return historyModel(uses, now, rows);
  }

  // R9, home as a whole (the world's statuses have no language, so a follow's languages filter nothing).
  home(s: number, viewer: number): boolean {
    return this.homeByFollow(s, viewer) || this.byFollowedTag(s, viewer);
  }

  // R9 without the followed hashtags.
  homeByFollow(s: number, viewer: number): boolean {
    const { author, visibility, reblogOf } = this.status(s);
    if (author !== viewer) {
      const follow = this.world.follows.find((f) => f.from === viewer && f.to === author && f.accepted);
      if (
        follow === undefined ||
        this.exclusiveMember(viewer, author) ||
        ((visibility === "direct" || visibility === "limited") && !this.mentioned(s, viewer))
      ) {
        return false;
      }
      if (reblogOf !== null && !follow.showReblogs) {
        return false;
      }
      const partner = this.partner(s);
      if (
        this.isReply(s) &&
        (partner === null || (partner !== author && partner !== viewer && !this.follows(viewer, partner)))
      ) {
        return false;
      }
    }
    return this.homeFilter(s, viewer);
  }

  // A list's timeline with its replies_policy; exclusive changes nothing here.
  listTimeline(l: number, s: number): boolean {
    const list = this.world.lists[l];
    if (list === undefined) {
      return false;
    }
    const { owner, repliesPolicy } = list;
    const { author, visibility, reblogOf } = this.status(s);
    if (
      !this.listMember(l, author) ||
      (visibility !== "public" && visibility !== "unlisted" && visibility !== "private")
    ) {
      return false;
    }
    if (author !== owner) {
      const follow = this.world.follows.find((f) => f.from === owner && f.to === author && f.accepted);
      if (follow === undefined || (reblogOf !== null && !follow.showReblogs)) {
        return false;
      }
    }
    if (this.isReply(s)) {
      const partner = this.partner(s);
      const passes =
        (partner !== null && (partner === author || partner === owner)) ||
        (repliesPolicy === "followed" && (author === owner || (partner !== null && this.follows(owner, partner)))) ||
        (repliesPolicy === "list" && this.listMember(l, partner));
      if (!passes) {
        return false;
      }
    }
    return this.homeFilter(s, owner);
  }

  // Mastodon's conversation_id, which a reply takes from its parent.
  thread(s: number): string {
    this.status(s);
    return threadOf(this.world.statuses, s);
  }

  // R31.
  conversationMuted(r: number, s: number): boolean {
    const thread = this.thread(s);
    return this.world.conversationMutes.some((m) => m.account === r && m.thread === thread);
  }

  // R35: what the viewer is shown of the quote by s, or null.
  quote(s: number, viewer: Viewer, source = false): { state: string; quoted: number | null } | null {
    this.status(s);
    const q = this.world.quotes.find((quote) => quote.status === s);
    if (q === undefined || (q.legacy && q.state !== "accepted")) {
      return null;
    }
    const quoted = q.quoted === null || this.status(q.quoted).withdrawn === true ? null : q.quoted;
    if (q.state !== "accepted" || quoted === null) {
      return {
        state: q.state === "accepted" ? "deleted" : q.state,
        quoted: source && quoted !== null && this.visible(quoted, viewer) ? quoted : null,
      };
    }
    const author = this.status(quoted).author;
    const state =
      author === viewer
        ? "accepted"
        : !this.visible(quoted, viewer)
          ? "unauthorized"
          : viewer !== null && this.domainBlocks(viewer, author)
            ? "blocked_domain"
            : viewer !== null && this.blocks(viewer, author)
              ? "blocked_account"
              : viewer !== null && this.mutes(viewer, author)
                ? "muted_account"
                : "accepted";
    return { state, quoted: state === "unauthorized" ? null : quoted };
  }

  // R36, the policy part, by the quote policy's flags alone.
  quotePolicy(s: number, quoter: Viewer): "automatic" | "manual" | "unknown" | "denied" {
    const { author, quotePolicy = 0 } = this.status(s);
    if (quoter === null) {
      return "denied";
    }
    const halves = { automatic: quotePolicy >> 16, manual: quotePolicy & 0xffff };
    const allows = (half: number) =>
      (half & 2) !== 0 ||
      ((half & 4) !== 0 && this.follows(quoter, author)) ||
      ((half & 8) !== 0 && this.follows(author, quoter));
    if (allows(halves.automatic)) {
      return "automatic";
    }
    if (allows(halves.manual)) {
      return "manual";
    }
    return ((halves.automatic | halves.manual) & 1) !== 0 ? "unknown" : "denied";
  }

  // R15 as notify writes a notification.
  notified(
    r: number,
    type: NotificationType,
    from: number,
    s: number | null,
    warned: number | null = null,
    collection: ModelCollectionKey | null = null,
  ): boolean {
    return (s === null || !this.conversationMuted(r, s)) && this.shown(r, type, from, s, warned, collection);
  }

  // R15's policy part (NotifyService::FilterCondition) for Mastodon's default policy and no permission, as every
  // recipient of a generated world has (test/notification-policy.test.ts checks the other choices).
  filtered(r: number, type: NotificationType, from: number, s: number | null): boolean {
    if (type !== "mention" || s === null || this.follows(r, from) || this.status(s).visibility !== "direct") {
      return false;
    }
    let parent = this.status(s).replyTo;
    for (let depth = 0; parent !== null && depth <= 100; depth++) {
      const status = this.status(parent);
      const mentionsSender = status.mentions.some((m) => m.account === from && !m.silent);
      if (mentionsSender && (depth === 0 || status.author === r)) {
        return !(status.author === r && status.visibility === "direct");
      }
      parent = status.replyTo;
    }
    return true;
  }

  // AccountConversation.participants_from_status.
  participants(s: number, owner: number): number[] {
    const { author, mentions } = this.status(s);
    const all = new Set([author, ...mentions.filter((m) => !m.silent).map((m) => m.account)]);
    all.delete(owner);
    return [...all].toSorted((a, b) => a - b);
  }

  // The conversations of the world's direct statuses, as Mastodon's migration of them makes them.
  conversations(notified: (r: number, s: number) => boolean): ModelConversation[] {
    const found = new Map<string, ModelConversation>();
    this.world.statuses.forEach((status, s) => {
      if (status.visibility !== "direct" || status.reblogOf !== null) {
        return;
      }
      const owners = this.world.accounts.flatMap((account, x) =>
        account.local && (x === status.author || notified(x, s)) ? [x] : [],
      );
      for (const owner of owners) {
        const participants = this.participants(s, owner);
        const thread = this.thread(s);
        const key = JSON.stringify([owner, thread, participants]);
        const conversation = found.get(key) ?? { owner, thread, participants, statuses: [], unread: false };
        conversation.statuses.push(s);
        conversation.unread = status.author !== owner;
        found.set(key, conversation);
      }
    });
    return [...found.values()];
  }

  private silences(r: number, x: number): boolean {
    return this.blocks(r, x) || this.mutes(r, x, true);
  }

  // R15 (R37 for admin.report, R42 for moderation_warning, R45 for collection notifications).
  shown(
    r: number,
    type: NotificationType,
    from: number,
    s: number | null,
    warned: number | null = null,
    collection: ModelCollectionKey | null = null,
  ): boolean {
    if (
      (from === r && type !== "poll" && type !== "moderation_warning") ||
      !this.available(from) ||
      this.silences(r, from) ||
      this.blocks(from, r) ||
      this.domainBlocks(r, from)
    ) {
      return false;
    }
    if (s !== null && !this.viewable(s, r)) {
      return false;
    }
    switch (type) {
      case "reblog":
        return (
          s !== null &&
          this.world.statuses.some((boost, b) => boost.author === from && boost.reblogOf === s && this.visible(b, r))
        );
      case "mention": {
        if (s === null) {
          return true;
        }
        const status = this.status(s);
        const partner = this.partner(s);
        return (
          !status.mentions.some((m) => !m.silent && this.silences(r, m.account)) &&
          !(partner !== null && this.silences(r, partner))
        );
      }
      case "status":
        return s !== null && (!this.isReply(s) || this.partner(s) === this.status(s).author) && this.homeFilter(s, r);
      case "quoted_update": {
        const q = s === null ? undefined : this.world.quotes.find((quote) => quote.status === s);
        return q !== undefined && q.state === "accepted" && q.quoted !== null && this.viewable(q.quoted, r);
      }
      case "admin.report":
        return r === this.admin;
      case "moderation_warning":
        return from === r && warned === r;
      case "added_to_collection":
      case "collection_update":
        return (
          collection !== null &&
          collection.kind === (type === "added_to_collection" ? "item" : "collection") &&
          collection.owner === from &&
          this.collectionShown(collection.owner, r)
        );
      default:
        return true;
    }
  }

  // R16.
  pushed(
    sub: ModelSubscription,
    type: NotificationType,
    from: number,
    s: number | null,
    collection: ModelCollectionKey | null = null,
  ): boolean {
    const r = sub.recipient;
    const policy =
      sub.policy === "all" ||
      (sub.policy === "followed" && this.follows(r, from)) ||
      (sub.policy === "follower" && this.follows(from, r));
    return (
      this.account(r).local &&
      this.available(r) &&
      this.shown(r, type, from, s, null, collection) &&
      !this.filtered(r, type, from, s) &&
      (sub.tokenExpiresAt === null || sub.tokenExpiresAt > this.world.now) &&
      sub.alerts.includes(type) &&
      policy
    );
  }

  // The audience of an activity about the local status s (Mastodon's StatusReachFinder; audience.ts reachQuoters).
  statusAudience(s: number): { followers: boolean; accounts: number[] } {
    const status = this.status(s);
    const distributable = status.visibility === "public" || status.visibility === "unlisted";
    const remoteAuthor = (x: number) => (this.account(this.status(x).author).local ? [] : [this.status(x).author]);
    const reached = distributable
      ? [
          ...this.world.statuses.flatMap((b, x) => (b.reblogOf === s ? remoteAuthor(x) : [])),
          ...(status.replyTo === null ? [] : remoteAuthor(status.replyTo)),
          ...this.world.quotes.flatMap((q) => (q.quoted === s && q.state === "accepted" ? remoteAuthor(q.status) : [])),
        ]
      : [];
    return {
      followers: status.visibility !== "direct" && status.visibility !== "limited",
      accounts: [...new Set([...status.mentions.map((m) => m.account), ...reached])],
    };
  }

  // R22.
  names(kind: OutboundKind, signer: number, x: number): boolean {
    return kind !== "content" || !this.blocked(signer, x);
  }

  // VIS-3 (Mastodon's Status#sign?); its copies still go to its unsigned addressing (VIS-2's exception).
  signsDelete(s: number): boolean {
    const { visibility } = this.status(s);
    return visibility === "public" || visibility === "unlisted";
  }

  // VIS-30, the send-time check (deliveries.ts sendRefused); the model does not know a purged account.
  sends(
    signer: number,
    retracts: boolean,
    recipients: readonly number[] | "many" | null,
    ownSuspension = false,
    boosted: number | "missing" | null = null,
    hosts: { inbox: string; domains: readonly string[] | null } | null = null,
  ): boolean {
    if (retracts) {
      return true;
    }
    if (
      (!this.available(signer) && !ownSuspension) ||
      boosted === "missing" ||
      (boosted !== null && !this.available(boosted))
    ) {
      return false;
    }
    if (
      hosts !== null &&
      (this.covered(new URL(hosts.inbox).hostname.replace(/\.+$/, "")) ||
        (hosts.domains !== null && hosts.domains.length > 0 && hosts.domains.every((d) => this.covered(d))))
    ) {
      return false;
    }
    return recipients === null || recipients === "many" || recipients.some((x) => this.available(x));
  }

  // R23; a retraction also reaches every inbox that received what it withdraws (the caller's).
  reaches(
    kind: OutboundKind,
    signer: number,
    audience: { followers: boolean; accounts: readonly number[] },
  ): { followers: number[]; accounts: number[] } {
    const remote = (x: number) => !this.account(x).local;
    return {
      followers: audience.followers
        ? this.world.accounts.flatMap((_, f) =>
            remote(f) &&
            this.follows(f, signer) &&
            !(kind === "content" && (!this.available(f) || this.domainBlocks(signer, f)))
              ? [f]
              : [],
          )
        : [],
      accounts: audience.accounts.filter(
        (x) => remote(x) && this.names(kind, signer, x) && (kind !== "content" || this.available(x)),
      ),
    };
  }
}

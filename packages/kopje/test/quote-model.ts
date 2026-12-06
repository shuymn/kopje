// Reference models for test/quote-lifecycle.test.ts, between one local account L and one Mastodon account R:
// - QuotePolicy: Kopje's documented rules (R35, R36, VIS-28, ID-6, ID-7, NET-2), written from the docs and never from
//   src/ (only types are imported). A rule the code follows that the docs do not state yet cites #1784 as G1-G8.
// - QuotePeer: Mastodon v4.7.5, each rule citing the file and line it models.
// - The quiescence relation and the accepted risks X1, X2 and X3, pure functions of the run's event log.
// A change to a quote rule in docs/visibility.md or docs/threat-model.md changes this file with it.

import type { QuoteState } from "../src/domain/quotes";

export const PUBLIC = "https://www.w3.org/ns/activitystreams#Public";

// NET-2: "the POST timeout (30 s) is shorter than the lease (60 s)".
export const LEASE_MS = 60_000;
// A run that reaches it has failed its eventual-delivery assumption.
export const ATTEMPTS_BOUND = 15;

export type LocalPolicy = "public" | "followers" | "nobody";
export type Half = { public: boolean; followers: boolean; following: boolean; unsupported: boolean };
export type StoredPolicy = { automatic: Half; manual: Half };
export type Answer = { applied: boolean; reason: string };
export type QuoteApproval = "automatic" | "manual" | "unknown" | "denied";

const NONE: Half = { public: false, followers: false, following: false, unsupported: false };

export type PeerNote = {
  uri: string;
  author: string;
  visibility: "public" | "private";
  quote: { uri: string; approvalUri: string | null } | null;
  policy: { automatic: string[]; manual: string[] } | null;
};

export type AnswerRef = { id: string | null; type: string | null; object: string | null };

// personal: delivered to L's personal inbox.
export type Msg =
  | { type: "Create"; id: string; note: PeerNote }
  | { type: "Update"; id: string; note: PeerNote }
  | { type: "Delete"; id: string; object: string }
  | { type: "StampDelete"; id: string; object: string; proven: boolean }
  | { type: "QuoteRequest"; id: string; object: string; instrument: string; embedded: PeerNote | null }
  | { type: "Accept"; id: string; ref: AnswerRef; result: string | null }
  | { type: "Reject"; id: string; ref: AnswerRef };

export type Sent = { seq: number; from: string; personal: boolean; msg: Msg };

// R36, the policy part.
export function policyAnswer(policy: StoredPolicy, quoterFollows: boolean, authorFollows: boolean): QuoteApproval {
  const allows = (h: Half) => h.public || (h.followers && quoterFollows) || (h.following && authorFollows);
  if (allows(policy.automatic)) {
    return "automatic";
  }
  if (allows(policy.manual)) {
    return "manual";
  }
  return policy.automatic.unsupported || policy.manual.unsupported ? "unknown" : "denied";
}

// Mastodon's Api::InteractionPoliciesConcern: the automatic half only.
export function localStored(name: LocalPolicy): StoredPolicy {
  return {
    automatic: { ...NONE, public: name === "public", followers: name === "followers" },
    manual: NONE,
  };
}

// R36: StatusParser#quote_policy as Kopje stores it.
export function parsedStored(author: string, policy: { automatic: string[]; manual: string[] } | null): StoredPolicy {
  if (policy === null) {
    return { automatic: NONE, manual: NONE };
  }
  const half = (uris: string[]): Half => {
    const h = { ...NONE };
    for (const uri of uris) {
      if (uri === PUBLIC) {
        h.public = true;
      } else if (uri === `${author}/followers`) {
        h.followers = true;
      } else if (uri === `${author}/following`) {
        h.following = true;
      } else if (uri !== author) {
        h.unsupported = true;
      }
    }
    return h;
  };
  return { automatic: half(policy.automatic), manual: half(policy.manual) };
}

// Mastodon's NoteSerializer#interaction_policy (note_serializer.rb:234-248; interaction_policy.rb:4-38); 4.7 sends no
// manual half.
export function mastodonCanQuote(author: string, name: LocalPolicy): { automatic: string[]; manual: string[] } {
  const named = [...(name === "public" ? [PUBLIC] : []), ...(name === "followers" ? [`${author}/followers`] : [])];
  return { automatic: named.length > 0 ? named : [author], manual: [] };
}

export type Event =
  | { k: "claim"; token: string; seq: number; type: string; subject: string }
  | { k: "confirm"; token: string }
  | { k: "transmit"; token: string; reached: boolean }
  | { k: "complete"; token: string; ok: boolean }
  | { k: "expired"; token: string }
  | { k: "peerCopy"; request: string; token: string }
  | { k: "peerAnswer"; request: string; answer: "Accept" | "Reject"; stamp: string | null; msg: number }
  | { k: "peerRevoke"; quoting: string; state: QuoteState; stamp: string; msg: number }
  | { k: "peerPolicy"; status: string }
  | { k: "kopje"; msg: number; type: Msg["type"]; reason: string };

export type Logged = Event & { n: number };

export type Who = "L" | "R" | "F" | "X";

export type KStatus = {
  label: string;
  uri: string;
  author: Who;
  visibility: "public" | "unlisted" | "private" | "direct";
  policy: StoredPolicy;
  // RES-6: a remote status's Delete runs its first batch within the Delete.
  withdrawn: boolean;
  boost: boolean;
  of?: string;
};

export type KQuote = {
  quoted: string | null;
  state: QuoteState;
  local: boolean;
  authorization: string | null;
  approvalUri: string | null;
  activityUri: string | null;
};

export type IntentType = "Create" | "QuoteRequest" | "Update" | "Delete" | "Accept" | "Reject" | "Announce" | "Undo";

export type Intent = {
  seq: number;
  type: IntentType;
  // NET-2, G1. Kopje's own stamps are named by the authorization's label (`stamp:a1`).
  subject: string;
  retracts: boolean;
  superseded: boolean;
  // Row counts belong to VIS-2 and VIS-3; null before the intent is first seen.
  rows: number | null;
  staged: boolean;
  // NET-2, VIS-3: the Deletes one job round stages together are one group.
  rowOrder: number;
  // The job's business, not the policy's.
  tie?: number;
  stamp?: string | null;
};

export type Head = { kind: "pending"; dueAt: number } | { kind: "leased"; token: string; until: number };

type Removal = { label: string };

export class QuotePolicy {
  readonly statuses = new Map<string, KStatus>();
  readonly quotes = new Map<string, KQuote>();
  // ID-6: a revocation is the actor's alone.
  readonly revocations = new Set<string>();
  // ID-7.
  readonly retracted = new Set<string>();
  readonly answered = new Map<string, { actor: string; instrument: string; quoted: string; at: number; n: number }>();
  readonly notifications = new Set<string>();
  readonly mentions = new Set<string>();
  readonly lane: Intent[] = [];
  head: Head | null = null;
  attempts = 0;
  // outbound_receipts, by lane origin.
  readonly receipts = new Set<string>();
  readonly removals: Removal[] = [];
  private seq = 0;
  private order = 0;
  private auth = 0;
  private answerN = 0;

  constructor(
    readonly lUri: string,
    readonly rUri: string,
    readonly follows: { lr: boolean; rl: boolean },
    // Other remote actors of the policy-only property.
    readonly others: Map<string, { who: Who; lr: boolean; rl: boolean }> = new Map(),
  ) {}

  who(uri: string): Who {
    return uri === this.lUri ? "L" : uri === this.rUri ? "R" : (this.others.get(uri)?.who ?? "X");
  }

  private uriOf(who: Who): string {
    if (who === "L") {
      return this.lUri;
    }
    if (who === "R") {
      return this.rUri;
    }
    return [...this.others].find(([, o]) => o.who === who)?.[0] ?? `unknown ${who}`;
  }

  private lFollows(who: Who): boolean {
    return who === "R" ? this.follows.lr : [...this.others.values()].some((o) => o.who === who && o.lr);
  }

  private followsL(who: Who): boolean {
    return who === "R" ? this.follows.rl : [...this.others.values()].some((o) => o.who === who && o.rl);
  }

  byUri(uri: string): KStatus | undefined {
    return [...this.statuses.values()].find((s) => s.uri === uri);
  }

  stampOf(authorization: string): string {
    return `stamp:${authorization}`;
  }

  addStatus(status: KStatus): void {
    this.statuses.set(status.label, status);
  }

  quotesCount(label: string): number {
    return [...this.quotes.values()].filter((q) => q.quoted === label && q.state === "accepted").length;
  }

  // NET-2: a lane is (actor, inbox origin), delivered in order of its rows.
  private promote(now: number): void {
    if (this.head === null && this.headIntent() !== undefined) {
      this.head = { kind: "pending", dueAt: now };
      this.attempts = 0;
    }
  }

  // VIS-3: a job writes a staged Delete's rows.
  headIntent(): Intent | undefined {
    return this.lane
      .filter((i) => (i.rows === null ? !i.staged : i.rows > 0))
      .toSorted((a, b) => a.rowOrder - b.rowOrder || (a.tie ?? 0) - (b.tie ?? 0))[0];
  }

  overtaken(intent: Intent): Intent[] {
    return this.lane.filter((i) => i !== intent && i.rowOrder < intent.rowOrder && (i.rows ?? 0) > 0);
  }

  // NET-2, G1: an operator's retry of a superseded activity is refused, its queued rows are still sent.
  private record(
    now: number,
    input: {
      type: IntentType;
      subject: string;
      retracts?: boolean;
      staged?: boolean;
      stamp?: string | null | undefined;
    },
  ): Intent {
    const retracts = input.retracts === true;
    for (const earlier of this.lane) {
      if (earlier.subject === input.subject && (retracts || (input.type === "Update" && earlier.type === "Update"))) {
        earlier.superseded = true;
      }
    }
    const intent: Intent = {
      seq: ++this.seq,
      type: input.type,
      subject: input.subject,
      retracts,
      superseded: false,
      rows: null,
      staged: input.staged === true,
      rowOrder: ++this.order,
      ...(input.stamp === undefined ? {} : { stamp: input.stamp }),
    };
    this.lane.push(intent);
    this.promote(now);
    return intent;
  }

  // NET-2.
  private recordUpdate(now: number, label: string): void {
    const subject = this.statuses.get(label)!.uri;
    const q = this.quotes.get(label);
    const target = q?.quoted == null ? undefined : this.statuses.get(q.quoted);
    const stamp = !q?.local ? undefined : q.state === "accepted" && target?.withdrawn === false ? q.approvalUri : null;
    for (const earlier of this.lane) {
      if (earlier.type === "Update" && earlier.subject === subject) {
        earlier.superseded = true;
      }
    }
    if (!this.receipts.has(label)) {
      const head = this.headIntent();
      for (const earlier of this.lane.slice()) {
        if (
          (earlier.type === "Create" || earlier.type === "Update") &&
          earlier.subject === subject &&
          !earlier.retracts
        ) {
          const leased = this.head?.kind === "leased" && earlier === head;
          earlier.rows = leased ? 1 : 0;
          if (earlier.rows === 0) {
            if (earlier === head && this.head?.kind === "pending") {
              this.head = null;
            }
            this.lane.splice(this.lane.indexOf(earlier), 1);
          }
        }
      }
      this.record(now, { type: "Create", subject, stamp });
    }
    this.record(now, { type: "Update", subject, stamp });
    this.promote(now);
  }

  recordCreate(now: number, label: string): void {
    this.record(now, { type: "Create", subject: this.statuses.get(label)!.uri });
  }

  recordAnnounce(now: number, subject: string): void {
    this.record(now, { type: "Announce", subject });
  }

  // Row counts belong to VIS-2 and VIS-3, not to this policy.
  bind(rows: readonly { rows: number; first: number | null }[], now: number): void {
    this.lane.forEach((intent, i) => {
      const seen = rows[i];
      if (intent.rows === null && !intent.staged && seen !== undefined && seen.rows > 0 && seen.first !== null) {
        intent.rows = seen.rows;
        intent.tie = seen.first;
      }
    });
    this.promote(now);
  }

  claim(now: number, token: string): { leased: Intent | null; gaveUp: boolean } {
    const head = this.headIntent();
    if (this.head === null || head === undefined) {
      return { leased: null, gaveUp: false };
    }
    const due = this.head.kind === "pending" ? this.head.dueAt <= now : this.head.until <= now;
    if (!due) {
      return { leased: null, gaveUp: false };
    }
    if (this.attempts >= ATTEMPTS_BOUND) {
      return { leased: null, gaveUp: true };
    }
    this.head = { kind: "leased", token, until: now + LEASE_MS };
    this.attempts++;
    return { leased: head, gaveUp: false };
  }

  private leased(token: string): Intent | undefined {
    return this.head?.kind === "leased" && this.head.token === token ? this.headIntent() : undefined;
  }

  // NET-2, G1. Only follow answers are dropped, and this world has none.
  confirm(token: string): { status: "send"; intent: Intent } | { status: "stale" } {
    const intent = this.leased(token);
    return intent === undefined ? { status: "stale" } : { status: "send", intent };
  }

  complete(token: string, delivered: boolean, now: number, retryAt: number | null): "delivered" | "retry" | "stale" {
    const intent = this.leased(token);
    if (intent === undefined) {
      return "stale";
    }
    if (delivered) {
      if (intent.type === "Create") {
        const status = this.byUri(intent.subject);
        if (status !== undefined) {
          this.receipts.add(status.label);
        }
      }
      intent.rows = (intent.rows ?? 1) - 1;
      this.head = null;
      if (intent.rows <= 0) {
        this.lane.splice(this.lane.indexOf(intent), 1);
      }
      this.promote(now);
      return "delivered";
    }
    if (retryAt === null || retryAt <= now) {
      throw new Error("policy: a retry must be due later");
    }
    this.head = { kind: "pending", dueAt: retryAt };
    return "retry";
  }

  // R36.
  approvalFor(label: string): QuoteApproval {
    const s = this.statuses.get(label);
    if (s === undefined || s.withdrawn || s.boost || (s.visibility !== "public" && s.visibility !== "unlisted")) {
      return "denied";
    }
    if (s.author === "L") {
      return "automatic";
    }
    return policyAnswer(s.policy, this.lFollows(s.author), this.followsL(s.author));
  }

  // R36, VIS-28, G1.
  postQuote(now: number, label: string, quotedLabel: string, uri: () => string): number {
    if (this.approvalFor(quotedLabel) === "denied") {
      return 404;
    }
    const quoted = this.statuses.get(quotedLabel)!;
    const statusUri = uri();
    this.addStatus({
      label,
      uri: statusUri,
      author: "L",
      visibility: "public",
      policy: localStored("public"),
      withdrawn: false,
      boost: false,
    });
    this.quotes.set(label, {
      quoted: quotedLabel,
      state: "pending",
      local: true,
      authorization: null,
      approvalUri: null,
      activityUri: `${statusUri}#quote-request`,
    });
    this.mentions.add(`${label}>${quoted.author}`);
    this.record(now, { type: "Create", subject: statusUri, stamp: null });
    this.record(now, { type: "QuoteRequest", subject: `${statusUri}#quote-request` });
    return 200;
  }

  // VIS-28.
  private reachesR(label: string): boolean {
    return (
      this.follows.rl ||
      this.mentions.has(`${label}>R`) ||
      [...this.quotes].some(
        ([quoting, q]) => q.quoted === label && q.state === "accepted" && this.statuses.get(quoting)?.author === "R",
      )
    );
  }

  // R36, G6.
  setPolicy(now: number, label: string, name: LocalPolicy): number {
    const s = this.statuses.get(label);
    if (s === undefined || s.withdrawn) {
      return 404;
    }
    const stored = s.visibility === "public" || s.visibility === "unlisted" ? localStored(name) : localStored("nobody");
    if (JSON.stringify(stored) === JSON.stringify(s.policy)) {
      return 200;
    }
    s.policy = stored;
    if (this.reachesR(label)) {
      this.recordUpdate(now, label);
    }
    return 200;
  }

  // VIS-28: a revoke sends a Reject of each.
  private answeredFor(quoting: string, quoted: string): string[] {
    const status = this.statuses.get(quoting);
    const author = status === undefined ? undefined : this.uriOf(status.author);
    return [...this.answered]
      .filter(([, a]) => a.instrument === status?.uri && a.quoted === quoted && a.actor === author)
      .toSorted(([ia, a], [ib, b]) => a.at - b.at || (ia < ib ? -1 : ia > ib ? 1 : 0))
      .map(([id]) => id);
  }

  // VIS-28, G5.
  revoke(now: number, quotedLabel: string, quoting: string): number {
    const s = this.statuses.get(quotedLabel);
    const q = this.quotes.get(quoting);
    if (s === undefined || s.withdrawn || q === undefined || q.quoted !== quotedLabel) {
      return 404;
    }
    if (q.state !== "accepted" && q.state !== "pending") {
      return 200;
    }
    if (q.state === "accepted") {
      const authorization = q.authorization!;
      this.retire(q);
      q.state = "revoked";
      this.record(now, { type: "Delete", subject: this.stampOf(authorization), retracts: true });
    } else {
      q.state = "rejected";
    }
    for (const request of this.answeredFor(quoting, quotedLabel)) {
      this.record(now, { type: "Reject", subject: request, retracts: true });
    }
    return 200;
  }

  // VIS-28.
  private retire(q: KQuote): void {
    if (q.authorization !== null) {
      this.revocations.add(q.authorization);
      q.authorization = null;
    }
  }

  // RES-6, G4, G1.
  deleteStatus(now: number, label: string): number {
    const s = this.statuses.get(label);
    if (s === undefined || s.withdrawn || s.author !== "L") {
      return 404;
    }
    s.withdrawn = true;
    s.visibility = "direct";
    const q = this.quotes.get(label);
    if (q !== undefined && (q.state === "accepted" || q.state === "pending")) {
      this.retire(q);
      q.state = "revoked";
    }
    this.record(now, { type: "Delete", subject: s.uri, retracts: true, staged: true });
    this.removals.push({ label });
    return 200;
  }

  // VIS-3, R35, G4.
  jobs(now: number): boolean {
    const removals = this.removals.splice(0);
    const group = ++this.order;
    for (const { label } of removals) {
      const s = this.statuses.get(label)!;
      const intent = this.lane.find((i) => i.type === "Delete" && i.subject === s.uri && i.staged);
      if (intent !== undefined) {
        intent.staged = false;
        intent.rowOrder = group;
        const earlier = this.lane.some((i) => i !== intent && i.subject === s.uri && (i.rows ?? 1) > 0);
        if (this.receipts.has(label) || earlier || this.reachesR(label)) {
          this.promote(now);
        } else {
          this.lane.splice(this.lane.indexOf(intent), 1);
        }
      }
      for (const [quoting, q] of this.quotes) {
        if (q.quoted === label && quoting !== label) {
          this.detach(q);
        }
      }
      // VIS-3.
      for (const boost of [...this.statuses.values()].filter((b) => b.boost && b.of === label)) {
        if (this.follows.rl) {
          this.record(now, { type: "Undo", subject: boost.uri, retracts: true });
        }
        this.removeStatus(boost.label);
      }
      this.removeStatus(label);
    }
    return removals.length > 0;
  }

  private detach(q: KQuote): void {
    if (q.state === "accepted") {
      this.retire(q);
      q.state = "deleted";
    }
    q.quoted = null;
  }

  private removeStatus(label: string): void {
    this.statuses.delete(label);
    this.quotes.delete(label);
    this.notifications.delete(label);
    for (const m of Array.from(this.mentions)) {
      if (m.startsWith(`${label}>`)) {
        this.mentions.delete(m);
      }
    }
    this.receipts.delete(label);
  }

  // VIS-28.
  stampServed(authorization: string): boolean {
    if (this.revocations.has(authorization)) {
      return false;
    }
    for (const [quoting, q] of this.quotes) {
      if (q.authorization === authorization && q.state === "accepted" && q.quoted !== null) {
        const target = this.statuses.get(q.quoted);
        return (
          target !== undefined &&
          target.author === "L" &&
          !target.withdrawn &&
          (target.visibility === "public" || target.visibility === "unlisted") &&
          this.statuses.has(quoting)
        );
      }
    }
    return false;
  }

  // VIS-28, ID-6, ID-7; the reasons are G7.

  receive(actor: string, msg: Msg, now: number, personal: boolean): Answer {
    switch (msg.type) {
      case "QuoteRequest":
        return this.quoteRequest(actor, msg, now, personal);
      case "Accept":
        return this.accept(actor, msg, now);
      case "Reject":
        return this.reject(actor, msg, now);
      // ID-6.
      case "StampDelete":
        return this.originOf(msg.object) === this.originOf(actor)
          ? this.stampDelete(actor, msg, now)
          : { applied: false, reason: "foreign-object" };
      case "Delete":
        return this.originOf(msg.object) === this.originOf(actor)
          ? this.deleteRemote(actor, msg.object, now)
          : { applied: false, reason: "foreign-object" };
      case "Create":
        return this.store(actor, msg.note, personal, false, now);
      case "Update":
        return this.update(actor, msg.note, now, personal);
    }
  }

  private readonly labels = new Map<string, number>();

  // The quiescence check keeps every label it allocated.
  private nextLabel(prefix: string): string {
    const n = (this.labels.get(prefix) ?? 0) + 1;
    this.labels.set(prefix, n);
    return `${prefix}${n}`;
  }

  readonly labelOf = new Map<string, string>();

  // docs/visibility.md: a status concerns this instance when it addresses a local account, its author has local
  // followers, or it was fetched; ID-7.
  private store(actor: string, note: PeerNote, personal: boolean, fetched: boolean, now: number): Answer {
    if (new URL(note.uri).origin !== new URL(actor).origin) {
      return { applied: false, reason: "foreign-object" };
    }
    if (note.author !== actor) {
      return { applied: false, reason: "not-author" };
    }
    if (this.retracted.has(`${actor} ${note.uri}`)) {
      return { applied: false, reason: "retracted" };
    }
    const existing = this.byUri(note.uri);
    if (existing !== undefined) {
      if (!personal || existing.boost || this.mentions.has(`${existing.label}>L`)) {
        return { applied: false, reason: "duplicate" };
      }
      this.mentions.add(`${existing.label}>L`);
      return { applied: true, reason: "audience-extended" };
    }
    const who = this.who(actor);
    if (!fetched && !personal && !this.followsLocal(who)) {
      return { applied: false, reason: "unrelated" };
    }
    const label = this.labelOf.get(note.uri) ?? this.nextLabel(`${who}S`);
    this.labelOf.set(note.uri, label);
    this.addStatus({
      label,
      uri: note.uri,
      author: who,
      visibility: note.visibility,
      policy: parsedStored(actor, note.policy),
      withdrawn: false,
      boost: false,
    });
    // A silent mention when its addressing names no one.
    if (personal) {
      this.mentions.add(`${label}>L`);
    }
    if (note.quote !== null) {
      // R35.
      const target = this.byUri(note.quote.uri);
      this.quotes.set(label, {
        quoted: target === undefined || target.withdrawn || target.boost ? null : target.label,
        state: "pending",
        local: false,
        authorization: null,
        approvalUri: note.quote.approvalUri,
        activityUri: null,
      });
    }
    void now;
    return { applied: true, reason: "created" };
  }

  private followsLocal(who: Who): boolean {
    return this.lFollows(who);
  }

  // ID-7.
  private update(actor: string, note: PeerNote, now: number, personal: boolean): Answer {
    if (this.retracted.has(`${actor} ${note.uri}`)) {
      return { applied: false, reason: "retracted" };
    }
    const s = this.byUri(note.uri);
    if (s === undefined) {
      return this.store(actor, note, personal, false, now);
    }
    const policy = parsedStored(actor, note.policy);
    if (JSON.stringify(policy) !== JSON.stringify(s.policy)) {
      s.policy = policy;
      return { applied: true, reason: "policy-updated" };
    }
    return { applied: false, reason: "stale" };
  }

  // ID-7, VIS-28, R35.
  private deleteRemote(actor: string, uri: string, now: number): Answer {
    void now;
    const s = this.byUri(uri);
    this.retracted.add(`${actor} ${uri}`);
    if (s === undefined) {
      return { applied: true, reason: "retraction-recorded" };
    }
    const own = this.quotes.get(s.label);
    if (own !== undefined && own.state === "accepted") {
      this.retire(own);
      own.state = "revoked";
    }
    for (const [quoting, q] of this.quotes) {
      if (q.quoted === s.label && quoting !== s.label) {
        this.detach(q);
      }
    }
    this.removeStatus(s.label);
    return { applied: true, reason: "status-deleted" };
  }

  // R36, VIS-28, ID-7, G2, G3.
  private quoteRequest(actor: string, msg: Msg & { type: "QuoteRequest" }, now: number, personal: boolean): Answer {
    if (this.answered.has(msg.id)) {
      return { applied: false, reason: "duplicate" };
    }
    const quoted = this.byUri(msg.object);
    if (
      quoted === undefined ||
      quoted.author !== "L" ||
      quoted.withdrawn ||
      quoted.boost ||
      (quoted.visibility !== "public" && quoted.visibility !== "unlisted")
    ) {
      return { applied: false, reason: "unknown-object" };
    }
    const who = this.who(actor);
    const answer = policyAnswer(quoted.policy, this.followsL(who), this.lFollows(who));
    const record = () =>
      this.answered.set(msg.id, {
        actor,
        instrument: msg.instrument,
        quoted: quoted.label,
        at: now,
        n: ++this.answerN,
      });
    if (answer === "denied") {
      record();
      this.record(now, { type: "Reject", subject: msg.id });
      return { applied: true, reason: "quote-rejected" };
    }
    let quoting = this.byUri(msg.instrument);
    if (quoting === undefined) {
      const note = msg.embedded;
      if (
        note === null ||
        note.uri !== msg.instrument ||
        note.author !== actor ||
        new URL(note.uri).origin !== new URL(actor).origin
      ) {
        return { applied: false, reason: "need-instrument" };
      }
      const stored = this.store(actor, note, personal, true, now);
      quoting = this.byUri(msg.instrument);
      if (quoting === undefined) {
        return { applied: false, reason: stored.reason };
      }
    }
    const q = this.quotes.get(quoting.label);
    if (q === undefined || q.quoted !== quoted.label || quoting.author !== who || quoting.boost) {
      return { applied: false, reason: "not-a-quote" };
    }
    record();
    if (q.state === "accepted" && q.authorization !== null) {
      this.record(now, { type: "Accept", subject: this.stampOf(q.authorization) });
      return { applied: true, reason: "quote-accepted-again" };
    }
    const authorization = `a${++this.auth}`;
    q.state = "accepted";
    q.authorization = authorization;
    q.activityUri = msg.id;
    this.mentions.add(`${quoting.label}>L`);
    this.record(now, { type: "Accept", subject: this.stampOf(authorization) });
    this.notifications.add(quoting.label);
    return { applied: true, reason: "quote-accepted" };
  }

  // Mastodon 4.7's quote_request_from_object; ID-6, G4.
  private answeredQuote(actor: string, ref: AnswerRef): string | undefined {
    const who = this.who(actor);
    return [...this.quotes].find(([label, q]) => {
      const s = this.statuses.get(label);
      return (
        s !== undefined &&
        !s.withdrawn &&
        q.local &&
        q.quoted !== null &&
        this.statuses.get(q.quoted)?.author === who &&
        ref.id !== null &&
        ref.id === q.activityUri
      );
    })?.[0];
  }

  private originOf(uri: string | null): string | null {
    return uri === null ? null : (URL.parse(uri)?.origin ?? null);
  }

  // VIS-28, G2.
  private accept(actor: string, msg: Msg & { type: "Accept" }, now: number): Answer {
    const label = this.answeredQuote(actor, msg.ref);
    const result = msg.result;
    if (
      label === undefined ||
      result === null ||
      this.originOf(result) !== this.originOf(actor) ||
      this.revocations.has(`${actor} ${result}`) ||
      this.retracted.has(`${actor} ${result}`)
    ) {
      return { applied: false, reason: "quote-unchanged" };
    }
    const q = this.quotes.get(label)!;
    const held = [...this.quotes].some(([other, o]) => other !== label && o.local && o.approvalUri === result);
    if (q.state !== "pending" || held) {
      return { applied: false, reason: "quote-unchanged" };
    }
    q.state = "accepted";
    q.approvalUri = result;
    this.recordUpdate(now, label);
    return { applied: true, reason: "quote-accepted" };
  }

  // VIS-28.
  private reject(actor: string, msg: Msg & { type: "Reject" }, now: number): Answer {
    const label = this.answeredQuote(actor, msg.ref);
    const q = label === undefined ? undefined : this.quotes.get(label);
    if (q === undefined || (q.state !== "pending" && q.state !== "accepted")) {
      return { applied: false, reason: "quote-unchanged" };
    }
    if (q.state === "accepted") {
      q.state = "revoked";
      this.recordUpdate(now, label!);
    } else {
      q.state = "rejected";
    }
    return { applied: true, reason: "quote-rejected" };
  }

  // ID-6, ID-7, VIS-28.
  private stampDelete(actor: string, msg: Msg & { type: "StampDelete" }, now: number): Answer {
    this.retracted.add(`${actor} ${msg.object}`);
    const who = this.who(actor);
    const held = [...this.quotes].find(
      ([, q]) =>
        q.local && q.approvalUri === msg.object && q.quoted !== null && this.statuses.get(q.quoted)?.author === who,
    );
    if (held === undefined) {
      return { applied: true, reason: "retraction-recorded" };
    }
    const [label, q] = held;
    if (q.state === "accepted") {
      q.state = "revoked";
      this.recordUpdate(now, label);
    }
    if (msg.proven) {
      const s = this.statuses.get(label)!;
      if (!s.withdrawn) {
        this.record(now, { type: "Delete", subject: msg.object, retracts: true });
      }
      q.approvalUri = null;
    }
    this.revocations.add(`${actor} ${msg.object}`);
    return { applied: true, reason: "stamp-revoked" };
  }
}

// ---------------------------------------------------------------------------------------------------------------
// QuotePeer: R's server, Mastodon v4.7.5
// ---------------------------------------------------------------------------------------------------------------
export type Body = {
  id: string;
  type: string;
  actor: string;
  object: unknown;
  result?: string;
  instrument?: unknown;
};

type MQuote = { quoted: string | null; state: QuoteState; activityUri: string | null; id: number };
type OwnQuote = { quoted: string | null; state: QuoteState; approvalUri: string | null; activityUri: string };

export type PeerStatus = { uri: string; policy: LocalPolicy; deleted: boolean };

export class QuotePeer {
  readonly srs = new Map<string, PeerStatus>();
  readonly rqs = new Map<string, { uri: string; deleted: boolean; quote: OwnQuote }>();
  readonly copies = new Map<string, { flags: Half; quote: MQuote | null }>();
  // delete.rb:29-31.
  readonly tombstones = new Set<string>();
  inbox: { seq: number; body: Body; inbox: string; token: string }[] = [];
  outbox: Sent[] = [];
  readonly sent: Sent[] = [];
  private quoteId = 0;
  private n = 0;
  private seq = 0;
  private inSeq = 0;

  constructor(
    readonly origin: string,
    readonly rUri: string,
    readonly lUri: string,
    readonly follows: { lr: boolean; rl: boolean },
    readonly emit: (e: Event) => void,
  ) {}

  // Its events are not logged.
  clone(): QuotePeer {
    const copy = new QuotePeer(this.origin, this.rUri, this.lUri, this.follows, () => {});
    const state = structuredClone({
      srs: this.srs,
      rqs: this.rqs,
      copies: this.copies,
      tombstones: this.tombstones,
      inbox: this.inbox,
      outbox: this.outbox,
      sent: this.sent,
      quoteId: this.quoteId,
      n: this.n,
      seq: this.seq,
      inSeq: this.inSeq,
    });
    return Object.assign(copy, state);
  }

  stamp(id: number): string {
    // tag_manager.rb:74-79.
    return `${this.rUri}/quote_authorizations/${id}`;
  }

  private send(msg: Msg, personal: boolean): number {
    const message = { seq: ++this.seq, from: this.rUri, personal, msg };
    this.outbox.push(message);
    this.sent.push(message);
    return message.seq;
  }

  receive(body: Body, inbox: string, token: string): void {
    this.inbox.push({ seq: ++this.inSeq, body, inbox, token });
  }

  // note_serializer.rb:234-248.
  noteOf(uri: string): PeerNote {
    const sr = this.srs.get(uri);
    if (sr !== undefined) {
      return {
        uri,
        author: this.rUri,
        visibility: "public",
        quote: null,
        policy: mastodonCanQuote(this.rUri, sr.policy),
      };
    }
    const rq = [...this.rqs.values()].find((q) => q.uri === uri)!;
    return {
      uri,
      author: this.rUri,
      visibility: "public",
      quote: rq.quote.quoted === null ? null : { uri: rq.quote.quoted, approvalUri: rq.quote.approvalUri },
      policy: mastodonCanQuote(this.rUri, "public"),
    };
  }

  // status_policy.rb:16-18; interaction_policy_concern.rb:20-61, interaction_policy.rb:4-38.
  private mayQuote(sl: string): boolean {
    const copy = this.copies.get(sl);
    if (copy === undefined || this.tombstones.has(sl)) {
      return false;
    }
    const f = copy.flags;
    return f.public || (f.followers && this.follows.rl) || (f.following && this.follows.lr);
  }

  // post_status_service.rb:122-129, :180; quote.rb:112-114; status_reach_finder.rb:51-53;
  // quote_request_worker.rb:15-21; quote_request_serializer.rb:20-38.
  postQuote(label: string, sl: string): boolean {
    if (this.rqs.has(label) || !this.mayQuote(sl)) {
      return false;
    }
    const id = ++this.quoteId;
    const uri = `${this.rUri}/statuses/${label.toLowerCase()}`;
    const quote: OwnQuote = {
      quoted: sl,
      state: "pending",
      approvalUri: null,
      activityUri: `${this.origin}/quote_requests/${id}`,
    };
    this.rqs.set(label, { uri, deleted: false, quote });
    this.send({ type: "Create", id: `${uri}/activity`, note: this.noteOf(uri) }, false);
    this.send(
      { type: "QuoteRequest", id: quote.activityUri, object: sl, instrument: uri, embedded: this.noteOf(uri) },
      true,
    );
    return true;
  }

  // quotes_controller.rb:17-23; quote_policy.rb:4-6; quote.rb:58-64; revoke_quote_service.rb:6-13, :23-42. No Reject is
  // sent.
  revoke(quoting: string): boolean {
    const copy = this.copies.get(quoting);
    if (copy?.quote == null) {
      return false;
    }
    const before = copy.quote.state;
    reject(copy.quote);
    const stamp = this.stamp(copy.quote.id);
    const msg = this.send({ type: "StampDelete", id: `${stamp}#delete`, object: stamp, proven: true }, false);
    this.emit({ k: "peerRevoke", quoting, state: before, stamp, msg });
    return true;
  }

  // status_reach_finder.rb:63-66, :83-86.
  private reachesL(sr: string): boolean {
    return this.follows.lr || [...this.copies.values()].some((c) => c.quote?.quoted === sr);
  }

  // interaction_policies_controller.rb:8-27; status_update_distribution_worker.rb:18-24;
  // update_note_serializer.rb:8-36.
  setPolicy(sr: string, policy: LocalPolicy): boolean {
    const s = this.srs.get(sr);
    if (s === undefined || s.deleted || s.policy === policy) {
      return false;
    }
    s.policy = policy;
    this.emit({ k: "peerPolicy", status: sr });
    if (this.reachesL(sr)) {
      this.send({ type: "Update", id: `${sr}#updates/${++this.n}`, note: this.noteOf(sr) }, false);
    }
    return true;
  }

  // remove_status_service.rb:16-53 (:51 requires a local quoted account); status.rb:98.
  deleteRq(label: string): boolean {
    const rq = this.rqs.get(label);
    if (rq === undefined || rq.deleted) {
      return false;
    }
    rq.deleted = true;
    this.send({ type: "Delete", id: `${rq.uri}#delete`, object: rq.uri }, false);
    return true;
  }

  deleteSr(sr: string): boolean {
    const s = this.srs.get(sr);
    if (s === undefined || s.deleted) {
      return false;
    }
    const reaches = this.reachesL(sr);
    s.deleted = true;
    for (const copy of this.copies.values()) {
      if (copy.quote?.quoted === sr) {
        copy.quote.quoted = null;
      }
    }
    if (reaches) {
      this.send({ type: "Delete", id: `${sr}#delete`, object: sr }, false);
    }
    return true;
  }

  // Each an independent job: processing_worker.rb:3-16.

  process(index: number): Body | null {
    const [item] = this.inbox.splice(index, 1);
    if (item === undefined) {
      return null;
    }
    this.handle(item.body, item.inbox, item.token);
    return item.body;
  }

  private personal(inbox: string): boolean {
    return inbox === `${this.rUri}/inbox`;
  }

  private handle(body: Body, inbox: string, token: string): void {
    // process_activity_service.rb:64.
    if (body.actor !== this.lUri) {
      return;
    }
    switch (body.type) {
      case "Create":
        this.create(body.object as Record<string, unknown>, this.personal(inbox));
        return;
      case "Update":
        this.update(body.object as Record<string, unknown>);
        return;
      case "Delete":
        if (typeof body.object === "string") {
          this.delete(body.object, null);
        } else {
          const object = body.object as { id: string; type?: string };
          this.delete(object.id, object.type ?? null);
        }
        return;
      case "QuoteRequest":
        this.quoteRequest(body, token);
        return;
      case "Accept":
        this.accept(body);
        return;
      case "Reject":
        this.reject(body);
        return;
    }
  }

  // status_parser.rb:126-136, :179-196.
  parseFlags(note: Record<string, unknown>): Half {
    const policy = note.interactionPolicy as { canQuote?: { automaticApproval?: unknown } } | undefined;
    const list = policy?.canQuote?.automaticApproval;
    const uris = Array.isArray(list) ? (list as string[]) : typeof list === "string" ? [list] : [];
    return {
      public: uris.includes(PUBLIC),
      followers: uris.includes(`${this.lUri}/followers`),
      following: uris.includes(`${this.lUri}/following`),
      unsupported: false,
    };
  }

  // create.rb:18, :28, :32, :34-45, :464-475; verify_quote_service.rb:17.
  ingest(note: Record<string, unknown>, related: boolean): void {
    const uri = note.id as string;
    if (this.copies.has(uri) || this.tombstones.has(uri) || !related) {
      return;
    }
    const quoted = typeof note.quote === "string" ? note.quote : null;
    this.copies.set(uri, {
      flags: this.parseFlags(note),
      quote:
        quoted === null
          ? null
          : {
              quoted: this.srs.has(quoted) && !this.srs.get(quoted)!.deleted ? quoted : null,
              state: "pending",
              activityUri: null,
              id: ++this.quoteId,
            },
    });
  }

  private create(note: Record<string, unknown>, personal: boolean): void {
    this.ingest(note, this.follows.rl || personal);
  }

  // process_status_update_service.rb:73-80, :336-349 (the return at :341).
  private update(note: Record<string, unknown>): void {
    const copy = this.copies.get(note.id as string);
    if (copy !== undefined) {
      copy.flags = this.parseFlags(note);
    }
  }

  // delete.rb:19-43, :57-66: the Tombstone first (:29-31), then by the object's type.
  private delete(object: string, type: string | null): void {
    this.tombstones.add(object);
    if (type === "QuoteAuthorization") {
      this.revokeQuote(object);
    } else if (type === "Note" || type === "Question") {
      this.deleteStatus(object);
    } else if (!this.deleteStatus(object)) {
      this.revokeQuote(object);
    }
  }

  // delete.rb:46-55; status.rb:98.
  private deleteStatus(object: string): boolean {
    if (!this.copies.has(object)) {
      return false;
    }
    this.copies.delete(object);
    for (const rq of this.rqs.values()) {
      if (rq.quote.quoted === object) {
        rq.quote.quoted = null;
      }
    }
    return true;
  }

  // delete.rb:57-66.
  private revokeQuote(object: string): void {
    const own = [...this.rqs.values()].find(
      (rq) =>
        !rq.deleted &&
        rq.quote.approvalUri === object &&
        (rq.quote.state === "pending" || rq.quote.state === "accepted"),
    );
    if (own !== undefined) {
      reject(own.quote);
    }
  }

  // quote_request.rb.
  private quoteRequest(body: Body, token: string): void {
    const request = body.id;
    this.emit({ k: "peerCopy", request, token });
    const object = typeof body.object === "string" ? body.object : (body.object as { id: string }).id;
    // :7, :9-10.
    const sr = this.srs.get(object);
    if (new URL(request).origin !== new URL(this.lUri).origin || sr === undefined || sr.deleted) {
      return;
    }
    // :12-16 (Mastodon 4.7.5 accepts manual approval automatically, :12).
    const allowed = sr.policy === "public" || (sr.policy === "followers" && this.follows.lr);
    const inline = body.instrument as Record<string, unknown> | string;
    const instrument = typeof inline === "string" ? inline : (inline.id as string);
    const ref: AnswerRef = { id: request, type: "QuoteRequest", object };
    if (!allowed) {
      // :55-65; reject_quote_request_serializer.rb:8-10 names an unsaved Quote by an empty id.
      const msg = this.send({ type: "Reject", id: `${this.rUri}#rejects/quote_requests/`, ref }, true);
      this.emit({ k: "peerAnswer", request, answer: "Reject", stamp: null, msg });
      return;
    }
    // :21-24 (create.rb:18, :32); :28 nil raises.
    if (!this.copies.has(instrument) && typeof inline !== "string") {
      this.ingest(inline, true);
    }
    const copy = this.copies.get(instrument);
    // :28.
    if (copy?.quote == null || copy.quote.quoted !== object) {
      return;
    }
    // :31-32 (quote.rb:48-56); :34-35 (accept_quote_request_serializer.rb:8-22).
    copy.quote.activityUri = request;
    copy.quote.state = "accepted";
    const stamp = this.stamp(copy.quote.id);
    const msg = this.send(
      { type: "Accept", id: `${this.rUri}#accepts/quote_requests/${copy.quote.id}`, ref, result: stamp },
      true,
    );
    this.emit({ k: "peerAnswer", request, answer: "Accept", stamp, msg });
  }

  // accept.rb:4-14, :47-58 (activity.rb:152-154); :49, :54-57.
  private accept(body: Body): void {
    const object = typeof body.object === "string" ? body.object : (body.object as { id: string }).id;
    const rq = [...this.rqs.entries()].find(([, q]) => q.quote.activityUri === object);
    const result = body.result ?? null;
    if (rq === undefined || result === null) {
      return;
    }
    const [, own] = rq;
    if (
      new URL(result).origin !== new URL(body.actor).origin ||
      own.quote.quoted === null ||
      body.actor !== this.lUri ||
      own.deleted ||
      own.quote.state !== "pending"
    ) {
      return;
    }
    own.quote.state = "accepted";
    own.quote.approvalUri = result;
    this.send({ type: "Update", id: `${own.uri}#updates/${++this.n}`, note: this.noteOf(own.uri) }, false);
  }

  // reject.rb:4-15, :34-39.
  private reject(body: Body): void {
    const object = typeof body.object === "string" ? body.object : (body.object as { id: string }).id;
    const rq = [...this.rqs.values()].find((q) => q.quote.activityUri === object && !q.deleted);
    if (rq !== undefined && body.actor === this.lUri) {
      reject(rq.quote);
    }
  }
}

// quote.rb:58-64.
function reject(quote: { state: QuoteState }): void {
  if (quote.state === "accepted") {
    quote.state = "revoked";
  } else if (quote.state !== "revoked") {
    quote.state = "rejected";
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Quiescence and the exceptions
// ---------------------------------------------------------------------------------------------------------------

// Live-accepted: accepted with the quoting and the quoted statuses both present; the stamp is compared only then.
export type Side = { live: boolean; stamp: string | null };

const byToken = (log: readonly Logged[], token: string) => log.filter((e) => "token" in e && e.token === token);

function reachedAttempts(log: readonly Logged[], request: string): Logged[] {
  return log.filter(
    (e): e is Logged & { k: "claim" } =>
      e.k === "claim" &&
      e.type === "QuoteRequest" &&
      e.subject === request &&
      byToken(log, e.token).some((x) => x.k === "confirm") &&
      byToken(log, e.token).some((x) => x.k === "transmit" && x.reached),
  );
}

// X1, accepted risk `replayed-request(q, ρ)`: a later attempt's copy of ρ, after R revoked q, changed its policy or
// answered the first copy with a Reject, leaves R's server live-accepted on q and Kopje not.
export function replayedRequest(
  log: readonly Logged[],
  q: { uri: string; request: string; status: string },
  kopje: Side & { state: string | null },
  peer: Side,
): boolean {
  // X1 never excuses a local quote that is gone.
  if (!peer.live || kopje.live || (kopje.state !== "revoked" && kopje.state !== "rejected")) {
    return false;
  }
  const copies = log.filter((e): e is Logged & { k: "peerCopy" } => e.k === "peerCopy" && e.request === q.request);
  const reached = reachedAttempts(log, q.request);
  for (const [i, c1] of copies.entries()) {
    for (const c2 of copies.slice(i + 1)) {
      const a1 = reached.find((a) => a.k === "claim" && a.token === c1.token);
      const a2 = reached.find((a) => a.k === "claim" && a.token === c2.token);
      if (a1 === undefined || a2 === undefined || a2.n < a1.n) {
        continue;
      }
      const cause = byToken(log, c1.token).some(
        (e) => ((e.k === "complete" && !e.ok) || e.k === "expired") && e.n < a2.n,
      );
      if (!cause) {
        continue;
      }
      const between = (e: Logged) => e.n > c1.n && e.n < c2.n;
      const answer = (c: Logged) =>
        log.find(
          (e): e is Logged & { k: "peerAnswer" } => e.k === "peerAnswer" && e.request === q.request && e.n > c.n,
        );
      const first = answer(c1);
      const second = answer(c2);
      const revokes = log.filter(
        (e): e is Logged & { k: "peerRevoke" } => e.k === "peerRevoke" && e.quoting === q.uri && between(e),
      );
      const intervened =
        revokes.length > 0 ||
        log.some((e) => e.k === "peerPolicy" && e.status === q.status && between(e)) ||
        (first?.answer === "Reject" && second?.answer === "Accept");
      if (!intervened || second === undefined || second.n < c2.n) {
        continue;
      }
      const got = log.find((e): e is Logged & { k: "kopje" } => e.k === "kopje" && e.msg === second.msg);
      if (got === undefined) {
        continue;
      }
      const applied = got.reason === "quote-accepted" || got.reason === "quote-rejected";
      const earlier = [...revokes.map((r) => r.msg), ...(first?.answer === "Reject" ? [first.msg] : [])].some((msg) =>
        log.some(
          (e) =>
            e.k === "kopje" &&
            e.msg === msg &&
            e.n < got.n &&
            (e.reason === "stamp-revoked" || e.reason === "quote-rejected"),
        ),
      );
      if (applied || (got.reason === "quote-unchanged" && earlier)) {
        return true;
      }
    }
  }
  return false;
}

function revokedPendingThenAccepted(log: readonly Logged[], q: { uri: string; request: string }) {
  const revoke = log.find(
    (e): e is Logged & { k: "peerRevoke" } => e.k === "peerRevoke" && e.quoting === q.uri && e.state === "pending",
  );
  if (revoke === undefined) {
    return null;
  }
  const copies = log.filter((e) => e.k === "peerCopy" && e.request === q.request);
  if (copies.length !== 1 || copies[0]!.n < revoke.n) {
    return null;
  }
  const accept = log.find(
    (e): e is Logged & { k: "peerAnswer" } =>
      e.k === "peerAnswer" && e.request === q.request && e.answer === "Accept" && e.stamp === revoke.stamp,
  );
  if (accept === undefined) {
    return null;
  }
  const got = (msg: number) => log.find((e): e is Logged & { k: "kopje" } => e.k === "kopje" && e.msg === msg);
  return { revoke, accept, deleted: got(revoke.msg), accepted: got(accept.msg) };
}

// X2, accepted risk `revoked-pending-reaccepted(q, s)`: Kopje applied Accept(s) before Delete(s) revoked it.
export function revokedPendingReaccepted(
  log: readonly Logged[],
  q: { uri: string; request: string },
  kopje: { state: QuoteState | null },
  peer: Side,
): boolean {
  const chain = revokedPendingThenAccepted(log, q);
  return (
    chain !== null &&
    chain.accepted?.reason === "quote-accepted" &&
    chain.deleted?.reason === "stamp-revoked" &&
    chain.accepted.n < chain.deleted.n &&
    peer.live &&
    peer.stamp === chain.revoke.stamp &&
    kopje.state === "revoked"
  );
}

// X3, accepted risk `revoked-pending-accept-refused(q, s)` (docs/mastodon-deviations.md): Delete(s) first (VIS-28),
// then Accept(s) refused; Kopje holds q pending.
export function revokedPendingAcceptRefused(
  log: readonly Logged[],
  q: { uri: string; request: string },
  kopje: { state: QuoteState | null },
  peer: Side,
): boolean {
  const chain = revokedPendingThenAccepted(log, q);
  return (
    chain !== null &&
    chain.deleted?.reason === "retraction-recorded" &&
    chain.accepted?.reason === "quote-unchanged" &&
    chain.deleted.n < chain.accepted.n &&
    peer.live &&
    peer.stamp === chain.revoke.stamp &&
    kopje.state === "pending"
  );
}

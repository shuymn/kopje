// Reference models of a remote author's statuses, their deletion and retractions (ID-6, ID-7, RES-6, VIS-3), written
// from the docs and never from src/; test/status-delete.test.ts drives the Store against them. Peer models the author's
// server as Mastodon v4.7.5, citing the file and line of each rule.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// ID-7: "A valid Delete or Undo that arrives before its target is recorded for 30 days".
export const RETRACTION_TTL_MS = 30 * DAY;
// ID-7: "an Update dated more than 5 minutes ahead of the clock is ignored".
export const VERSION_SKEW_MS = 5 * MINUTE;
// Mastodon's Update#object_too_old? (OBJECT_AGE_THRESHOLD = 1.day, update.rb:5,52-56), which Kopje follows for an
// Update of a status it does not hold (updateRemoteStatus's doc comment: "creates it if it is recent").
export const UPDATE_CREATES_WITHIN_MS = DAY;
// R15: a fetched status notifies only when published within Mastodon's Status::REAL_TIME_WINDOW (6 hours) before it
// arrived.
export const REAL_TIME_WINDOW_MS = 6 * HOUR;
// Mastodon's render_with_cache keeps a rendered status 3 minutes (cache_concern.rb:31-32 in v4.7.5).
export const RENDER_CACHE_MS = 3 * MINUTE;
// VoteService schedules the poll's Update 3 minutes after a vote (vote_service.rb:48 in v4.7.5).
export const POLL_UPDATE_DELAY_MS = 3 * MINUTE;
// docs/mastodon-deviations.md "Polls": a read refreshes a poll when no Update was applied to it, and no attempt was
// reserved for it, in the last full minute (one exactly a minute ago still counts).
export const POLL_REFRESH_AFTER_MS = MINUTE;

// The ANY_ACTOR row of ID-7: "the Delete of a stored status or boost is also recorded for every actor".
export const ANY = "*";

// A hidden status's content is empty (the hide clears its content and audience, RES-6).
export type Snapshot = { content: "A" | "B" | "C" | ""; sensitive: boolean; media: boolean };

export const sameSnapshot = (a: Snapshot, b: Snapshot) =>
  a.content === b.content && a.sensitive === b.sensitive && a.media === b.media;

export type Obj = {
  uri: string;
  attributedTo: string | null;
  snapshot: Snapshot;
  tally: number;
  published: number | null;
  updated: number | null;
  inReplyTo: string | null;
};

export type Msg =
  | { type: "Create"; id: string; object: Obj }
  | { type: "Update"; id: string; object: Obj }
  | { type: "Delete"; id: string; object: string; proven: boolean };

export type Answer = { applied: boolean; reason: string; retry?: true };

const originOf = (uri: string) => new URL(uri).origin;
const iso = (ms: number) => new Date(ms).toISOString();

export type Version = { snapshot: Snapshot; at: string };

export type Stored = {
  author: string;
  snapshot: Snapshot;
  tally: number;
  published: string;
  // statuses.remote_version (ID-7: "the last accepted version ... kept as the remote wrote it"), as an ISO time.
  version: string;
  editedAt: string | null;
  history: Version[];
  // The hide of a removal that runs (RES-6, VIS-1): statuses.withdrawn.
  withdrawn: boolean;
  inReplyTo: string | null;
  linked: boolean;
  // ID-7.
  fetchedAt: number | null;
  refreshAt: number | null;
  revision: number;
};

export type PollReservation = { uri: string; revision: number };

export type Lane = "fans" | "remote";
export const LANES: readonly Lane[] = ["fans", "remote"];

export type IntentType = "Like" | "UndoLike" | "Announce" | "UndoAnnounce" | "Forward";

export type Intent = {
  seq: number;
  type: IntentType;
  ref: string;
  superseded: boolean;
  stage: "waiting" | "staged" | "expanded";
};

export type Row = { intent: number; state: "queued" | "pending" | "leased"; token: string | null; until: number };

export type Notification = { sym: string; type: "mention" | "update"; status: string; from: string };

export type Boost = { sym: string; withdrawn: boolean };

export type Job = {
  kind: "status" | "boost";
  ref: string;
  createdAt: number;
  key: string | null;
  doneAt: number | null;
};

// RES-6: a round of the Store's jobs runs at most this many batches (JOB_BATCHES_PER_RUN), each of the next job.
export const JOB_BATCHES_PER_ROUND = 4;

export type ClaimResult = { leased: { lane: Lane; intent: Intent }[]; dropped: Intent[] };

export class Policy {
  statuses = new Map<string, Stored>();
  retractions = new Map<string, number>();
  fillers = { count: 0, expires: 0 };
  notifications: Notification[] = [];
  favourite: string | null = null;
  boosts: Boost[] = [];
  jobs: Job[] = [];
  intents: Intent[] = [];
  lanes = new Map<Lane, Row[]>(LANES.map((lane) => [lane, []]));
  readonly likes: string[] = [];
  readonly unliked: string[] = [];
  keptAtForward: string[] = [];
  private seq = 0;
  private symbols = 0;

  constructor(
    readonly ids: { l: string; r: string; s1: string; s2: string },
    readonly cap: number,
  ) {}

  private sym(prefix: string) {
    return `${prefix}${++this.symbols}`;
  }

  // ---- retractions (ID-7) ----

  private key = (actor: string, uri: string) => `${actor} ${uri}`;

  isLive(actor: string, uri: string, now: number): boolean {
    return (this.retractions.get(this.key(actor, uri)) ?? -Infinity) > now;
  }

  // ID-7: "a status whose Delete was recorded takes no Update", and "nobody ... creates or updates that uri again".
  private isDeleted(actor: string, uri: string, now: number): boolean {
    return this.isLive(actor, uri, now) || this.isLive(ANY, uri, now);
  }

  private live(actor: string, now: number): number {
    let n = 0;
    for (const [key, expires] of this.retractions) {
      if (key.startsWith(`${actor} `) && expires > now) {
        n++;
      }
    }
    return actor === this.ids.r && this.fillers.expires > now ? n + this.fillers.count : n;
  }

  // ID-7.
  private canRetract(actor: string, uri: string, now: number): boolean {
    return this.isLive(actor, uri, now) || this.live(actor, now) + 1 <= this.cap;
  }

  private retract(actor: string, uri: string, now: number): boolean {
    if (originOf(actor) !== originOf(uri) || !this.canRetract(actor, uri, now)) {
      return false;
    }
    this.retractions.set(this.key(actor, uri), now + RETRACTION_TTL_MS);
    return true;
  }

  receive(actor: string, msg: Msg, now: number): Answer & { jobsPending?: boolean } {
    switch (msg.type) {
      case "Create":
        return this.create(actor, msg.object, now);
      case "Update":
        return this.update(actor, msg.object, now);
      case "Delete":
        return this.delete(actor, msg, now);
    }
  }

  // ID-6, ID-7, R15.
  private create(actor: string, o: Obj, now: number, fetched = false): Answer {
    if (originOf(o.uri) !== originOf(actor)) {
      return { applied: false, reason: "foreign-object" };
    }
    if (o.attributedTo !== null && o.attributedTo !== actor) {
      return { applied: false, reason: "not-author" };
    }
    if (this.isDeleted(actor, o.uri, now)) {
      return { applied: false, reason: "retracted" };
    }
    const stored = this.statuses.get(o.uri);
    if (stored !== undefined) {
      // A redelivery to the shared inbox changes nothing (ID-7).
      return { applied: false, reason: stored.author === actor ? "duplicate" : "not-author" };
    }
    // A time as stored is never in the future; the version is the remote's, unclamped (ID-7).
    const clamp = (t: number | null) => (t === null || t > now ? now : t);
    const published = clamp(o.published);
    const updated = o.updated === null ? null : clamp(o.updated);
    const declared = o.updated ?? o.published;
    const version = declared === null || declared > now + VERSION_SKEW_MS ? published : declared;
    const parent = o.inReplyTo === null ? undefined : this.statuses.get(o.inReplyTo);
    this.statuses.set(o.uri, {
      author: actor,
      snapshot: o.snapshot,
      tally: o.tally,
      published: iso(published),
      version: iso(version),
      editedAt: updated !== null && updated !== published ? iso(updated) : null,
      history: [],
      withdrawn: false,
      inReplyTo: o.inReplyTo,
      linked: parent !== undefined && !parent.withdrawn,
      fetchedAt: null,
      refreshAt: null,
      revision: 0,
    });
    for (const reply of this.statuses.values()) {
      if (reply.inReplyTo === o.uri && !reply.linked) {
        reply.linked = true;
      }
    }
    if (!fetched || published >= now - REAL_TIME_WINDOW_MS) {
      this.notifications.push({ sym: this.sym("n"), type: "mention", status: o.uri, from: actor });
    }
    return { applied: true, reason: "created" };
  }

  // ID-6, ID-7.
  private update(actor: string, o: Obj, now: number): Answer {
    if (originOf(o.uri) !== originOf(actor)) {
      return { applied: false, reason: "foreign-object" };
    }
    if (o.attributedTo !== null && o.attributedTo !== actor) {
      return { applied: false, reason: "not-author" };
    }
    if (this.isDeleted(actor, o.uri, now)) {
      return { applied: false, reason: "retracted" };
    }
    if (o.updated !== null && o.updated > now + VERSION_SKEW_MS) {
      return { applied: false, reason: "future" };
    }
    const stored = this.statuses.get(o.uri);
    if (stored === undefined) {
      if (o.published !== null && o.published < now - UPDATE_CREATES_WITHIN_MS) {
        return { applied: false, reason: "unknown-object" };
      }
      return this.create(actor, o, now);
    }
    if (stored.author !== actor) {
      return { applied: false, reason: "not-author" };
    }
    const watermark = Date.parse(stored.version);
    // ID-7.
    if (o.updated === null ? stored.editedAt !== null : o.updated < watermark) {
      return { applied: false, reason: "stale" };
    }
    // ID-7.
    stored.fetchedAt = now;
    stored.revision++;
    if (o.updated === null || o.updated === watermark) {
      if (o.tally === stored.tally) {
        return { applied: false, reason: "stale" };
      }
      stored.tally = o.tally;
      return { applied: true, reason: "poll-updated" };
    }
    // ID-7.
    const significant = stored.snapshot.content !== o.snapshot.content || stored.snapshot.media !== o.snapshot.media;
    if (significant && stored.history.length === 0) {
      stored.history.push({ snapshot: stored.snapshot, at: stored.published });
    }
    stored.snapshot = o.snapshot;
    stored.tally = o.tally;
    stored.version = iso(o.updated);
    if (significant) {
      stored.editedAt = iso(Math.min(o.updated, now));
      stored.history.push({ snapshot: o.snapshot, at: stored.editedAt });
      // VIS-1.
      if (o.uri === this.ids.s1 && !stored.withdrawn && this.boosts.some((b) => !b.withdrawn)) {
        this.notifications = this.notifications.filter((n) => !(n.type === "update" && n.status === o.uri));
        this.notifications.push({ sym: this.sym("n"), type: "update", status: o.uri, from: actor });
      }
    }
    return { applied: true, reason: significant ? "edited" : "updated" };
  }

  // ID-7.
  refetch(actor: string, served: Obj | "gone", now: number): void {
    if (served === "gone") {
      return;
    }
    const stored = this.statuses.get(served.uri);
    if (stored !== undefined && stored.author === actor) {
      this.update(actor, served, now);
    } else {
      this.create(actor, served, now, true);
    }
  }

  // ---- pin syncs (ID-7, RES-6) ----

  pinRows = new Map<string, "pending" | "refresh">();

  pinRead(uris: readonly string[]): void {
    this.pinRows = new Map(uris.map((uri) => [uri, this.statuses.has(uri) ? "refresh" : "pending"]));
  }

  // ID-7.
  pinFetch(actor: string, uri: string, served: Obj | { gone: 404 | 410 }, now: number): boolean {
    if (!this.pinRows.delete(uri)) {
      return false;
    }
    if (!("gone" in served)) {
      this.refetch(actor, served, now);
      return false;
    }
    return served.gone === 404 && this.removeGone(uri, now);
  }

  // ID-7.
  private removeGone(uri: string, now: number): boolean {
    const stored = this.statuses.get(uri);
    if (stored === undefined || stored.withdrawn) {
      return false;
    }
    this.jobs.push({ kind: "status", ref: uri, createdAt: now, key: null, doneAt: null });
    stored.withdrawn = true;
    stored.snapshot = { ...stored.snapshot, content: "" };
    return true;
  }

  // ---- replies walks (ID-7, RES-6) ----

  walkable(root: string): boolean {
    const stored = this.statuses.get(root);
    return stored !== undefined && !stored.withdrawn;
  }

  // ID-7.
  walkFetch(actor: string, root: string, uri: string, served: Obj | "gone", now: number): boolean {
    if (served === "gone") {
      return uri !== root && this.removeGone(uri, now);
    }
    const stored = this.statuses.get(uri);
    if (uri === root || stored === undefined || (stored.linked && stored.inReplyTo === root)) {
      this.refetch(actor, served, now);
    }
    return false;
  }

  // Whether L's search of `uri` shows it: L may see any of R's statuses that is stored and not hidden (VIS-1).
  shown(uri: string): boolean {
    const stored = this.statuses.get(uri);
    return stored !== undefined && !stored.withdrawn;
  }

  // ---- L's read of a poll (docs/mastodon-deviations.md "Polls", ID-7, RES-6) ----

  pollDue(uri: string, now: number): boolean {
    const stored = this.statuses.get(uri);
    const since = (t: number | null) => t === null || t < now - POLL_REFRESH_AFTER_MS;
    return this.shown(uri) && since(stored!.fetchedAt) && since(stored!.refreshAt);
  }

  reservePoll(uri: string, now: number): PollReservation | null {
    if (!this.pollDue(uri, now)) {
      return null;
    }
    const stored = this.statuses.get(uri)!;
    stored.refreshAt = now;
    stored.revision++;
    return { uri, revision: stored.revision };
  }

  refreshPoll(reservation: PollReservation, served: Obj, now: number): number | null {
    const stored = this.statuses.get(reservation.uri);
    if (this.shown(reservation.uri) && stored!.revision === reservation.revision) {
      this.update(stored!.author, served, now);
    }
    return this.shown(reservation.uri) ? this.statuses.get(reservation.uri)!.tally : null;
  }

  // ID-6, ID-7, RES-6, VIS-3.
  private delete(actor: string, msg: Msg & { type: "Delete" }, now: number): Answer & { jobsPending?: boolean } {
    const uri = msg.object;
    if (originOf(uri) !== originOf(actor)) {
      return { applied: false, reason: "foreign-object" };
    }
    const stored = this.statuses.get(uri);
    if (stored !== undefined && stored.author !== actor) {
      return { applied: false, reason: "not-author" };
    }
    if (stored === undefined) {
      return this.retract(actor, uri, now)
        ? { applied: true, reason: "retraction-recorded" }
        : { applied: false, reason: "retraction-cap" };
    }
    if (!this.canRetract(actor, uri, now)) {
      return { applied: false, reason: "retraction-cap", retry: true };
    }
    this.retract(actor, uri, now);
    this.retractions.set(this.key(ANY, uri), now + RETRACTION_TTL_MS);
    const first = !stored.withdrawn;
    let job = this.jobs.find((j) => j.kind === "status" && j.ref === uri && j.doneAt === null);
    if (first) {
      job = { kind: "status", ref: uri, createdAt: now, key: null, doneAt: null };
      this.jobs.push(job);
      stored.withdrawn = true;
      stored.snapshot = { ...stored.snapshot, content: "" };
      // VIS-3.
      const kept = this.boosts.filter((b) => !b.withdrawn);
      if (msg.proven && uri === this.ids.s1 && kept.length > 0) {
        this.keptAtForward = kept.map((b) => b.sym);
        this.record("Forward", uri, "waiting");
        return { applied: true, reason: "status-deleted", jobsPending: true };
      }
    }
    this.removal(job!, now);
    return { applied: true, reason: "status-deleted", jobsPending: false };
  }

  // RES-6.
  private removal(job: Job, now: number): void {
    const uri = job.ref;
    for (const intent of this.intents) {
      if (intent.type === "Forward" && intent.ref === uri && intent.stage === "waiting") {
        intent.stage = "staged";
      }
    }
    if (uri === this.ids.s1) {
      for (const boost of this.boosts) {
        if (boost.withdrawn) {
          this.stageUndo(boost.sym);
        } else {
          this.supersede("Announce", boost.sym);
          this.record("UndoAnnounce", boost.sym, "staged");
        }
      }
      this.boosts = [];
      this.favourite = null;
    }
    this.notifications = this.notifications.filter((n) => n.status !== uri);
    this.statuses.delete(uri);
    for (const reply of this.statuses.values()) {
      if (reply.inReplyTo === uri) {
        reply.linked = false;
      }
    }
    job.doneAt = now;
  }

  private stageUndo(boost: string): void {
    const undo = this.intents.find((i) => i.type === "UndoAnnounce" && i.ref === boost);
    if (undo !== undefined && undo.stage === "waiting") {
      undo.stage = "staged";
    }
  }

  runJobs(now: number): boolean {
    const pending = this.jobs
      .filter((j) => j.doneAt === null)
      .map((job) => {
        if (job.key === null) {
          throw new Error(`the job of ${job.ref} has no key bound`);
        }
        return { job, key: job.key };
      })
      .toSorted((a, b) => a.job.createdAt - b.job.createdAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const { job } of pending.slice(0, JOB_BATCHES_PER_ROUND)) {
      if (job.kind === "status") {
        this.removal(job, now);
      } else {
        this.stageUndo(job.ref);
        this.boosts = this.boosts.filter((b) => b.sym !== job.ref);
        job.doneAt = now;
      }
    }
    return pending.length > JOB_BATCHES_PER_ROUND;
  }

  // ---- L's API actions on s1 (ID-7's local reactions) ----

  private s1Visible(): boolean {
    const s1 = this.statuses.get(this.ids.s1);
    return s1 !== undefined && !s1.withdrawn;
  }

  favouriteS1(): { status: number; created: string | null } {
    if (!this.s1Visible()) {
      return { status: 404, created: null };
    }
    if (this.favourite !== null) {
      return { status: 200, created: null };
    }
    this.favourite = this.sym("fav");
    this.likes.push(this.favourite);
    this.record("Like", this.favourite, "expanded");
    return { status: 200, created: this.favourite };
  }

  // ID-7.
  unfavouriteS1(): number {
    const s1 = this.statuses.get(this.ids.s1);
    if (s1 === undefined) {
      return 404;
    }
    if (this.favourite !== null) {
      this.supersede("Like", this.favourite);
      this.record("UndoLike", this.favourite, "expanded");
      this.unliked.push(this.favourite);
      this.favourite = null;
    }
    return s1.withdrawn ? 404 : 200;
  }

  reblogS1(): { status: number; created: string | null } {
    if (!this.s1Visible()) {
      return { status: 404, created: null };
    }
    if (this.boosts.some((b) => !b.withdrawn)) {
      return { status: 200, created: null };
    }
    const sym = this.sym("boost");
    this.boosts.push({ sym, withdrawn: false });
    this.record("Announce", sym, "expanded");
    return { status: 200, created: sym };
  }

  // ID-7.
  unreblogS1(now: number): number {
    if (!this.s1Visible()) {
      return 404;
    }
    const kept = this.boosts.find((b) => !b.withdrawn);
    if (kept !== undefined) {
      kept.withdrawn = true;
      this.supersede("Announce", kept.sym);
      this.record("UndoAnnounce", kept.sym, "waiting");
      this.jobs.push({ kind: "boost", ref: kept.sym, createdAt: now, key: null, doneAt: null });
    }
    return 200;
  }

  // ---- outbound intents and their lanes (NET-2) ----

  private supersede(type: IntentType, ref: string): void {
    for (const intent of this.intents) {
      if (intent.type === type && intent.ref === ref) {
        intent.superseded = true;
      }
    }
  }

  private record(type: IntentType, ref: string, stage: Intent["stage"]): Intent {
    const intent: Intent = {
      seq: ++this.seq,
      type,
      ref,
      superseded: false,
      stage: stage === "expanded" ? "staged" : stage,
    };
    this.intents.push(intent);
    if (stage === "expanded") {
      this.expandAll();
    }
    return intent;
  }

  // NET-2.
  private expandAll(): void {
    for (const intent of this.intents.toSorted((a, b) => a.seq - b.seq)) {
      if (intent.stage === "staged") {
        this.expand(intent);
      }
    }
  }

  // VIS-3.
  private targets(intent: Intent): Lane[] {
    return intent.type === "Like" || intent.type === "UndoLike" ? ["remote"] : ["fans", "remote"];
  }

  private expand(intent: Intent): void {
    intent.stage = "expanded";
    for (const lane of this.targets(intent)) {
      const rows = this.lanes.get(lane)!;
      rows.push({ intent: intent.seq, state: rows.length === 0 ? "pending" : "queued", token: null, until: 0 });
    }
  }

  intentOf(seq: number): Intent {
    return this.intents.find((i) => i.seq === seq)!;
  }

  // VIS-30.
  private refused(intent: Intent): boolean {
    return intent.type === "Announce" && !this.statuses.has(this.ids.s1);
  }

  private settle(lane: Lane, row: Row): void {
    const rows = this.lanes.get(lane)!;
    rows.splice(rows.indexOf(row), 1);
    if (rows[0] !== undefined && rows[0].state === "queued") {
      rows[0].state = "pending";
    }
    const intent = this.intentOf(row.intent);
    if (intent.stage === "expanded" && LANES.every((l) => this.lanes.get(l)!.every((r) => r.intent !== intent.seq))) {
      this.intents = this.intents.filter((i) => i !== intent);
    }
  }

  claim(now: number, token: string, leaseMs: number): ClaimResult {
    this.expandAll();
    const result: ClaimResult = { leased: [], dropped: [] };
    const due = LANES.flatMap((lane) => {
      const head = this.lanes.get(lane)![0];
      return head !== undefined && (head.state === "pending" || (head.state === "leased" && head.until <= now))
        ? [{ lane, head }]
        : [];
    });
    for (const { lane, head } of due) {
      const intent = this.intentOf(head.intent);
      if (this.refused(intent)) {
        result.dropped.push(intent);
        this.settle(lane, head);
        continue;
      }
      head.state = "leased";
      head.token = token;
      head.until = now + leaseMs;
      result.leased.push({ lane, intent });
    }
    return result;
  }

  private leasedBy(lane: Lane, token: string): Row | undefined {
    return this.lanes.get(lane)!.find((r) => r.state === "leased" && r.token === token);
  }

  confirm(lane: Lane, token: string): { status: "send"; intent: Intent } | { status: "dropped" | "stale" } {
    const row = this.leasedBy(lane, token);
    if (row === undefined) {
      return { status: "stale" };
    }
    const intent = this.intentOf(row.intent);
    if (this.refused(intent)) {
      this.settle(lane, row);
      return { status: "dropped" };
    }
    return { status: "send", intent };
  }

  complete(lane: Lane, token: string): "delivered" | "stale" {
    const row = this.leasedBy(lane, token);
    if (row === undefined) {
      return "stale";
    }
    this.settle(lane, row);
    return "delivered";
  }

  quiet(): boolean {
    return (
      this.jobs.every((j) => j.doneAt !== null) &&
      this.intents.every((i) => i.stage === "expanded") &&
      LANES.every((lane) => this.lanes.get(lane)!.length === 0)
    );
  }
}

// Peer: R's server, Mastodon v4.7.5, as the author.

// ActivityPub::DeliveryWorker (app/workers/activitypub/delivery_worker.rb:11-20): 16 retries, the n-th after
// n**4 + 15 s, Sidekiq's jitter rand(10) * (n + 1) and Mastodon's rand(0.5 * n**4): at most this long in all.
export const RETRY_WINDOW_MS =
  Array.from({ length: 16 }, (_, n) => 1.5 * n ** 4 + 15 + 9 * (n + 1)).reduce((a, b) => a + b, 0) * 1000;

export type PeerStatus =
  | { state: "unposted" }
  | { state: "posted"; published: number; versions: { snapshot: Snapshot; at: number }[]; tally: number }
  | { state: "deleted"; published: number | null };

export type Sent = { msg: Msg; at: number };

export class Peer {
  readonly statuses = new Map<string, PeerStatus>();
  outbox: Sent[] = [];
  readonly sent: Sent[] = [];
  readonly delivered: Sent[] = [];
  // The time of its last write: Mastodon's times increase strictly (one second apart here).
  private last = 0;
  private readonly cache = new Map<string, { object: Obj; filledAt: number }>();
  private readonly polls = new Map<string, { due: number; changed: number }>();

  constructor(
    readonly actor: string,
    readonly uris: readonly string[],
    readonly parents: ReadonlyMap<string, string>,
  ) {
    for (const uri of uris) {
      this.statuses.set(uri, { state: "unposted" });
    }
  }

  private tick(now: number): number {
    this.last = Math.max(now, this.last + 1000);
    return this.last;
  }

  private send(msg: Msg, at: number): void {
    const sent = { msg, at };
    this.outbox.push(sent);
    this.sent.push(sent);
  }

  private object(uri: string, snapshot: Snapshot, tally: number, published: number, updated: number | null): Obj {
    return {
      uri,
      attributedTo: this.actor,
      snapshot,
      tally,
      published,
      updated,
      inReplyTo: this.parents.get(uri) ?? null,
    };
  }

  post(uri: string, snapshot: Snapshot, now: number): boolean {
    const parent = this.parents.get(uri);
    if (
      this.statuses.get(uri)!.state !== "unposted" ||
      (parent !== undefined && this.statuses.get(parent)!.state !== "posted")
    ) {
      return false;
    }
    const at = this.tick(now);
    this.statuses.set(uri, { state: "posted", published: at, versions: [{ snapshot, at }], tally: 0 });
    this.send({ type: "Create", id: `${uri}/activity`, object: this.object(uri, snapshot, 0, at, null) }, at);
    return true;
  }

  // UpdateStatusService: an edit with no change is refused (update_status_service.rb:124); any change, the sensitive
  // flag alone included (status.changed?, :175), sets edited_at to now (:126).
  edit(uri: string, snapshot: Snapshot, now: number): boolean {
    const status = this.statuses.get(uri)!;
    if (status.state !== "posted" || sameSnapshot(status.versions.at(-1)!.snapshot, snapshot)) {
      return false;
    }
    const at = this.tick(now);
    status.versions.push({ snapshot, at });
    this.send(
      {
        type: "Update",
        id: `${uri}#updates/${at}`,
        object: this.object(uri, snapshot, status.tally, status.published, at),
      },
      at,
    );
    return true;
  }

  // VoteService schedules DistributePollUpdateWorker (vote_service.rb:48), whose `lock: :until_executed`
  // (distribute_poll_update_worker.rb:7) folds a vote while one waits into that job: the due time is kept.
  vote(uri: string, now: number): boolean {
    const status = this.statuses.get(uri)!;
    if (status.state !== "posted") {
      return false;
    }
    const at = this.tick(now);
    status.tally++;
    const due = this.polls.get(uri)?.due ?? at + POLL_UPDATE_DELAY_MS;
    this.polls.set(uri, { due, changed: at });
    return true;
  }

  // DistributePollUpdateWorker#perform (distribute_poll_update_worker.rb:9-22): Status.find's default scope leaves a
  // deleted status out, so it sends nothing; else an Update of the status as it is then. Mastodon names it `#updates/`;
  // `#votes/` here tells it from an edit's.
  distribute(now: number): void {
    for (const [uri, job] of [...this.polls].toSorted((a, b) => a[1].due - b[1].due)) {
      if (job.due > now) {
        continue;
      }
      this.polls.delete(uri);
      const status = this.statuses.get(uri)!;
      if (status.state === "posted") {
        const last = status.versions.at(-1)!;
        const updated = status.versions.length > 1 ? last.at : null;
        this.send(
          {
            type: "Update",
            id: `${uri}#votes/${job.changed}`,
            object: this.object(uri, last.snapshot, status.tally, status.published, updated),
          },
          job.due,
        );
      }
    }
  }

  delete(uri: string, now: number, proven: boolean): boolean {
    const status = this.statuses.get(uri)!;
    if (status.state === "deleted") {
      return false;
    }
    const at = this.tick(now);
    this.statuses.set(uri, { state: "deleted", published: status.state === "posted" ? status.published : null });
    this.send({ type: "Delete", id: `${uri}#delete`, object: uri, proven }, at);
    return true;
  }

  // StatusesController#show (statuses_controller.rb:35): a deleted status answers 404 before render_with_cache is read
  // (cache_concern.rb:31-32), else the cached body until RENDER_CACHE_MS after its render, unrefreshed.
  serve(uri: string, now: number): Obj | "gone" {
    const status = this.statuses.get(uri)!;
    if (status.state !== "posted") {
      return "gone";
    }
    const cached = this.cache.get(uri);
    if (cached !== undefined && now < cached.filledAt + RENDER_CACHE_MS) {
      return cached.object;
    }
    const last = status.versions.at(-1)!;
    const object = this.object(
      uri,
      last.snapshot,
      status.tally,
      status.published,
      status.versions.length > 1 ? last.at : null,
    );
    this.cache.set(uri, { object, filledAt: now });
    return object;
  }

  take(index: number): Sent {
    const [sent] = this.outbox.splice(index, 1);
    this.delivered.push(sent!);
    return sent!;
  }

  oldest(now: number): number {
    return this.outbox.reduce((age, s) => Math.max(age, now - s.at), 0);
  }

  final(uri: string): { snapshot: Snapshot; version: string } | null {
    const status = this.statuses.get(uri)!;
    if (status.state !== "posted") {
      return null;
    }
    const last = status.versions.at(-1)!;
    return { snapshot: last.snapshot, version: iso(last.at) };
  }
}

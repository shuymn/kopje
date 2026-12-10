// The follow lifecycle between a local account L and a remote account R as two reference models in plain TypeScript
// (test/follow-lifecycle.test.ts drives the Store against them): Policy, written from docs/threat-model.md (ID-7,
// NET-2, VIS-13, the accepted risks) and docs/mastodon-deviations.md, never from src/; and Peer, R's Mastodon v4.7.5
// server, each rule citing the source it models. A change to a follow-lifecycle rule in docs/threat-model.md
// changes this file with it.

export type Edge = { state: "pending" | "accepted"; uri: string } | null;
// R's follow of L: its uri is null for a follow stored without a Follow id (an imported one).
export type RemoteEdge = { state: "pending" | "accepted"; uri: string | null } | null;

// NET-2: "the POST timeout (30 s) is shorter than the lease (60 s)".
export const LEASE_MS = 60_000;
// The most attempts a delivery gets: a run that reaches it has failed its eventual-delivery assumption.
export const ATTEMPTS_BOUND = 15;

// NET-2: claims serialize each lane; the head is pending or leased, every row behind it queued.
export type Head = { kind: "pending"; dueAt: number } | { kind: "leased"; token: string; until: number };

export type IntentType = "Follow" | "Undo" | "Accept" | "Reject" | "Block" | "Update";

export type Intent = {
  seq: number;
  type: IntentType;
  // What identifies the activity: a Follow's or a Block's own id, else the id of the activity it undoes or answers;
  // null for L's profile Update, which only holds its place in the lane.
  ref: string | null;
  undoes: "Follow" | "Block" | null;
  subject: string | null;
  answer: boolean;
  retracts: boolean;
  superseded: boolean;
  head: Head | null;
  attempts: number;
};

export type Answer = { applied: boolean; reason: string };

export type InboundRef = {
  id: string | null;
  type: string | null;
  actor: string | null;
  object: string | null;
};

export type Inbound =
  | { type: "Follow"; id: string; object: string }
  | { type: "Block"; id: string; object: string }
  | { type: "Undo"; id: string; object: InboundRef }
  | { type: "Accept"; id: string; object: InboundRef }
  | { type: "Reject"; id: string; object: InboundRef };

// ID-7: a Misskey pair id names every generation of a follow.
export const pairShaped = (id: string): boolean => /^\/follows\/[^/]+\/[^/]+$/.test(URL.parse(id)?.pathname ?? "");

// NET-2: the pair shape is tested on ids of at most 4,096 bytes.
export const PAIR_SHAPE_BYTES = 4096;
const utf8 = new TextEncoder();

// VIS-30 (docs/visibility.md, "Held handshakes").
export const HANDSHAKE_RECHECK_MS = 5 * 60_000;

const sameEdge = (a: RemoteEdge, b: RemoteEdge) => a?.state === b?.state && a?.uri === b?.uri;

export class Policy {
  private rlEdge: RemoteEdge = null;
  private lrEdge: Edge = null;
  // VIS-30: the held handshake of each edge, when its replay next reads availability.
  heldLR: number | null = null;
  heldRL: number | null = null;
  // VIS-30 (docs/visibility.md "Held Rejects"): the held Reject of R's request.
  heldReject: { ref: string | null; checkAt: number } | null = null;
  blockRL: string | null = null;
  blockLR: string | null = null;
  locked = false;
  retracted = new Set<string>();
  notifications = new Set<"follow" | "follow_request">();
  lane: Intent[] = [];
  unlockJob = false;
  // Every follow and block id L has used, and every answer id recorded (ID-7: none is recorded twice).
  private readonly localIds = new Set<string>();
  private readonly answerIds = new Set<string>();
  private seq = 0;

  // unavailable (R38): the send-time check refuses every row to R now; a retraction is never dropped.
  constructor(
    readonly lUri: string,
    readonly rUri: string,
    readonly unavailable: () => boolean = () => false,
  ) {}

  get rl(): RemoteEdge {
    return this.rlEdge;
  }

  set rl(edge: RemoteEdge) {
    if (!sameEdge(this.rlEdge, edge)) {
      this.heldRL = null;
    }
    if (edge !== null) {
      this.heldReject = null;
    }
    this.rlEdge = edge;
  }

  get lr(): Edge {
    return this.lrEdge;
  }

  set lr(edge: Edge) {
    if (!sameEdge(this.lrEdge, edge)) {
      this.heldLR = null;
    }
    this.lrEdge = edge;
  }

  get followers(): number {
    return this.rl?.state === "accepted" ? 1 : 0;
  }

  get following(): number {
    return this.lr?.state === "accepted" ? 1 : 0;
  }

  // ID-7: recorded as retracted, only ids of R's own origin.
  private retract(uri: string): void {
    this.retracted.add(uri);
  }

  // ID-7: a pair-shaped Follow id is never recorded as retracted, nor a Follow stored without an id.
  private retractFollow(uri: string | null): void {
    if (uri !== null && !pairShaped(uri)) {
      this.retract(uri);
    }
  }

  // NET-2: a lane is (actor, inbox origin); everything L sends R's server is one lane, delivered in order.
  private promote(now: number): void {
    const head = this.lane[0];
    if (head !== undefined && head.head === null) {
      head.head = { kind: "pending", dueAt: now };
    }
  }

  private remove(intent: Intent, now: number): void {
    const index = this.lane.indexOf(intent);
    this.lane.splice(index, 1);
    if (index === 0) {
      this.promote(now);
    }
  }

  private record(
    now: number,
    input: Pick<Intent, "type" | "ref" | "subject"> & {
      undoes?: Intent["undoes"];
      answer?: boolean;
      retracts?: boolean;
      replayed?: boolean;
    },
  ): void {
    const answer = input.answer === true;
    // ID-7: an answer's id derives from the Follow it answers, so a pair id answers each generation under one id.
    if (answer && input.replayed !== true && (input.ref === null || !pairShaped(input.ref))) {
      const key = `${input.type} ${input.ref}`;
      if (this.answerIds.has(key)) {
        throw new Error(`policy: the ${key} answer is recorded twice (ID-7)`);
      }
      this.answerIds.add(key);
    }
    const retracts = input.retracts === true;
    // VIS-13, NET-2: a retraction supersedes every earlier activity about its object.
    if (retracts && input.subject !== null) {
      for (const earlier of this.lane) {
        if (earlier.subject === input.subject) {
          earlier.superseded = true;
        }
      }
    }
    // A profile Update replaces the Updates still waiting for the same server, so it delivers only the latest.
    if (input.type === "Update") {
      for (const earlier of this.lane.filter((i) => i.type === "Update" && i.head?.kind !== "leased")) {
        this.remove(earlier, now);
      }
    }
    const { replayed: _, ...intent } = input;
    this.lane.push({
      ...intent,
      undoes: input.undoes ?? null,
      seq: ++this.seq,
      answer,
      retracts,
      superseded: false,
      head: null,
      attempts: 0,
    });
    this.promote(now);
  }

  private answerOf(kind: "Accept" | "Reject", followUri: string | null, now: number, withdraws = false): void {
    this.record(now, {
      type: kind,
      ref: followUri,
      subject: followUri,
      answer: true,
      retracts: withdraws,
    });
  }

  // NET-2: a remote Follow cancels the unleased answers of its pair it replaces. Returns the answers it caught.
  private cancelAnswers(now: number, replaces: (answer: Intent) => boolean): Intent[] {
    const caught = this.lane.filter((i) => i.answer && replaces(i));
    for (const intent of caught) {
      if (intent.head?.kind === "leased") {
        intent.superseded = true;
      } else {
        this.remove(intent, now);
      }
    }
    return caught;
  }

  private undoOf(id: string, undoes: "Follow" | "Block", now: number): void {
    this.record(now, { type: "Undo", ref: id, subject: id, undoes, retracts: true });
  }

  // How the local account's follow notifications go with the follow (Mastodon destroys them with it).
  private dropFollowNotifications(): void {
    this.notifications.delete("follow");
    this.notifications.delete("follow_request");
  }

  // VIS-13: a local block's Undo and Reject; the ended remote Follow is recorded as retracted (ID-7).
  private endRemoteFollow(now: number): void {
    if (this.rl === null) {
      return;
    }
    this.retractFollow(this.rl.uri);
    this.answerOf("Reject", this.rl.uri, now, this.rl.state === "accepted");
    this.rl = null;
    this.dropFollowNotifications();
  }

  private endLocalFollow(now: number): void {
    if (this.lr === null) {
      return;
    }
    this.undoOf(this.lr.uri, "Follow", now);
    this.lr = null;
  }

  private fresh(uri: string, kind: "follows" | "blocks"): void {
    if (!uri.startsWith(`${this.lUri}#${kind}/`) || this.localIds.has(uri)) {
      throw new Error(`policy: ${uri} is not a fresh ${kind} id of L`);
    }
    this.localIds.add(uri);
  }

  // ---- Inbound activities of R (ID-7, VIS-13, NET-2) ----

  receive(activity: Inbound, now: number): Answer & { caught?: Intent[] } {
    switch (activity.type) {
      case "Follow":
        return this.follow(activity.id, now);
      case "Block":
        return this.block(activity.id, now);
      case "Undo":
        return this.undo(activity.object, now);
      case "Accept":
        return this.accept(activity.object);
      case "Reject":
        return this.reject(activity.object);
    }
  }

  private follow(id: string, now: number): Answer & { caught?: Intent[] } {
    if (this.retracted.has(id)) {
      return { applied: false, reason: "retracted" };
    }
    // VIS-13, R21: a follower that blocks the target is taken (follow.rb:18), but no notification of it is written
    // (docs/mastodon-deviations.md).
    const notify = this.blockRL === null;
    // VIS-13, ID-7, NET-2: while the block lasts a remote Follow is answered with a Reject, its id recorded.
    if (this.blockLR !== null) {
      this.retractFollow(id);
      this.answerOf("Reject", id, now);
      return { applied: true, reason: "follow-rejected" };
    }
    if (this.rl?.uri === id) {
      return { applied: false, reason: "duplicate" };
    }
    // NET-2: the answers of that generation it replaces.
    const current = this.rl?.uri ?? null;
    const caught = this.cancelAnswers(
      now,
      (answer) =>
        answer.type !== "Reject" ||
        answer.superseded ||
        answer.ref === null ||
        answer.ref === id ||
        (current !== null && answer.ref === current) ||
        (utf8.encode(answer.ref).byteLength <= PAIR_SHAPE_BYTES && pairShaped(answer.ref)),
    );
    if (this.rl !== null) {
      // ID-7: a new generation; the superseded id is recorded as retracted.
      this.retractFollow(this.rl.uri);
      this.rl = { state: this.rl.state, uri: id };
      if (this.rl.state === "pending") {
        return { applied: true, reason: "follow-request-updated", caught };
      }
      this.answerOf("Accept", id, now);
      return { applied: true, reason: "follow-reaccepted", caught };
    }
    if (this.locked) {
      this.rl = { state: "pending", uri: id };
      if (notify) {
        this.notifications.add("follow_request");
      }
      return { applied: true, reason: "follow-requested", caught };
    }
    this.rl = { state: "accepted", uri: id };
    this.answerOf("Accept", id, now);
    if (notify) {
      this.notifications.add("follow");
    }
    return { applied: true, reason: "followed", caught };
  }

  private block(id: string, now: number): Answer {
    if (this.retracted.has(id)) {
      return { applied: false, reason: "retracted" };
    }
    if (this.blockRL !== null) {
      if (this.blockRL === id) {
        return { applied: false, reason: "duplicate" };
      }
      // ID-7: "A Block that takes a new id records its old id as retracted first".
      this.retract(this.blockRL);
      this.blockRL = id;
      return { applied: true, reason: "block-updated" };
    }
    // VIS-13: as Mastodon's Block handler (block.rb:14-16).
    if (this.rl?.state === "accepted") {
      this.endRemoteFollow(now);
    }
    this.endLocalFollow(now);
    this.blockRL = id;
    return { applied: true, reason: "blocked" };
  }

  // ID-6, ID-7: an Undo, typed or untyped.
  private undo(ref: InboundRef, now: number): Answer & { caught?: Intent[] } {
    if (ref.actor !== null && ref.actor !== this.rUri) {
      return { applied: false, reason: "not-own" };
    }
    const id = ref.id;
    if (id === null) {
      return { applied: false, reason: "unknown-object" };
    }
    if (ref.type === "Follow" || ref.type === "Block") {
      return this.undoTyped(id, ref.type, ref.object, now);
    }
    if (ref.type === "Accept") {
      return this.undoAccept(ref.object);
    }
    if (ref.type !== null) {
      throw new Error(`policy: an Undo of ${ref.type} is not modelled`);
    }
    // NET-2: an Undo of a Follow cancels and supersedes the answers of the generation it undoes.
    const named = ref.object === this.lUri || this.lane.some((i) => i.answer && i.ref === id);
    if (this.retracted.has(id)) {
      return { applied: false, reason: "retracted", caught: this.undoneAnswers(id, named, now) };
    }
    const followMatch = this.rl !== null && this.rl.uri === id;
    const undoesBlock = !followMatch && this.blockRL === id;
    const caught = undoesBlock ? [] : this.undoneAnswers(id, named || followMatch, now);
    let undone = false;
    if (followMatch) {
      this.rl = null;
      this.dropFollowNotifications();
      undone = true;
    } else if (undoesBlock) {
      this.blockRL = null;
      undone = true;
    }
    if (undoesBlock) {
      this.retract(id);
    } else {
      this.retractFollow(id);
    }
    return { applied: true, reason: undone ? "undone" : "retraction-recorded", caught };
  }

  // NET-2: the answers of the generation an Undo of a Follow `id` undoes.
  private undoneAnswers(id: string, ofPair: boolean, now: number, ended: RemoteEdge = null): Intent[] {
    const known = ofPair || this.heldReject?.ref === id;
    if (this.heldReject !== null && (this.heldReject.ref === id || (known && pairShaped(id)))) {
      this.heldReject = null;
    }
    return this.cancelAnswers(
      now,
      (answer) =>
        (known && pairShaped(id)) ||
        answer.ref === id ||
        (ended !== null &&
          (ended.uri === null ? answer.type === "Accept" && answer.ref === null : answer.ref === ended.uri)),
    );
  }

  // ID-6, ID-7: a typed Undo ends R's edge to L by the pair, unless the undone id has a live retraction.
  private undoTyped(
    id: string,
    type: "Follow" | "Block",
    object: string | null,
    now: number,
  ): Answer & { caught?: Intent[] } {
    if (object !== this.lUri) {
      return { applied: false, reason: "unknown-target" };
    }
    if (this.retracted.has(id)) {
      return {
        applied: false,
        reason: "retracted",
        caught: type === "Follow" ? this.undoneAnswers(id, true, now) : [],
      };
    }
    if (type === "Block") {
      const ended = this.blockRL;
      this.blockRL = null;
      this.retract(id);
      if (ended !== null) {
        this.retract(ended);
      }
      return { applied: true, reason: ended === null ? "retraction-recorded" : "undone", caught: [] };
    }
    const ended = this.rl;
    const caught = this.undoneAnswers(id, true, now, ended);
    if (ended !== null) {
      this.rl = null;
      this.dropFollowNotifications();
    }
    this.retractFollow(id);
    this.retractFollow(ended?.uri ?? null);
    return { applied: true, reason: ended === null ? "retraction-recorded" : "undone", caught };
  }

  // ID-6, ID-7, VIS-30: R's Undo of its Accept of L's Follow, as Mastodon's undo_accept.
  private undoAccept(followUri: string | null): Answer {
    if (this.lr === null || this.lr.state !== "accepted" || followUri === null || this.lr.uri !== followUri) {
      return { applied: false, reason: "unknown-follow" };
    }
    this.lr = { state: "pending", uri: this.lr.uri };
    for (const intent of this.lane) {
      if (intent.type === "Follow" && intent.ref === followUri) {
        intent.superseded = true;
      }
    }
    return { applied: true, reason: "follow-unaccepted" };
  }

  // ID-6: only the followed side answers our Follow, by its id (every follow of L names one).
  private accept(ref: InboundRef): Answer {
    if (ref.object !== null && ref.object !== this.rUri) {
      return { applied: false, reason: "not-target" };
    }
    if (this.lr === null || this.lr.uri !== ref.id) {
      return { applied: false, reason: "unknown-follow" };
    }
    if (this.lr.state === "accepted") {
      return { applied: false, reason: "duplicate" };
    }
    this.lr = { state: "accepted", uri: this.lr.uri };
    return { applied: true, reason: "follow-accepted" };
  }

  private reject(ref: InboundRef): Answer {
    if (ref.object !== null && ref.object !== this.rUri) {
      return { applied: false, reason: "not-target" };
    }
    if (this.lr === null || this.lr.uri !== ref.id) {
      return { applied: false, reason: "unknown-follow" };
    }
    this.lr = null;
    return { applied: true, reason: "follow-rejected" };
  }

  // ---- L's actions through the API ----

  // VIS-13, R21: no follow across a block either way; an existing follow only changes its options.
  localFollow(now: number, uri: () => string): number {
    if (this.blockLR !== null || this.blockRL !== null) {
      return 403;
    }
    if (this.lr === null) {
      const id = uri();
      this.fresh(id, "follows");
      this.lr = { state: "pending", uri: id };
      this.record(now, { type: "Follow", ref: id, subject: id });
    }
    return 200;
  }

  localUnfollow(now: number): number {
    this.endLocalFollow(now);
    return 200;
  }

  // The answer, then the follow notification Mastodon's controller queues (follow_requests_controller.rb:16).
  authorize(now: number): number {
    const status = this.acceptRequest(now);
    if (status === 200 && this.blockRL === null) {
      this.notifications.add("follow");
    }
    return status;
  }

  // The answer the authorize API and the unlock job share (answerPendingFollow).
  private acceptRequest(now: number): number {
    if (this.rl?.state !== "pending") {
      return 404;
    }
    this.rl = { state: "accepted", uri: this.rl.uri };
    this.notifications.delete("follow_request");
    this.answerOf("Accept", this.rl.uri, now);
    return 200;
  }

  // ID-7.
  rejectRequest(now: number): number {
    if (this.rl?.state !== "pending") {
      return 404;
    }
    this.retractFollow(this.rl.uri);
    this.answerOf("Reject", this.rl.uri, now);
    this.rl = null;
    this.notifications.delete("follow_request");
    return 200;
  }

  // remove_from_followers ends an accepted follow as a block ends it; a pending request is left alone.
  removeFromFollowers(now: number): number {
    if (this.rl?.state === "accepted") {
      this.endRemoteFollow(now);
    }
    return 200;
  }

  localBlock(now: number, uri: () => string): number {
    if (this.blockLR === null) {
      this.endLocalFollow(now);
      this.endRemoteFollow(now);
      const id = uri();
      this.fresh(id, "blocks");
      this.blockLR = id;
      this.record(now, { type: "Block", ref: id, subject: id });
    }
    return 200;
  }

  // VIS-13.
  localUnblock(now: number): number {
    if (this.blockLR !== null) {
      this.undoOf(this.blockLR, "Block", now);
      this.blockLR = null;
    }
    return 200;
  }

  // docs/mastodon-deviations.md: unlocking accepts the pending requests as a job; relocking stops it.
  lock(locked: boolean, now: number): number {
    const was = this.locked;
    this.locked = locked;
    if (locked) {
      this.unlockJob = false;
    } else if (was && this.rl?.state === "pending") {
      this.unlockJob = true;
    }
    if (locked !== was) {
      for (const earlier of this.lane.filter((i) => i.type === "Update")) {
        earlier.superseded = true;
      }
      if (this.rl?.state === "accepted") {
        this.record(now, { type: "Update", ref: null, subject: null });
      }
    }
    return 200;
  }

  // It writes no notification, as Mastodon's AuthorizeFollowWorker.
  unlockRound(now: number): boolean {
    if (!this.unlockJob) {
      return false;
    }
    this.unlockJob = false;
    return !this.locked && this.acceptRequest(now) === 200;
  }

  // ---- R38's severing of one follow ----

  sever(side: "out" | "in", now: number): Intent | null {
    const before = this.lane.length;
    if (side === "in") {
      this.endLocalFollow(now);
    } else if (this.rl?.state === "accepted") {
      this.endRemoteFollow(now);
    } else if (this.rl !== null) {
      this.retractFollow(this.rl.uri);
      this.rl = null;
      this.dropFollowNotifications();
    }
    return this.lane.length > before ? this.lane.at(-1)! : null;
  }

  // ---- Deliveries (NET-2) ----

  private leased(token: string): Intent | undefined {
    const head = this.lane[0];
    return head?.head?.kind === "leased" && head.head.token === token ? head : undefined;
  }

  claim(now: number, token: string): { leased: Intent | null; dropped: Intent | null; gaveUp: Intent | null } {
    const head = this.lane[0];
    const none = { leased: null, dropped: null, gaveUp: null };
    if (head?.head == null) {
      return none;
    }
    const due = head.head.kind === "pending" ? head.head.dueAt <= now : head.head.until <= now;
    if (!due) {
      return none;
    }
    const refused = !head.retracts && this.unavailable();
    if (refused || (head.answer && head.superseded)) {
      if (refused) {
        this.hold(head, now);
      }
      this.remove(head, now);
      return { ...none, dropped: head };
    }
    if (head.attempts >= ATTEMPTS_BOUND) {
      return { ...none, gaveUp: head };
    }
    head.head = { kind: "leased", token, until: now + LEASE_MS };
    head.attempts++;
    return { ...none, leased: head };
  }

  // NET-2: completion and confirmation require the current lease token.
  confirm(token: string, now: number): { status: "send"; intent: Intent } | { status: "stale" | "dropped" } {
    const intent = this.leased(token);
    if (intent === undefined) {
      return { status: "stale" };
    }
    // A superseded answer is stale before the send-time check is read (deliveries.ts confirmDelivery).
    const stale = intent.answer && intent.superseded;
    if (stale || (!intent.retracts && this.unavailable())) {
      if (!stale) {
        this.hold(intent, now);
      }
      this.remove(intent, now);
      return { status: "dropped" };
    }
    return { status: "send", intent };
  }

  // VIS-30: a refused row holds its follow when it is that follow's owed handshake.
  private hold(intent: Intent, now: number): void {
    if (intent.superseded || intent.retracts) {
      return;
    }
    if (intent.type === "Follow" && this.lr?.state === "pending" && this.lr.uri === intent.ref) {
      this.heldLR = now + HANDSHAKE_RECHECK_MS;
    } else if (
      intent.type === "Accept" &&
      intent.answer &&
      this.rl?.state === "accepted" &&
      this.rl.uri === intent.ref
    ) {
      this.heldRL = now + HANDSHAKE_RECHECK_MS;
    } else if (intent.type === "Reject" && intent.answer && this.rl === null) {
      this.heldReject = { ref: intent.ref, checkAt: now + HANDSHAKE_RECHECK_MS };
    }
  }

  replay(side: "lr" | "rl" | "reject", now: number): void {
    if (side === "reject") {
      const ref = this.heldReject!.ref;
      this.heldReject = null;
      this.record(now, { type: "Reject", ref, subject: ref, answer: true, replayed: true });
    } else if (side === "lr") {
      const edge = this.lr!;
      this.heldLR = null;
      this.record(now, { type: "Follow", ref: edge.uri, subject: edge.uri });
    } else {
      const edge = this.rl!;
      this.heldRL = null;
      this.record(now, { type: "Accept", ref: edge.uri, subject: edge.uri, answer: true, replayed: true });
    }
  }

  complete(
    token: string,
    delivered: boolean,
    now: number,
    retryAt: number | null,
  ): "delivered" | "retry" | "dropped" | "stale" {
    const intent = this.leased(token);
    if (intent === undefined) {
      return "stale";
    }
    if (delivered) {
      this.remove(intent, now);
      return "delivered";
    }
    if (intent.answer && intent.superseded) {
      this.remove(intent, now);
      return "dropped";
    }
    if (retryAt === null || retryAt <= now) {
      throw new Error("policy: a retry must be due later");
    }
    intent.head = { kind: "pending", dueAt: retryAt };
    return "retry";
  }
}

// ---- Peer: R's server, Mastodon v4.7.5 ----

export type PeerEdge = { state: "requested" | "accepted"; uri: string } | null;

// Six hours, activity.rb:102-104 (delete_later!).
export const UNDO_CACHE_MS = 6 * 60 * 60 * 1000;

export type PeerMessage = { seq: number; activity: Inbound };

export type Body = {
  type: string;
  id: string;
  actor?: string;
  object: string | { id?: string; type?: string; actor?: string; object?: string };
};

export type PeerEvents = {
  // block.rb:16: Kopje's Block dropped R's request g (RejectFollowService, nothing sent).
  blockDroppedRequest: Set<string>;
  // accept.rb:23 and reject.rb:24: the receptions (by the tag their sender gave each, receive) of answers of other
  // generations applied to R's request or follow g by the account pair.
  pairAnswer: Map<string, Set<string>>;
  // refollow_worker.rb:19-26: R's follow g dropped by a refollow whose replacement FollowService refused (nothing
  // sent).
  refusedRefollow: Set<string>;
  // follow.rb:9: a Follow of L's that a cached Undo suppressed.
  undoBeforeFollow: number;
  // A Follow of L's processed again after an Undo removed that very follow: the follow is recreated.
  replayAfterUndo: Set<string>;
  // The id named by the typed Undo that ended L's follow (undo.rb:89-101) and block (:116-126), matched by the pair.
  undoEnded: { follow: string | null; block: string | null };
  // The ids named by a typed Undo that ended a different follow or block of L's (by the pair): no cached Undo then
  // suppresses the named Follow or Block (activity.rb:98-104), which applies when it is processed later.
  undoNamedOther: { follow: Set<string>; block: Set<string> };
};

export class Peer {
  rl: PeerEdge = null;
  rBlocks: string | null = null;
  locked = false;
  private lrEdge: PeerEdge = null;
  private lBlock: string | null = null;
  // AuthorizeFollowWorker jobs, each for L's request (update_account_service.rb:25-31).
  jobs = 0;
  // delete_upon_arrival keys (activity.rb:98-104): the undone object's id and its expiry.
  readonly cache = new Map<string, number>();
  outbox: PeerMessage[] = [];
  inbox: { seq: number; body: Body; tag: string }[] = [];
  readonly sent: PeerMessage[] = [];
  readonly events: PeerEvents = {
    blockDroppedRequest: new Set(),
    pairAnswer: new Map(),
    refusedRefollow: new Set(),
    undoBeforeFollow: 0,
    replayAfterUndo: new Set(),
    undoEnded: { follow: null, block: null },
    undoNamedOther: { follow: new Set(), block: new Set() },
  };
  lastRGeneration: string | null = null;
  readonly generations: string[] = [];
  // L's follow ids an Undo removed at R's server (the follow it removed, whatever id the Undo named).
  private readonly undoneLocal = new Set<string>();
  private n = 0;
  private seq = 0;

  constructor(
    readonly origin: string,
    readonly rUri: string,
    readonly lUri: string,
  ) {}

  get lr(): PeerEdge {
    return this.lrEdge;
  }

  set lr(edge: PeerEdge) {
    this.lrEdge = edge;
    this.events.undoEnded.follow = null;
  }

  get lBlocks(): string | null {
    return this.lBlock;
  }

  set lBlocks(uri: string | null) {
    this.lBlock = uri;
    this.events.undoEnded.block = null;
  }

  private id(kind: string): string {
    return `${this.origin}/peer/${kind}/${++this.n}`;
  }

  private send(activity: Inbound): void {
    const message = { seq: ++this.seq, activity };
    this.outbox.push(message);
    this.sent.push(message);
  }

  private ref(id: string, type: string, actor: string, object: string): InboundRef {
    return { id, type, actor, object };
  }

  // UnfollowService#send_undo_follow (unfollow_service.rb:62-64, UndoFollowSerializer).
  private sendUndoFollow(uri: string): void {
    this.send({ type: "Undo", id: `${uri}/undo`, object: this.ref(uri, "Follow", this.rUri, this.lUri) });
  }

  // A Reject of L's follow (RejectFollowSerializer of L's request or follow, named by its uri).
  private sendReject(uri: string): void {
    this.send({ type: "Reject", id: this.id("rejects"), object: this.ref(uri, "Follow", this.lUri, this.rUri) });
  }

  private sendAccept(uri: string): void {
    this.send({ type: "Accept", id: this.id("accepts"), object: this.ref(uri, "Follow", this.lUri, this.rUri) });
  }

  private cached(uri: string, now: number): boolean {
    const expiry = this.cache.get(uri);
    return expiry !== undefined && expiry > now;
  }

  // ---- R's actions ----

  // FollowService (follow_service.rb:23-44): refused while either blocks the other; an existing follow or request only
  // changes its options; a remote target always gets a request (activitypub?, line 39) and the Follow.
  follow(): boolean {
    if (this.rl !== null || this.rBlocks !== null || this.lBlocks !== null) {
      return false;
    }
    const uri = this.id("follows");
    this.rl = { state: "requested", uri };
    this.lastRGeneration = uri;
    this.generations.push(uri);
    this.send({ type: "Follow", id: uri, object: this.lUri });
    return true;
  }

  // RefollowWorker (refollow_worker.rb:12-26): R's accepted follow is dropped locally (unfollow!, no Undo), then
  // FollowService runs; a refusal (following_not_allowed?, follow_service.rb:56-58: either blocks the other) is
  // rescued and sends nothing.
  refollow(): boolean {
    if (this.rl?.state !== "accepted") {
      return false;
    }
    const dropped = this.rl.uri;
    this.rl = null;
    if (!this.follow()) {
      this.events.refusedRefollow.add(dropped);
    }
    return true;
  }

  // UnfollowService (unfollow_service.rb:18-60): the follow or the request goes, with an Undo.
  unfollow(): boolean {
    if (this.rl === null) {
      return false;
    }
    const uri = this.rl.uri;
    this.rl = null;
    this.sendUndoFollow(uri);
    return true;
  }

  // BlockService (block_service.rb:6-22, :26-30): R's follow undone, L's follow rejected; nothing guards a block R
  // already holds (accounts_controller.rb:54-57), so the cleanup runs again and the Block is resent under its id.
  block(): boolean {
    if (this.rl?.state === "accepted") {
      this.unfollow();
    }
    if (this.lr !== null) {
      const uri = this.lr.uri;
      this.lr = null;
      this.sendReject(uri);
    }
    this.rBlocks ??= this.id("blocks");
    this.send({ type: "Block", id: this.rBlocks, object: this.lUri });
    return true;
  }

  // UnblockService (unblock_service.rb:6-12, UndoBlockSerializer).
  unblock(): boolean {
    if (this.rBlocks === null) {
      return false;
    }
    const uri = this.rBlocks;
    this.rBlocks = null;
    this.send({ type: "Undo", id: `${uri}/undo`, object: this.ref(uri, "Block", this.rUri, this.lUri) });
    return true;
  }

  // AuthorizeFollowService (authorize_follow_service.rb:6-16): L's request becomes a follow, with an Accept.
  authorize(): boolean {
    if (this.lr?.state !== "requested") {
      return false;
    }
    this.lr = { state: "accepted", uri: this.lr.uri };
    this.sendAccept(this.lr.uri);
    return true;
  }

  // RejectFollowService (reject_follow_service.rb:6-11).
  reject(): boolean {
    if (this.lr?.state !== "requested") {
      return false;
    }
    const uri = this.lr.uri;
    this.lr = null;
    this.sendReject(uri);
    return true;
  }

  // RemoveFromFollowersService (remove_from_followers_service.rb:6-12): L's accepted follow goes, with a Reject.
  removeFollower(): boolean {
    if (this.lr?.state !== "accepted") {
      return false;
    }
    const uri = this.lr.uri;
    this.lr = null;
    this.sendReject(uri);
    return true;
  }

  // UpdateAccountService (update_account_service.rb:7-13, 25-31): an unlock queues one AuthorizeFollowWorker per
  // pending request; relocking cancels none, and the worker does not read `locked`.
  lock(locked: boolean): void {
    if (this.locked && !locked && this.lr?.state === "requested") {
      this.jobs++;
    }
    this.locked = locked;
  }

  // AuthorizeFollowWorker (authorize_follow_worker.rb:6-13): a request gone since is rescued (RecordNotFound).
  runJob(): boolean {
    if (this.jobs === 0) {
      return false;
    }
    this.jobs--;
    return this.authorize();
  }

  // ---- Bodies from Kopje, processed in any order (each is its own job) ----

  receive(body: Body, tag = ""): void {
    this.inbox.push({ seq: ++this.seq, body, tag });
  }

  process(index: number, now: number): Body | null {
    const [item] = this.inbox.splice(index, 1);
    if (item === undefined) {
      return null;
    }
    const { body, tag } = item;
    const object = typeof body.object === "string" ? { id: body.object } : body.object;
    switch (body.type) {
      case "Follow":
        this.processFollow(body.id, now);
        break;
      case "Undo":
        if (object.type === "Follow") {
          this.processUndoFollow(object.id ?? "", now);
        } else if (object.type === "Block") {
          this.processUndoBlock(object.id ?? "", now);
        }
        break;
      case "Block":
        this.processBlock(body.id, now);
        break;
      case "Accept":
        this.processAccept(object.id ?? null, tag);
        break;
      case "Reject":
        this.processReject(object.id ?? null, tag);
        break;
      default:
        // A profile Update changes no relationship.
        break;
    }
    return body;
  }

  // follow.rb:6-39.
  private processFollow(uri: string, now: number): void {
    if (this.cached(uri, now)) {
      this.events.undoBeforeFollow++;
      return;
    }
    if (this.undoneLocal.has(uri)) {
      this.events.replayAfterUndo.add(uri);
    }
    if (this.lr?.state === "requested") {
      this.lr = { state: "requested", uri };
      return;
    }
    if (this.rBlocks !== null) {
      this.sendReject(uri);
      return;
    }
    if (this.lr?.state === "accepted") {
      this.lr = { state: "accepted", uri };
      this.sendAccept(uri);
      return;
    }
    this.lr = { state: "requested", uri };
    if (!this.locked) {
      this.authorize();
    }
  }

  // undo.rb:89-101: matched by the pair, not by the Follow's id, so it removes whichever follow or request L holds.
  private processUndoFollow(uri: string, now: number): void {
    if (this.lr === null) {
      this.cache.set(uri, now + UNDO_CACHE_MS);
      return;
    }
    if (this.lr.uri !== uri) {
      this.events.undoNamedOther.follow.add(uri);
    }
    this.undoneLocal.add(this.lr.uri);
    this.lr = null;
    this.events.undoEnded.follow = uri;
  }

  // undo.rb:116-126: matched by the pair (blocking?), not by the Block's id.
  private processUndoBlock(uri: string, now: number): void {
    if (this.lBlocks === null) {
      this.cache.set(uri, now + UNDO_CACHE_MS);
      return;
    }
    if (this.lBlocks !== uri) {
      this.events.undoNamedOther.block.add(uri);
    }
    this.lBlocks = null;
    this.events.undoEnded.block = uri;
  }

  // block.rb:4-22: an existing block takes the new id; else L's follow of R ends with a Reject, R's follow of L with
  // an Undo, R's request is rejected silently; then the block, unless its Undo arrived first.
  private processBlock(uri: string, now: number): void {
    if (this.lBlocks !== null) {
      this.lBlocks = uri;
      return;
    }
    if (this.lr?.state === "accepted") {
      const follow = this.lr.uri;
      this.lr = null;
      this.sendReject(follow);
    }
    if (this.rl?.state === "accepted") {
      this.unfollow();
    } else if (this.rl?.state === "requested") {
      this.events.blockDroppedRequest.add(this.rl.uri);
      this.rl = null;
    }
    if (!this.cached(uri, now)) {
      this.lBlocks = uri;
    }
  }

  private pairApplied(g: string, tag: string): void {
    const receptions = this.events.pairAnswer.get(g) ?? new Set();
    this.events.pairAnswer.set(g, receptions.add(tag));
  }

  // accept.rb:4-34: R's request by the Follow's id, else (embedded Follow) by the account pair.
  private processAccept(uri: string | null, tag: string): void {
    if (this.rl?.state !== "requested") {
      return;
    }
    if (this.rl.uri !== uri) {
      this.pairApplied(this.rl.uri, tag);
    }
    this.rl = { state: "accepted", uri: this.rl.uri };
  }

  // reject.rb:4-28: R's request by id, else R's follow by id (UnfollowService, which sends an Undo), else by the pair:
  // the request is rejected and a follow undone.
  private processReject(uri: string | null, tag: string): void {
    if (this.rl === null) {
      return;
    }
    if (this.rl.uri !== uri) {
      this.pairApplied(this.rl.uri, tag);
    }
    if (this.rl.state === "requested") {
      this.rl = null;
    } else {
      this.unfollow();
    }
  }
}

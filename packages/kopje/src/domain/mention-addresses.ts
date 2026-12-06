import type { Db } from "../db/sql";
import { parseAddress } from "../platform/domain-name";
import type { MaintenanceReason } from "../platform/store-errors";
import { blocksDomain } from "./audience";
import { type Authorized, authorize, type UserCredential, type UserViewer } from "./auth";
import { type FetchPreparation, fetchPreparation } from "./fetch-preparation";
import { instanceDomainOf } from "./instance-domain";
import { ticketFor } from "./instance-domain-blocks";
import { isolated } from "./job-attempts";
import { readOperation } from "./operation";
import {
  type DocumentRevision,
  type Doorbell,
  type RemoteActorInput,
  upsertRemoteActor,
  webfingerUrl,
} from "./remote-actors";
import { mentionKey, parseStatusText } from "./status-text";

// Unknown mention addresses of a post, scheduled post or edit, resolved before the write as Mastodon's
// ProcessMentionsService does (find_remote, then ResolveAccountService). The Store's gate (postMentionGate,
// editMentionGate) selects up to MENTION_ADDRESSES_PER_POST unheld `@user@host` addresses in text order; the Worker
// resolves them as search does (createAddressResolver, one budget, RES-6); the write stores each actor (storeMentioned)
// before composing, which finds it by the typed address (resolveMentions). Only the typed address's own account is
// mentioned (isOwnAccount); an alias, a split-domain server host or an old domain stays text
// (docs/mastodon-deviations.md, Posting). Publishing a scheduled post resolves nothing: it finds what scheduling
// stored.

// The rest stay text (docs/mastodon-deviations.md, Posting).
export const MENTION_ADDRESSES_PER_POST = 4;

// key: the mentionKey resolveMentions seeks by; username and domain as parseAddress reads them.
type RemoteAddress = { key: string; username: string; domain: string };

// `prepared`: the first address's WebFinger preparation (its verdict and the signer of every signed fetch), null for
// none.
export type MentionStart = { domain: string; prepared: FetchPreparation | null; addresses: RemoteAddress[] };

// With the revision read before its document was fetched (ID-1).
export type ResolvedAddress = { key: string; actor: RemoteActorInput; revision: DocumentRevision };

export type AddressResolver = (env: Env, start: MentionStart) => Promise<ResolvedAddress[]>;

// `refused`: why a write would be refused now; else the credential's judgment, then `none` (the write would refuse, or
// nothing needs a fetch) or the resolution's start.
export type MentionGate =
  | { status: "refused"; reason: MaintenanceReason }
  | Authorized<{ kind: "none" } | ({ kind: "prepared" } & MentionStart)>;

export type MentionGateInput = { credential: UserCredential; now: number; refused: MaintenanceReason | null };

const NONE = { kind: "none" } as const;

// Run before any network work, with `refused` decided in its transaction (store-kernel.ts executeDeciding): a write
// refusal is answered first and reads nothing more, so no key leaves the Store for a request that cannot write (OPS-8);
// then the credential, as the write judges it; then `run` (advisory: the write judges every check again at its own
// time).
export function mentionGateOperation<I extends MentionGateInput>(
  run: (db: Db, input: I, viewer: UserViewer, domain: string) => RemoteAddress[] | null,
) {
  return readOperation<I, MentionGate>((db, input) => {
    if (input.refused !== null) {
      return { status: "refused", reason: input.refused };
    }
    const auth = authorize(db, input.credential);
    if (auth.status !== "ok") {
      return auth;
    }
    const domain = instanceDomainOf(db);
    const addresses = domain === null ? null : run(db, input, auth.viewer as UserViewer, domain);
    const first = addresses?.[0];
    if (domain === null || addresses === null || first === undefined) {
      return { status: "ok", value: NONE };
    }
    // The instance actor signs (DATA-7).
    const prepared = fetchPreparation(db, null, webfingerUrl(first.username, first.domain));
    return { status: "ok", value: { kind: "prepared", domain, prepared, addresses } };
  });
}

// Every mention segment (not parseStatusText's mentions, which keep a key's last spelling) that parseAddress reads,
// each key once by its first spelling. Callers check exceedsRawLength first.
export function remoteAddresses(text: string, localHost: string): RemoteAddress[] {
  const found = new Map<string, RemoteAddress>();
  for (const segment of parseStatusText(text).segments) {
    if (segment.kind !== "mention" || segment.domain === null || segment.domain === localHost) {
      continue;
    }
    const key = mentionKey(segment);
    const address = found.has(key) ? null : parseAddress(`${segment.username}@${segment.domain}`);
    if (address !== null) {
      found.set(key, { key, ...address });
    }
  }
  return [...found.values()];
}

// At most MENTION_ADDRESSES_PER_POST in text order, skipping (without taking a slot) any an account holds (any row, as
// find_remote: one seek of accounts_domain_username each), any on a domain the author blocks (the write would drop it,
// R17), and any whose WebFinger domain policy or the loader would refuse (ticketFor).
export function selectAddresses(db: Db, text: string, accountId: string, domain: string): RemoteAddress[] {
  const candidates = remoteAddresses(text, domain);
  if (candidates.length === 0) {
    return [];
  }
  const wanted = candidates.map(({ key }) => {
    const at = key.lastIndexOf("@");
    return { key, u: key.slice(0, at), d: key.slice(at + 1) };
  });
  const held = new Set(
    db
      .all<{ key: string }>(
        `SELECT DISTINCT json_extract(j.value, '$.key') AS key FROM json_each(?1) j
			CROSS JOIN accounts a INDEXED BY accounts_domain_username
				ON a.domain IS json_extract(j.value, '$.d') AND lower(a.username) = json_extract(j.value, '$.u')`,
        JSON.stringify(wanted),
      )
      .map((row) => row.key),
  );
  const selected: RemoteAddress[] = [];
  for (const address of candidates) {
    if (selected.length >= MENTION_ADDRESSES_PER_POST) {
      break;
    }
    if (held.has(address.key) || blocksDomain(db, accountId, address.domain)) {
      continue;
    }
    const ticket = ticketFor(db, webfingerUrl(address.username, address.domain));
    if (ticket !== null && !ticket.refused) {
      selected.push(address);
    }
  }
  return selected;
}

// WebFinger confirmed its handle (federation/resolve.ts confirmHandle) and that handle is the address.
export function isOwnAccount(key: string, actor: RemoteActorInput): boolean {
  return actor.confirmed !== null && mentionKey(actor.confirmed) === key;
}

// Stores each of the first MENTION_ADDRESSES_PER_POST resolved accounts that is its address's own and a reference of
// `text`, each in its own savepoint: none when another actor already holds the address (the holder is mentioned, never
// invalidated here), else upsertRemoteActor under the revision read before the fetch (ID-1; a superseded, covered or
// refused document stores nothing, a frozen row takes only its routing refresh). Composing then finds whatever row
// holds the address, under mentionableBySql (R17). `origin`: the author's (ID-5). `doorbell` rings when a committed
// store left a collection sync waiting.
export function storeMentioned(
  db: Db,
  text: string,
  resolved: readonly ResolvedAddress[],
  origin: string,
  now: number,
  doorbell: Doorbell,
): void {
  if (resolved.length === 0) {
    return;
  }
  const keys = new Set(parseStatusText(text).mentions.map(mentionKey));
  for (const { key, actor, revision } of resolved.slice(0, MENTION_ADDRESSES_PER_POST)) {
    const confirmed = actor.confirmed;
    if (!keys.has(key) || confirmed === null || !isOwnAccount(key, actor)) {
      continue;
    }
    const stored = isolated(db, () => {
      const holder = db.first(
        `SELECT 1 AS x FROM accounts INDEXED BY accounts_domain_username
				WHERE domain = ?1 AND lower(username) = lower(?2) AND uri <> ?3`,
        confirmed.domain,
        confirmed.username,
        actor.uri,
      );
      return holder === undefined ? upsertRemoteActor(db, actor, origin, now, revision) : undefined;
    });
    doorbell.syncWaiting ||= stored.ok && typeof stored.value === "object" && stored.value.syncWaiting;
  }
}

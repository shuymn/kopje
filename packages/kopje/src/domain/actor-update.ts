import { selectSql } from "../db/columns";
import { ACCOUNTS_ID_INDEX, LOCAL_ACCOUNTS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { parseProfileUpdates, PROFILE_UPDATES } from "../platform/dump-catalog";
import { httpUrl } from "../platform/http-url";
import { railsBlank } from "../platform/rails-blank";
import {
  ACCOUNT_EMOJIS_BYTES,
  presentedAttributionDomains,
  presentedDisplayName,
  presentedNote,
  presentedProfileDescription,
} from "../platform/stored-bounds";
import { fieldSources } from "./accounts";
import { featuredUri, followersUri, recordOutbound } from "./activities";
import { ACTOR_ROW_COLUMN_MAP, actorPublished, type ActorRow } from "./actor-row";
import { PUBLIC_COLLECTION } from "./audience";
import { actorCollectionTerms, INTERACTION_POLICIES_TERMS } from "./collection-documents";
import { localEmojiTags } from "./custom-emojis";
import type { DeliveryEnvelope } from "./deliveries";
import { allocateLocalId } from "./ids";
import { renderFieldValue } from "./status-text";

// Profile changes reach other servers as Update(Person) to Public, as Mastodon's ActivityPub::UpdateDistributionWorker
// sends them. An Update supersedes earlier Updates of the same actor. The object matches what the actor endpoint
// publishes (federation.ts).

const CONTEXT = [
  "https://www.w3.org/ns/activitystreams",
  "https://w3id.org/security/v1",
  "https://purl.archive.org/socialweb/webfinger",
  {
    manuallyApprovesFollowers: "as:manuallyApprovesFollowers",
    toot: "http://joinmastodon.org/ns#",
    featured: { "@id": "toot:featured", "@type": "@id" },
    featuredTags: { "@id": "toot:featuredTags", "@type": "@id" },
    discoverable: "toot:discoverable",
    indexable: "toot:indexable",
    schema: "http://schema.org#",
    PropertyValue: "schema:PropertyValue",
    value: "schema:value",
    alsoKnownAs: { "@id": "as:alsoKnownAs", "@type": "@id" },
    attributionDomains: { "@id": "toot:attributionDomains", "@container": "@set" },
    Emoji: "toot:Emoji",
    showFeatured: "toot:showFeatured",
    showMedia: "toot:showMedia",
    showRepliesInMedia: "toot:showRepliesInMedia",
    ...INTERACTION_POLICIES_TERMS,
    // As ActivityPub::ActorSerializer names it from Mastodon 4.6.12 and 4.7.6, and the actor endpoint's context does.
    featuredCollections: { "@id": "https://w3id.org/fep/7aa9#featuredCollections", "@type": "@id" },
  },
];

// Names `suspended` (toot:suspended) as Mastodon's context does.
const SUSPENDED_CONTEXT = [...CONTEXT.slice(0, 3), { ...(CONTEXT[3] as object), suspended: "toot:suspended" }];

// As the actor endpoint publishes it: `summary` only when the presented description is not railsBlank.
function image(
  stored: string | null,
  description: string,
): { type: "Image"; url: string; summary?: string } | undefined {
  const url = httpUrl(stored);
  return url === null
    ? undefined
    : { type: "Image", url: url.href, ...(railsBlank(description) ? {} : { summary: description }) };
}

function actorRow(db: Db, accountId: string): ActorRow | undefined {
  return db.first<ActorRow>(
    `SELECT ${selectSql(ACTOR_ROW_COLUMN_MAP)}
		FROM accounts a INDEXED BY ${ACCOUNTS_ID_INDEX}
		CROSS JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = a.id WHERE a.id = ?`,
    accountId,
  );
}

// A suspended actor is presented as the actor endpoint presents it (Mastodon's ActivityPub::ActorSerializer): no name,
// summary, icon, image, aliases or fields, not locked, discoverable or indexable, and `suspended: true`. Every link,
// the handle's host included, is on the actor id's origin (ID-5), whatever domain /admin/config stores later.
function documentOf(db: Db, row: ActorRow): Record<string, unknown> {
  const actorId = new URL(row.uri);
  const origin = actorId.origin;
  const suspended = row.suspended_at !== null;
  const emojis = suspended ? [] : localEmojiTags(db, row.emojis, origin, ACCOUNT_EMOJIS_BYTES);
  return {
    id: row.uri,
    webfinger: `${row.username}@${actorId.host}`,
    type: row.actor_type,
    preferredUsername: row.username,
    ...(suspended ? {} : { name: presentedDisplayName(row.display_name), summary: presentedNote(row.note) }),
    url: `${origin}/@${row.username}`,
    inbox: `${row.uri}/inbox`,
    outbox: `${row.uri}/outbox`,
    followers: followersUri(row.uri),
    following: `${row.uri}/following`,
    featured: featuredUri(row.uri),
    featuredTags: `${row.uri}/collections/tags`,
    endpoints: { sharedInbox: `${origin}/inbox` },
    publicKey: { id: `${row.uri}#main-key`, owner: row.uri, publicKeyPem: row.pubkey },
    published: actorPublished(row.created_at),
    ...(suspended
      ? { manuallyApprovesFollowers: false, discoverable: false, indexable: false, suspended: true }
      : {
          manuallyApprovesFollowers: row.locked === 1,
          discoverable: row.discoverable === null ? undefined : row.discoverable === 1,
          indexable: row.indexable === 1,
          icon: image(row.avatar_url, presentedProfileDescription(row.avatar_description)),
          image: image(row.header_url, presentedProfileDescription(row.header_description)),
          alsoKnownAs: (JSON.parse(row.also_known_as) as string[]).flatMap((uri) => httpUrl(uri)?.href ?? []),
          attachment: fieldSources(row.fields).map((field) => ({
            type: "PropertyValue",
            name: field.name,
            value: renderFieldValue(field.value),
          })),
          ...(emojis.length === 0 ? {} : { tag: emojis }),
        }),
    // On every actor, a suspended one's too (ActivityPub::ActorSerializer).
    showFeatured: row.show_featured !== 0,
    showMedia: row.show_media !== 0,
    showRepliesInMedia: row.show_media_replies !== 0,
    ...attributionDomainsOf(row.attribution_domains),
    // A change of discoverable or locked therefore sends this Update.
    ...actorCollectionTerms(row.uri, {
      discoverable: row.discoverable === null ? null : row.discoverable === 1,
      locked: row.locked === 1,
    }),
  };
}

// Null for a suspended account, which sends no profile Update.
export function actorDocument(db: Db, accountId: string): Record<string, unknown> | null {
  const row = actorRow(db, accountId);
  return row === undefined || row.suspended_at !== null ? null : documentOf(db, row);
}

// SuspendAccountService and UnsuspendAccountService#distribute_update_actor!: redacted while suspended. Its audience is
// not the followers alone (AccountReachFinder): the moderation jobs stage it (domain/suspension.ts), so the envelope
// names none.
export function moderationUpdate(db: Db, accountId: string, now: number): DeliveryEnvelope | null {
  const row = actorRow(db, accountId);
  if (row === undefined) {
    return null;
  }
  return {
    activity: {
      "@context": row.suspended_at === null ? CONTEXT : SUSPENDED_CONTEXT,
      id: `${row.uri}#updates/${allocateLocalId(db, now)}`,
      type: "Update",
      actor: row.uri,
      to: [PUBLIC_COLLECTION],
      object: documentOf(db, row),
    },
    audience: { followers: false, accounts: [] },
  };
}

// As ActivityPub::ActorSerializer adds it: only when the account has one presented.
function attributionDomainsOf(stored: string): { attributionDomains?: string[] } {
  const domains = presentedAttributionDomains(stored);
  return domains.length === 0 ? {} : { attributionDomains: domains };
}

// Called in the transaction that changed the profile; `before` is actorDocument's earlier value, serialized (null
// records in any case).
export function recordActorUpdate(db: Db, accountId: string, before: string | null, now: number): boolean {
  const document = actorDocument(db, accountId);
  if (document === null || JSON.stringify(document) === before) {
    return false;
  }
  const actor = String(document.id);
  recordOutbound(
    db,
    accountId,
    {
      activity: {
        "@context": CONTEXT,
        id: `${actor}#updates/${allocateLocalId(db, now)}`,
        type: "Update",
        actor,
        to: [PUBLIC_COLLECTION],
        object: document,
      },
      audience: { followers: true, accounts: [] },
    },
    now,
  );
  // The document carries the featured collections, so a later Add or Remove needs no Update first (announceFeatured).
  db.run("UPDATE local_accounts SET featured_announced = 1 WHERE account_id = ? AND featured_announced = 0", accountId);
  return true;
}

// Mastodon's ActivityPub::Activity::Add and Remove act only when the target is the `featured` (or `featuredTags`) of
// the actor it has stored, so servers that stored the actor before it published them get an Update first, once
// (local_accounts.featured_announced; any Update sets it).
export function announceFeatured(db: Db, accountId: string, now: number): void {
  const announced = db.first<{ featured_announced: number }>(
    "SELECT featured_announced FROM local_accounts WHERE account_id = ?",
    accountId,
  );
  if (announced?.featured_announced === 0) {
    recordActorUpdate(db, accountId, null, now);
  }
}

// At publication, in its transaction: local accounts whose avatar or header a cutover conversion changed
// (PROFILE_UPDATES) get a profile Update, since other servers keep the old image URLs until they refetch the actor. The
// list is deleted with it. Null for a malformed list, which the caller refuses before anything is kept.
export function announceConvertedProfiles(db: Db, now: number): number | null {
  const row = db.first<{ value: string }>("SELECT value FROM kopje_state WHERE name = ?", PROFILE_UPDATES);
  if (row === undefined) {
    return 0;
  }
  const accountIds = parseProfileUpdates(row.value);
  if (accountIds === null) {
    return null;
  }
  db.run("DELETE FROM kopje_state WHERE name = ?", PROFILE_UPDATES);
  let recorded = 0;
  for (const accountId of accountIds) {
    if (recordActorUpdate(db, accountId, null, now)) {
      recorded++;
    }
  }
  return recorded;
}

export function actorSnapshot(db: Db, accountId: string): string {
  return JSON.stringify(actorDocument(db, accountId));
}

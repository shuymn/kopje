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

// Profile changes reach other servers as Update(Person), as Mastodon's ActivityPub::UpdateDistributionWorker sends
// them: to Public, delivered to the followers' inboxes by domain/deliveries.ts. An Update supersedes earlier
// Updates of the same actor, so several quick edits deliver only the latest document. The object is the actor document
// with the fields Mastodon's ProcessAccountService reads from an Update; it matches what the actor endpoint publishes
// (federation.ts, which renders it through Fedify).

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
    // As ActivityPub::ActorSerializer's actor_featured_collections names it from Mastodon 4.6.12 and 4.7.6
    // (mastodon#41728), and the actor endpoint's context does.
    featuredCollections: { "@id": "https://w3id.org/fep/7aa9#featuredCollections", "@type": "@id" },
  },
];

// The context of a suspended actor's Update, which names `suspended` (toot:suspended) as Mastodon's context does.
const SUSPENDED_CONTEXT = [...CONTEXT.slice(0, 3), { ...(CONTEXT[3] as object), suspended: "toot:suspended" }];

// An image as the actor endpoint publishes it (federation.ts image): `summary` only when the presented description is
// not railsBlank.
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

// The document of an actor row. A suspended actor is presented as the actor endpoint presents it (federation.ts, as
// Mastodon's ActivityPub::ActorSerializer): no name, summary, icon, image, aliases or fields, not locked or
// discoverable or indexable, and `suspended: true`; its keys, inboxes, collections, `webfinger` handle and display
// settings stay. Every
// link, the handle's host included, is on the actor id's origin (ID-5), as the endpoint's are on the id it serves,
// whatever domain /admin/config stores later.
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
    // The display settings as stored, on every actor, a suspended one's too (ActivityPub::ActorSerializer).
    showFeatured: row.show_featured !== 0,
    showMedia: row.show_media !== 0,
    showRepliesInMedia: row.show_media_replies !== 0,
    ...attributionDomainsOf(row.attribution_domains),
    // Its collections and who may feature it, from the stored settings, as the actor endpoint publishes them; a change
    // of discoverable or locked therefore sends this Update.
    ...actorCollectionTerms(row.uri, {
      discoverable: row.discoverable === null ? null : row.discoverable === 1,
      locked: row.locked === 1,
    }),
  };
}

// The local actor document of an account, or null for none (or a suspended one, which sends no profile Update).
export function actorDocument(db: Db, accountId: string): Record<string, unknown> | null {
  const row = actorRow(db, accountId);
  return row === undefined || row.suspended_at !== null ? null : documentOf(db, row);
}

// The Update of the account's actor that a suspension or an unsuspension sends (SuspendAccountService and
// UnsuspendAccountService#distribute_update_actor!): the document as it is now, redacted while the account is
// suspended. Its audience is not the followers alone (AccountReachFinder): the moderation jobs stage it
// (domain/suspension.ts), so the envelope names none. null for an account that is not local.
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

// `attributionDomains`, as ActivityPub::ActorSerializer adds it: only when the account has one presented.
function attributionDomainsOf(stored: string): { attributionDomains?: string[] } {
  const domains = presentedAttributionDomains(stored);
  return domains.length === 0 ? {} : { attributionDomains: domains };
}

// Records an Update of the account's actor if its document changed since `before` (actorDocument's earlier value,
// serialized; null records it in any case). Called in the transaction that changed the profile. Returns whether it
// recorded one.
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
  // The document carries the featured collections, so the Add or Remove of a pin or a featured hashtag needs no
  // Update first (announceFeatured).
  db.run("UPDATE local_accounts SET featured_announced = 1 WHERE account_id = ? AND featured_announced = 0", accountId);
  return true;
}

// Announces the featured collections once, before the account's first Add or Remove of a pin or a featured hashtag:
// Mastodon's ActivityPub::Activity::Add and Remove act only when the target is the `featured` (or `featuredTags`) of
// the actor it has stored, so servers that stored the actor before it published them are sent an Update of the actor
// first, once (local_accounts.featured_announced; any Update of the actor sets it).
export function announceFeatured(db: Db, accountId: string, now: number): void {
  const announced = db.first<{ featured_announced: number }>(
    "SELECT featured_announced FROM local_accounts WHERE account_id = ?",
    accountId,
  );
  if (announced?.featured_announced === 0) {
    recordActorUpdate(db, accountId, null, now);
  }
}

// At publication, in its transaction: the local accounts whose avatar or header a cutover conversion changed
// (PROFILE_UPDATES) get the Update a profile edit sends, since other servers keep the old image URLs in their copy of
// the actor until they fetch it again. The list is deleted with it, so publishing again records nothing more. Returns
// how many Updates it recorded (none for a suspended or missing account), or null for a malformed list, which the
// caller refuses before anything is kept.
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

// The serialized document before a change, for recordActorUpdate.
export function actorSnapshot(db: Db, accountId: string): string {
  return JSON.stringify(actorDocument(db, accountId));
}

import { ACCOUNTS_URI_INDEX, LOCAL_ACCOUNTS_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { DNS_NAME_OCTETS } from "../platform/domain-name";
import { SCAN_LIMITS } from "../platform/html-scan";
import { boundedHref } from "../platform/http-url";
import { sqliteLower } from "../platform/identity-bounds";
import { railsBlank } from "../platform/rails-blank";
import {
  attributionDomainsSql,
  CARD_CLAIMED_INDEX,
  CARD_DUE_INDEX,
  CARD_EMBED_SRC_BYTES,
  CARD_EXPIRY_INDEX,
  CARD_FRESH_INDEX,
  CARD_IMAGE_DESCRIPTION_JSON_BYTES,
  CARD_MAX_ATTEMPTS,
  CARD_OPTIONAL_URL_LIMIT,
  CARD_TEXTS,
  CARD_TYPES,
  CARD_URL_LIMIT,
  type CardType,
  cardAuthorPastSql,
  cardDimensionSql,
  cardEmbedSrcPastSql,
  cardLanguagePastSql,
  cardTextPastSql,
  cardUrlPastSql,
  isoTimeSql,
  LINK_TYPES,
  type LinkType,
  OEMBED_ENDPOINT_TTL_MS,
  OEMBED_ENDPOINTS_MAX,
  OEMBED_EXPIRE_BATCH,
  OEMBED_EXPIRY_INDEX,
  OEMBED_HOST_BYTES,
  OEMBED_TEMPLATE_BYTES,
  oembedHostPastSql,
  oembedTemplatePastSql,
  presentedAttributionDomains,
  PROFILE_URL_LIMIT,
  SAFE_INTEGER_MAX,
  storedCountSql,
  storedText,
} from "../platform/stored-bounds";
import { rubyStrip } from "../platform/strip";
import { cutJsonString } from "../security/html";
import { cardEligibleSql, cardPublicSql } from "./audience";
import { linkCardImage, promoteCardImage } from "./card-images";
import { NEW_GENERATION } from "./ids";
import { writeOperation } from "./operation";
import { actorUriSql, remoteAccountUrl } from "./profile-bounds";
import { parseStatusText } from "./status-text";

// Status cards (Mastodon's FetchLinkCardService and LinkCrawlWorker, app/services/fetch_link_card_service.rb, v4.5.11):
// the Store's part, the only module that writes status_cards (migration 0067_status_cards). The Worker's part, a cron
// round that fetches the links through the web-page sink, is federation/link-cards.ts. A row holds one status's card,
// a copy (Mastodon shares one PreviewCard per URL; docs/mastodon-deviations.md, "Link previews"):
//
// - Eligible (audience.ts cardEligibleSql, R43, judged at enqueue, at claim and at record): an original, public or
//   unlisted (Mastodon fetches every visibility), by an available author (R1), with no shown attachment and no
//   quote row (Mastodon's with_media? and quote.present?).
// - A write picks the link and enqueues it in its own transaction (enqueueCard): a local post's or a text edit's first
//   http(s) link that is not the instance's (localCardLink); a remote status's first usable FEP-8967 Link, else its
//   first captured anchor that is not a mention's or the instance's (remoteCardLink), on its creation and on a
//   significant update (a change of its Links alone is not one: process_status_update_service.rb:64-66). A pick
//   that the stored URL rule refuses (http, too long, a refused character) is no card; nothing later is taken. The
//   round refuses what else the sink does (web-page.ts webPageUrlRefusal: a port, an IP literal) before any network
//   step.
// - A claim (claimCards, one per cron round) first expires at most CARD_EXPIRE_BATCH pending rows enqueued more than
//   CARD_EXPIRE_MS ago (never one whose hold is open), attaching a fresh copy or deleting each (expireCard), then walks
//   at most CARD_CLAIM_WALK due rows by (due_at, status_id) from the latest, until CARD_ROUND_CLAIMS are claimed; the
//   rows after that point are untouched. The newest due rows take priority, and under a backlog older rows may expire
//   unfetched (docs/mastodon-deviations.md, "Link previews"). Each row walked makes progress: an expired one is handled
//   as the expiry handles it; any other is deleted (CARD_MAX_ATTEMPTS claims never finished, ineligible, or a token
//   past SAFE_INTEGER_MAX), attached from another status's fresh copy of the same URL (fetched within CARD_FRESH_MS,
//   Mastodon's 14-day reuse, keeping its fetched_at; an attached row's claimable pending image moved to now:
//   card-images.ts promoteCardImage), deferred to the end of another row's open hold on the same URL (Mastodon's
//   fetch:<url> lock, across rounds), or claimed for CARD_HOLD_MS (a new claim token, one more attempt).
// - The fence: recordCard applies only while the claim token, the generation, an open claim (attempts > 0) and a
//   pending row are the claim's, and the status is eligible now. A card is attached, a failure deletes the row
//   (no card, no retry: Mastodon's LinkCrawlWorker has retry 0), and an unattempted claim (budget, deadline, a policy
//   RPC error) is released with its attempt given back. A claim never recorded is claimed again after its hold.
// - Accepted: a suspension and restoration within one round can attach the card a claim fetched to the status,
//   available again; nothing suspended is presented, and the fetch had happened.
// - oEmbed endpoints (card_oembed_endpoints, migration 0069_card_embeds; Mastodon's oembed_endpoint:<host> cache): a
//   claim first deletes at most OEMBED_EXPIRE_BATCH rows by the expiry index (the expired, then those written for past
//   the TTL window), and each claimed row reads its URL host's live template (cardHost, one seek), which the round
//   tries before the page. A record caches the endpoint a cold claim discovered (the page's final host), whatever the
//   outcome, unattempted included; the writer keeps at most OEMBED_ENDPOINTS_MAX rows, an import's excess expiring.
//   Accepted risk (as Mastodon): whoever controls a page on a host chooses, for a day, the endpoint of every link on
//   it; the endpoint still passes every NET-3 hop rule, and changes only the card's texts and iframe src.
// - A card's type and dimensions (migration 0069): a link, a photo (no image is stored) or a video with its iframe's
//   src and dimensions, each by the stored rules (cardEmbedSrcPastSql, cardDimensionSql).
// - Each hop of the round's fetches is admitted by webHopRefused (instance-domain-blocks.ts), a write, before and after
//   its DNS check (NET-3).
// - The hide step of a remote status's delete (inbox.ts deleteStatusBatch), the one place a stored status's visibility
//   becomes ineligible, deletes its row in the same step (deleteCard).
// - The unverified author (migration 0098_card_attribution; Mastodon's PreviewCard#unverified_author_account, its
//   API's missing_attribution): judged once, by recordCard, for a card made from a page that names a fediverse:creator
//   (unverifiedAuthor); an oEmbed card names none. A copy carries its donor's, a reset clears it, and nothing else
//   writes it.

// Anchors a remote status's capture keeps (federation/remote-status.ts), and the raw href's bound, in UTF-16 code
// units: past it the anchor is over-long (no card if it is the pick).
export const CARD_CANDIDATES = 16;
export const CARD_RAW_HREF_LIMIT = CARD_URL_LIMIT;
// URL.host at most: a DNS name of 253 bytes and a port.
const CARD_HOST_LIMIT = 253 + ":65535".length;

// One captured anchor, as Mastodon's parse_urls and bad_url? read it (:79-95): `raw`, the href as written (null past
// CARD_RAW_HREF_LIMIT), compared with the mentioned accounts' URLs by bytes; `url`, how bad_url? judges it: 'invalid'
// (unparsable: Mastodon's InvalidURIError, no card), 'skip' (no host, or not http(s)), else its WHATWG href (null past
// CARD_URL_LIMIT) and authority (URL.host, which omits a default port).
export type CardCandidate = {
  raw: string | null;
  url: "invalid" | "skip" | { href: string | null; host: string };
};

// A captured anchor as an input names it, bounded and type-checked again (the Worker's capture is not trusted to have
// done so), else none.
function boundedCandidate(value: unknown): CardCandidate | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const { raw, url } = value as Record<string, unknown>;
  if (raw !== null && (typeof raw !== "string" || raw.length > CARD_RAW_HREF_LIMIT)) {
    return null;
  }
  if (url === "invalid" || url === "skip") {
    return { raw, url };
  }
  if (typeof url !== "object" || url === null) {
    return null;
  }
  const { href, host } = url as Record<string, unknown>;
  if (href !== null && (typeof href !== "string" || href.length > CARD_URL_LIMIT)) {
    return null;
  }
  return typeof host === "string" && host.length <= CARD_HOST_LIMIT ? { raw, url: { href, host } } : null;
}

// The most accounts sharing one stored url that the mention test probes for a link, in accounts_url's order (url, then
// rowid). A url stored now is on its actor id's host (federation/remote-actor.ts profileUrl), but one an earlier
// release stored or a dump imported may name another host until its actor is stored again, and those rows count too:
// past this many, a mention of an account by that url is taken as a link (docs/mastodon-deviations.md, "Link
// previews").
export const MENTION_URL_ACCOUNTS = 200;

// The index of remote accounts by their stored url (migration 0111_account_urls).
const ACCOUNTS_URL_INDEX = "accounts_url";

// The mention of a local account whose whole username is ?2: one seek of the unique accounts_local_username, then the
// mention by its key.
const LOCAL_MENTION_SQL = `SELECT 1 AS x FROM accounts a INDEXED BY accounts_local_username
	CROSS JOIN status_mentions m ON m.status_id = ?1 AND m.account_id = a.id
	WHERE a.domain IS NULL AND lower(a.username) = lower(?2) AND a.username = ?2`;

// The mention of the remote account whose actor id is ?2, its stored url as text (within PROFILE_URL_LIMIT as stored)
// and its actor id (within ACTOR_URI_LIMIT): one seek of the unique uri index, then the mention by its key.
const ACTOR_MENTION_SQL = `SELECT CASE WHEN typeof(a.url) = 'text' THEN a.url END AS url, ${actorUriSql("a.uri")} AS uri
	FROM accounts a INDEXED BY ${ACCOUNTS_URI_INDEX}
	CROSS JOIN status_mentions m ON m.status_id = ?1 AND m.account_id = a.id
	WHERE a.uri = ?2 AND a.domain IS NOT NULL`;

// A mention of a remote account whose stored url is ?2: at most MENTION_URL_ACCOUNTS of accounts_url's entries for it
// (the cap counts the candidates before the mention probe), then each one's mention by its key, to the first.
const URL_MENTION_SQL = `SELECT 1 AS x FROM (SELECT id FROM accounts INDEXED BY ${ACCOUNTS_URL_INDEX}
		WHERE domain IS NOT NULL AND url = ?2 LIMIT ${MENTION_URL_ACCOUNTS}) c
	CROSS JOIN status_mentions m ON m.status_id = ?1 AND m.account_id = c.id
	LIMIT 1`;

// Mastodon's mention_link? (:97-101): whether `raw` equals, by bytes, TagManager#url_for of an account the status
// `statusId` mentions, silent mentions included. Mastodon reads every mention; a converted or imported status keeps any
// number of rows, so this starts from `raw` and finds the accounts that could give it, each by an index, then their
// mention by its key (status_id, account_id):
//   - a local account whose short URL https://<domain>/@<username> is `raw`, by its whole username;
//   - when `raw` is a URL Kopje shows (http(s), within PROFILE_URL_LIMIT once serialized), a remote account that
//     stores it as its url, compared in its stored spelling as Mastodon compares it (a federated url is stored
//     serialized, federation/remote-actor.ts profileUrl), and, when `raw` is that serialization, a remote account
//     whose actor id it is and that shows it (profile-bounds.ts remoteAccountUrl: it has no usable url).
// At most three statements, whatever the status holds: two unique seeks, at most MENTION_URL_ACCOUNTS index entries
// and their rows, and at most MENTION_URL_ACCOUNTS + 2 mention probes. The one row read into the Worker is an actor's
// url and id, at most PROFILE_URL_LIMIT + ACTOR_URI_LIMIT bytes.
function mentionLink(db: Db, statusId: string, raw: string, domain: string): boolean {
  const local = `https://${domain}/@`;
  if (raw.startsWith(local) && db.first(LOCAL_MENTION_SQL, statusId, raw.slice(local.length)) !== undefined) {
    return true;
  }
  const href = boundedHref(raw, PROFILE_URL_LIMIT);
  if (href === null) {
    return false;
  }
  const actor =
    href === raw ? db.first<{ url: string | null; uri: string }>(ACTOR_MENTION_SQL, statusId, raw) : undefined;
  return (
    (actor !== undefined && remoteAccountUrl(actor) === raw) || db.first(URL_MENTION_SQL, statusId, raw) !== undefined
  );
}

// A status's FEP-8967 Link as an input names it (federation/remote-status.ts cardLinkOf): its href, null for no card.
export type CardLink = { href: string | null };

// The link of a remote status's card. With a Link (`link` neither undefined, as from an earlier build, nor null), its
// href as given, final: LinkCrawlWorker hands it to FetchLinkCardService#call, which skips parse_urls (:18-24), so
// neither the mention test nor the instance's is applied; one that is not a string within CARD_URL_LIMIT is no card.
// Without one (parse_urls, :79-90): the first candidate that is not a mention's, has a host and an http(s) scheme, and
// is not the instance's (`domain`, its authority: TagManager#local_url?). It is final: an unparsable or over-long one
// means no card (null), and nothing later is taken.
export function remoteCardLink(
  db: Db,
  statusId: string,
  candidates: unknown,
  domain: string,
  link: unknown,
): string | null {
  if (link !== undefined && link !== null) {
    const href = typeof link === "object" ? (link as Record<string, unknown>).href : undefined;
    return typeof href === "string" && href.length <= CARD_URL_LIMIT ? href : null;
  }
  const list = Array.isArray(candidates) ? candidates.slice(0, CARD_CANDIDATES) : [];
  for (const value of list) {
    const candidate = boundedCandidate(value);
    if (candidate === null) {
      return null;
    }
    if (candidate.raw !== null && mentionLink(db, statusId, candidate.raw, domain)) {
      continue;
    }
    if (candidate.url === "skip") {
      continue;
    }
    if (candidate.url === "invalid") {
      return null;
    }
    if (candidate.url.host === domain) {
      continue;
    }
    return candidate.raw === null ? null : candidate.url.href;
  }
  return null;
}

// The link of a local status's card (URL_PATTERN over its text, :80-81): the first http(s) link of the source text
// (status-text.ts, linkify-it) whose authority is not the instance's.
export function localCardLink(source: string, domain: string): string | null {
  for (const segment of parseStatusText(source).segments) {
    if (segment.kind !== "url") {
      continue;
    }
    let url: URL;
    try {
      url = new URL(segment.url);
    } catch {
      return null;
    }
    if (url.hostname === "" || url.host === domain) {
      continue;
    }
    return url.href.length > CARD_URL_LIMIT ? null : url.href;
  }
  return null;
}

// In a write's transaction: the status's row reset to pending for `link` (a new generation, attempts 0, the fields
// cleared, the claim token kept) when the status is eligible and the stored URL rule (cardUrlPastSql, the triggers')
// accepts the link; otherwise its row deleted. Mastodon's reset_preview_card! then LinkCrawlWorker.
export function enqueueCard(db: Db, statusId: string, link: string | null, now: number): void {
  const queued =
    link !== null &&
    db.run(
      `INSERT INTO status_cards (status_id, url, due_at, enqueued_at, generation)
			SELECT ?1, ?2, ?3, ?3, ${NEW_GENERATION} WHERE ${cardEligibleSql("?1")} AND NOT (${cardUrlPastSql("?2", false)})
			ON CONFLICT (status_id) DO UPDATE SET url = excluded.url, due_at = excluded.due_at,
				enqueued_at = excluded.enqueued_at, attempts = 0, generation = excluded.generation, title = '',
				description = '', author_name = '', author_url = '', provider_name = '', provider_url = '', language = NULL,
				published_at = NULL, fetched_at = NULL, card_type = 0, width = 0, height = 0, embed_src = '',
				iframe_width = NULL, iframe_height = NULL, image_url = '', image_id = NULL, image_description = '',
				link_type = ${LINK_TYPES.unknown}, final_url = '', public = 0, unverified_author_account_id = NULL`,
      statusId,
      link,
      now,
    ) > 0;
  if (!queued) {
    deleteCard(db, statusId);
  }
}

// The status's row deleted: one row at most. `statusId` may be a key as stored, bound back unchanged.
export function deleteCard(db: Db, statusId: SqlStorageValue): void {
  db.run("DELETE FROM status_cards WHERE status_id = ?", statusId);
}

// ---- The round's operations

export const CARD_HOLD_MS = 5 * 60 * 1000;
export const CARD_EXPIRE_MS = 24 * 60 * 60 * 1000;
export const CARD_FRESH_MS = 14 * 24 * 60 * 60 * 1000;
export const CARD_EXPIRE_BATCH = 500;
export const CARD_CLAIM_WALK = 64;
export const CARD_ROUND_CLAIMS = 6;

const DOMAIN = /^[a-z0-9.-]{1,253}$/;

// The domain /setup fixed (one key of instance_settings) when it passes DOMAIN, else null.
function instanceDomain(db: Db): string | null {
  const domain = db.first<{ value: SqlStorageValue }>(
    "SELECT value FROM instance_settings WHERE name = 'domain'",
  )?.value;
  return typeof domain === "string" && DOMAIN.test(domain) ? domain : null;
}

// The host an oEmbed endpoint is cached under (one rule): the WHATWG hostname of `url` (lowercase, punycode),
// when it passes DOMAIN; else null. The lookup takes the claim URL's (Mastodon's fetch_link_card_service.rb:110), the
// write the page's final URL's (:114, fetch_oembed_service.rb:71).
export function cardHost(url: string): string | null {
  try {
    const { hostname } = new URL(url);
    return DOMAIN.test(hostname) ? hostname : null;
  } catch {
    return null;
  }
}

// `oembed`: the template cached for the claim URL's host, live and within the TTL window, as the stored rule reads it
// (oembedTemplatePastSql), else null.
export type CardClaim = { statusId: string; token: number; generation: number; url: string; oembed: string | null };

export type CardClaims = {
  // The instance's domain, for the round's User-Agent; null: nothing is claimed.
  domain: string | null;
  claims: CardClaim[];
  expired: number;
  attached: number;
  deferred: number;
  givenUp: number;
};

// A status id as read: 18 decimal digits as TEXT, else NULL.
const STATUS_ID_SQL = `CASE WHEN typeof(status_id) = 'text' AND length(CAST(status_id AS BLOB)) = 18
	AND status_id NOT GLOB '*[^0-9]*' THEN status_id END`;

type Walked = {
  id: string | null;
  url: string | null;
  attempts: number | null;
  claim: number | null;
  generation: number | null;
  enqueued: number | null;
};

// The walk's projections: each NULL past its stored bound (counters and times by storedCountSql).
const WALKED = `${STATUS_ID_SQL} AS id,
	CASE WHEN NOT (${cardUrlPastSql("url", false)}) THEN url END AS url,
	${storedCountSql("attempts", CARD_MAX_ATTEMPTS)} AS attempts, ${storedCountSql("claim")} AS claim,
	${storedCountSql("generation")} AS generation, ${storedCountSql("enqueued_at")} AS enqueued`;

// Whether a projection of WALKED fails for the row (it is NULL).
const WALKED_FAILS = `(${STATUS_ID_SQL} IS NULL OR ${cardUrlPastSql("url", false)}
	OR ${storedCountSql("attempts", CARD_MAX_ATTEMPTS)} IS NULL OR ${storedCountSql("claim")} IS NULL
	OR ${storedCountSql("generation")} IS NULL OR ${storedCountSql("enqueued_at")} IS NULL)`;

// The walk's rows, the due ones from the latest: both statements that read it (the walk and the delete of the rows
// whose projection fails) take this tail, so with the same ?1 in one transaction they pick the same rows. A backward
// walk of status_cards_due, without a sort.
const WALK_SQL = `FROM status_cards INDEXED BY ${CARD_DUE_INDEX} WHERE due_at <= ?1
	ORDER BY due_at DESC, status_id DESC LIMIT ${CARD_CLAIM_WALK}`;

const CARD_FIELDS = [
  "title",
  "description",
  "author_name",
  "author_url",
  "provider_name",
  "provider_url",
  "language",
  "published_at",
  "fetched_at",
  "card_type",
  "width",
  "height",
  "embed_src",
  "iframe_width",
  "iframe_height",
  "image_url",
  "image_id",
  "image_description",
  "link_type",
  "final_url",
  "unverified_author_account_id",
];

// The raw candidates the donor copy takes by its index, before the image predicate.
export const CARD_DONOR_CANDIDATES = 8;

// An existence-gated copy of the target ?1's own row from one donor fetched after ?2, copied in SQL; no donor writes
// nothing. The inner stage takes at most CARD_DONOR_CANDIDATES raw candidates by the fresh index, latest first; outside
// it a candidate qualifies without an image, or with an image row that is pending or was stored after ?2 (a key seek of
// card_images: CARD_FRESH_MS holds through a copy too); one whose image failed (a dangling image_id) or is older does
// not, so the claim fetches the card again (Mastodon's missing_image?, narrowed). The target's status must be eligible
// now (R43, VIS-32): judged inside the donor stage, after the image alternatives, so only for a candidate, whatever
// join order the planner picks. public comes from the target's status and the copied final URL, never from the donor:
// a donor fetched before 0071_link_trends (no final URL) gives a copy that never trends.
const DONOR_COPY_SQL = `UPDATE status_cards SET ${CARD_FIELDS.map((f) => `${f} = d.${f}`).join(", ")},
		due_at = NULL, attempts = 0, public = CASE WHEN d.final_url <> '' AND ${cardPublicSql("?1")} THEN 1 ELSE 0 END
	FROM (SELECT ${CARD_FIELDS.map((f) => `c.${f}`).join(", ")}
		FROM (SELECT ${CARD_FIELDS.map((f) => `f.${f}`).join(", ")}
			FROM status_cards t CROSS JOIN status_cards f INDEXED BY ${CARD_FRESH_INDEX} ON f.url = t.url
			WHERE t.status_id = ?1 AND CAST(f.url AS BLOB) = CAST(t.url AS BLOB) AND f.fetched_at > ?2
			ORDER BY f.fetched_at DESC LIMIT ${CARD_DONOR_CANDIDATES}) c
		WHERE (c.image_url = '' OR (c.image_id IS NOT NULL AND EXISTS (SELECT 1 FROM card_images i WHERE i.id = c.image_id
			AND (i.due_at IS NOT NULL OR i.stored_at > ?2)))) AND ${cardEligibleSql("?1")}
		ORDER BY c.fetched_at DESC LIMIT 1) d
	WHERE status_cards.status_id = ?1`;

// The terminal rule for a row pending past CARD_EXPIRE_MS (by the expiry batch or the walk; never one with an open
// hold of its own): attached from another status's fresh copy of its URL (DONOR_COPY_SQL) when every projection of
// WALKED holds for it (`ok`), else deleted by its key. A row whose stored values fail the projection is never updated:
// status_cards_bounds_update would abort the claim. Answers the CardClaims counter it adds to. A late record of its
// claim is refused by the fence (the copy sets attempts 0 and fetched_at).
function expireCard(db: Db, id: SqlStorageValue, ok: boolean, now: number): "attached" | "expired" {
  if (ok && db.run(DONOR_COPY_SQL, id, now - CARD_FRESH_MS) > 0) {
    return "attached";
  }
  deleteCard(db, id);
  return "expired";
}

// The cached template of `host` as read: live (expires_at > now) and within the TTL window (a row written for the far
// future, an import's, is not), the template NULL past its stored rule. One primary-key seek.
const CACHED_TEMPLATE = `SELECT CASE WHEN NOT (${oembedTemplatePastSql("template")}) THEN template END AS template
	FROM card_oembed_endpoints WHERE domain = ?1 AND expires_at > ?2 AND expires_at <= ?3`;

// See the module's head. `now` is the round's; at most CARD_EXPIRE_BATCH + 2 × CARD_CLAIM_WALK + OEMBED_EXPIRE_BATCH
// rows are written (a walked row attached from a donor may also move its image: promoteCardImage).
export const claimCards = writeOperation<{ now: number }, CardClaims>((db, { now }) => {
  const out: CardClaims = { domain: null, claims: [], expired: 0, attached: 0, deferred: 0, givenUp: 0 };
  const domain = instanceDomain(db);
  if (domain === null || !Number.isSafeInteger(now) || now < 0) {
    return out;
  }
  out.domain = domain;
  const cutoff = now - CARD_EXPIRE_MS;
  // The first CARD_EXPIRE_BATCH pending rows past the cutoff by the expiry index, those with an open hold kept, each
  // by its stored key.
  const expiring = db.all<{ id: SqlStorageValue; ok: number }>(
    `SELECT id, ok FROM (SELECT status_id AS id, NOT ${WALKED_FAILS} AS ok, attempts, due_at
			FROM status_cards INDEXED BY ${CARD_EXPIRY_INDEX}
			WHERE due_at IS NOT NULL AND enqueued_at < ?1 ORDER BY enqueued_at LIMIT ${CARD_EXPIRE_BATCH})
		WHERE NOT (attempts > 0 AND due_at > ?2)`,
    cutoff,
    now,
  );
  for (const { id, ok } of expiring) {
    out[expireCard(db, id, ok === 1, now)]++;
  }
  // At most OEMBED_EXPIRE_BATCH cached endpoints by the expiry index: the expired first, then with the rest those
  // written for past the TTL window (an import's), latest first.
  const expiredEndpoints = db.run(
    `DELETE FROM card_oembed_endpoints WHERE domain IN (SELECT domain FROM card_oembed_endpoints
			INDEXED BY ${OEMBED_EXPIRY_INDEX} WHERE expires_at <= ?1 ORDER BY expires_at, domain LIMIT ${OEMBED_EXPIRE_BATCH})`,
    now,
  );
  if (expiredEndpoints < OEMBED_EXPIRE_BATCH) {
    db.run(
      `DELETE FROM card_oembed_endpoints WHERE domain IN (SELECT domain FROM card_oembed_endpoints
				INDEXED BY ${OEMBED_EXPIRY_INDEX} WHERE expires_at > ?1 ORDER BY expires_at DESC, domain DESC
				LIMIT ${OEMBED_EXPIRE_BATCH - expiredEndpoints})`,
      now + OEMBED_ENDPOINT_TTL_MS,
    );
  }
  const walk = db.all<Walked>(`SELECT ${WALKED} ${WALK_SQL}`, now);
  // A row whose projection fails (never, under the triggers) is deleted in SQL among the same walk, by its own key.
  if (walk.some((row) => Object.values(row).includes(null))) {
    db.run(`DELETE FROM status_cards WHERE status_id IN (SELECT status_id ${WALK_SQL}) AND ${WALKED_FAILS}`, now);
  }
  for (const row of walk) {
    const { id, url, attempts, claim, generation, enqueued } = row;
    if (
      id === null ||
      url === null ||
      attempts === null ||
      claim === null ||
      generation === null ||
      enqueued === null
    ) {
      continue;
    }
    // Expired before given up: such a row is handled as the expiry batch handles it, whatever its attempts.
    if (enqueued < cutoff) {
      out[expireCard(db, id, true, now)]++;
      continue;
    }
    if (attempts >= CARD_MAX_ATTEMPTS) {
      out.givenUp++;
      deleteCard(db, id);
      continue;
    }
    if (claim + 1 > SAFE_INTEGER_MAX || db.first(`SELECT ${cardEligibleSql("?1")} AS e`, id)?.e !== 1) {
      deleteCard(db, id);
      continue;
    }
    const copied = db.run(DONOR_COPY_SQL, id, now - CARD_FRESH_MS);
    if (copied > 0) {
      // A fresh status (enqueued within its day): the copy's pending image, when a claim could take it, moves to now.
      promoteCardImage(db, id, now);
      out.attached++;
      continue;
    }
    // Another row's open hold on the URL, by the claimed index's exact predicate and a seek on due_at.
    const held = db.first<{ until: number }>(
      `SELECT h.due_at AS until FROM status_cards t
				CROSS JOIN status_cards h INDEXED BY ${CARD_CLAIMED_INDEX} ON h.url = t.url AND h.attempts > 0 AND h.due_at > ?2
			WHERE t.status_id = ?1 AND CAST(h.url AS BLOB) = CAST(t.url AS BLOB) AND h.status_id <> t.status_id
			LIMIT 1`,
      id,
      now,
    );
    if (held !== undefined) {
      db.run("UPDATE status_cards SET due_at = ?2 WHERE status_id = ?1", id, held.until);
      out.deferred++;
      continue;
    }
    const token = db.first<{ token: number }>(
      `UPDATE status_cards SET claim = claim + 1, attempts = attempts + 1, due_at = ?2 WHERE status_id = ?1
			RETURNING claim AS token`,
      id,
      now + CARD_HOLD_MS,
    )!.token;
    const host = cardHost(url);
    const oembed =
      host === null
        ? null
        : db.first<{ template: SqlStorageValue }>(CACHED_TEMPLATE, host, now, now + OEMBED_ENDPOINT_TTL_MS)?.template;
    out.claims.push({ statusId: id, token, generation, url, oembed: typeof oembed === "string" ? oembed : null });
    if (out.claims.length >= CARD_ROUND_CLAIMS) {
      break;
    }
  }
  return out;
});

// The card's fields a round extracted (federation/link-details.ts LinkDetails, federation/card-oembed.ts): the texts
// and URLs, and the type (CARD_TYPES), the card's dimensions and, for a video, the iframe's src and its dimensions
// (null: the attribute omitted); '' for no src; the image's source URL ('' for none, migration 0070_card_images) and
// its alt text; the link type (LINK_TYPES, an extracted page's only: an oEmbed card is unknown) and the final URL, the
// card's trend identity (migration 0071_link_trends: the fetched page's URL after redirects, or the claim URL when a
// cached endpoint answered with no page fetched); and the page's fediverse:creator as the scan decoded it (null for
// none, and for an oEmbed card).
export type CardFields = {
  title: string;
  description: string;
  authorName: string;
  authorUrl: string;
  providerName: string;
  providerUrl: string;
  language: string | null;
  publishedAt: string | null;
  type: CardType;
  width: number;
  height: number;
  embedSrc: string;
  iframeWidth: number | null;
  iframeHeight: number | null;
  imageUrl: string;
  imageDescription: string;
  linkType: LinkType;
  finalUrl: string;
  creator: string | null;
};

export type CardOutcome = { kind: "card"; fields: CardFields } | { kind: "none" } | { kind: "unattempted" };

export type CardFence = { statusId: string; token: number; generation: number };

// Whether the claim `fence` names is still open on a pending row of an eligible status (see the module's head).
const FENCE = `status_id = ?1 AND claim = ?2 AND generation = ?3 AND attempts > 0 AND fetched_at IS NULL
	AND ${cardEligibleSql("?1")}`;

// A text as stored: storedText's output cut to its JSON bound (security/html.ts cutJsonString), never refused; '' for
// a value that is not a string.
export function storedCardText(value: unknown, jsonBytes: number): string {
  return typeof value === "string" ? cutJsonString(storedText(value), jsonBytes) : "";
}

// A string within `limit` code units, else '' (the SQL rule then judges it).
function boundedString(value: unknown, limit: number): string {
  return typeof value === "string" && value.length <= limit ? value : "";
}

// A safe integer to bind as a card's integer, else null. workerd binds every number as REAL: the SQL casts it back
// (integerSql) before cardDimensionSql judges it.
const integerOf = (value: unknown): number | null => (Number.isSafeInteger(value) ? (value as number) : null);
const integerSql = (parameter: string) => `CAST(${parameter} AS INTEGER)`;

// An oEmbed endpoint a cold claim discovered (federation/link-cards.ts): the page's final host (cardHost) and the
// endpoint's template.
export type CardEndpoint = { host: string; template: string };

// Whether the video's embed of the record is kept: a video with an embed_src the stored rule accepts.
const EMBED_KEPT = `(?13 = ${CARD_TYPES.video} AND ?14 <> '' AND NOT (${cardEmbedSrcPastSql("?14")}))`;

// The endpoint `endpoint` cached for its host, OEMBED_ENDPOINT_TTL_MS from `now`: replaced when the host has a row,
// else inserted while the table holds fewer than OEMBED_ENDPOINTS_MAX rows (counted over at most that many index
// entries, whatever an import holds). A host or template the stored rules refuse, or a time past SAFE_INTEGER_MAX, is
// dropped. One row at most.
function cacheEndpoint(db: Db, endpoint: unknown, now: number): void {
  if (typeof endpoint !== "object" || endpoint === null || now > SAFE_INTEGER_MAX - OEMBED_ENDPOINT_TTL_MS) {
    return;
  }
  const { host, template } = endpoint as Record<string, unknown>;
  db.run(
    `INSERT INTO card_oembed_endpoints (domain, template, expires_at)
		SELECT ?1, ?2, ?3 WHERE NOT (${oembedHostPastSql("?1")}) AND NOT (${oembedTemplatePastSql("?2")})
			AND (EXISTS (SELECT 1 FROM card_oembed_endpoints WHERE domain = ?1)
				OR (SELECT count(*) FROM (SELECT 1 FROM card_oembed_endpoints LIMIT ${OEMBED_ENDPOINTS_MAX})) < ${OEMBED_ENDPOINTS_MAX})
		ON CONFLICT (domain) DO UPDATE SET template = excluded.template, expires_at = excluded.expires_at`,
    boundedString(host, OEMBED_HOST_BYTES),
    boundedString(template, OEMBED_TEMPLATE_BYTES),
    now + OEMBED_ENDPOINT_TTL_MS,
  );
}

// ---- The unverified author (the module's head)

// A card's fediverse:creator as kept, in UTF-16 code units: the scan's bound (platform/html-scan.ts
// SCAN_LIMITS.valueChars); a longer one is none, in the round (federation/link-cards.ts storedFields) and in
// recordCard.
export const CARD_CREATOR_CHARS = SCAN_LIMITS.valueChars;

// Ruby's String#split on a string separator, without a limit: its trailing empty fields dropped.
function rubySplit(value: string, separator: string): string[] {
  const fields = value.split(separator);
  while (fields.at(-1) === "") {
    fields.pop();
  }
  return fields;
}

// The local username a card's fediverse:creator `creator` names, as ResolveAccountService resolves a name without
// WebFinger (resolve_account_service.rb:18-38, :71-88): none when it is blank (Rails' present?); else stripped (Ruby's
// strip), one leading @ removed and split on @ (rubySplit), the first field the username; local when there is no
// second field or it is `domain` in any ASCII case (sqliteLower) after one trailing / is removed
// (TagManager#local_domain?, tag_manager.rb:13-15). Any other domain names no local account: a remote account is
// never unverified, and nothing is fetched. A name Mastodon reaches only through WebFinger (another spelling of the
// domain, a port, an alias) names none here (docs/mastodon-deviations.md, "Link previews").
export function creatorUsername(creator: string, domain: string): string | null {
  if (railsBlank(creator)) {
    return null;
  }
  const [username, host] = rubySplit(rubyStrip(creator).replace(/^@/, ""), "@");
  if (username === undefined || username === "") {
    return null;
  }
  if (host === undefined) {
    return username;
  }
  return sqliteLower(host.endsWith("/") ? host.slice(0, -1) : host) === sqliteLower(domain) ? username : null;
}

// DomainNormalizable.domain_variants (domain_normalizable.rb:21-24): the host and each suffix of it after a dot
// (a.b.example: a.b.example, b.example, example), its labels split as rubySplit splits.
export function domainVariants(host: string): string[] {
  const labels = rubySplit(host, ".");
  return labels.map((_, i) => labels.slice(i).join("."));
}

// The local account a creator names, its id and its attribution domains as read (attributionDomainsSql: '[]' past
// ATTRIBUTION_DOMAINS_BYTES): one seek of the unique accounts_local_username, then its local row by key.
const CREATOR_ACCOUNT_SQL = `SELECT a.id, ${attributionDomainsSql("l.attribution_domains")} AS domains
	FROM accounts a INDEXED BY accounts_local_username
	CROSS JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = a.id
	WHERE a.domain IS NULL AND lower(a.username) = lower(?1)`;

// The account a card's creator names and does not credit, else null (FetchLinkCardService#attempt_opengraph,
// fetch_link_card_service.rb:152-171): the local account creatorUsername names for the instance's domain, when none of
// its attribution domains (presentedAttributionDomains) is one of the variants of the host of `finalUrl`, compared
// exactly as stored (Account::AttributionDomains#can_be_attributed_from?, attribution_domains.rb:14-17). The host is
// the final URL's WHATWG hostname (lowercase, punycode, no port: Mastodon's normalized host of the page's same-host
// canonical URL); none without one or past DNS_NAME_OCTETS. The account's availability is not judged (Mastodon's
// find_remote does not), and a later change of its domains or name does not judge the card again. The domain and the
// account are read only for a creator and a host.
function unverifiedAuthor(db: Db, creator: string, finalUrl: string): string | null {
  let host: string;
  try {
    host = new URL(finalUrl).hostname;
  } catch {
    return null;
  }
  if (host === "" || host.length > DNS_NAME_OCTETS) {
    return null;
  }
  const domain = instanceDomain(db);
  const username = domain === null ? null : creatorUsername(creator, domain);
  if (username === null) {
    return null;
  }
  const account = db.first<{ id: SqlStorageValue; domains: SqlStorageValue }>(CREATOR_ACCOUNT_SQL, username);
  if (account === undefined || typeof account.id !== "string" || typeof account.domains !== "string") {
    return null;
  }
  const variants = new Set(domainVariants(host));
  return presentedAttributionDomains(account.domains).some((domain) => variants.has(domain)) ? null : account.id;
}

// The outcome of one claim, under its fence, and the endpoint a cold claim discovered (cached whatever the outcome,
// unattempted included, as Mastodon caches it before fetching it). A card's texts are stored by storedCardText; an
// optional URL, the language and the publication time the triggers would refuse are dropped by the triggers' own
// rules (cardUrlPastSql, cardLanguagePastSql, isoTimeSql), and a title they refuse or that is empty means no card. A
// video whose embed_src the rule refuses (cardEmbedSrcPastSql) is stored as a link without iframe dimensions; a
// dimension past its rule is 0 (the card's) or NULL (the iframe's). A final URL the stored rule refuses is '', and the
// card then has no trend identity (it fails closed); public is set from the status and the final URL written. The
// unverified author is judged from a creator within CARD_CREATOR_CHARS (unverifiedAuthor) and kept by the stored rule
// (cardAuthorPastSql) only with the final URL written.
export const recordCard = writeOperation<
  CardFence & { outcome: CardOutcome; endpoint?: CardEndpoint; now: number },
  { held: boolean }
>((db, input) => {
  const { statusId, token, generation, now } = input;
  const outcome: CardOutcome =
    typeof input.outcome === "object" && input.outcome !== null ? input.outcome : { kind: "none" };
  if (
    typeof statusId !== "string" ||
    ![token, generation, now].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    db.first(`SELECT 1 AS x FROM status_cards WHERE ${FENCE}`, statusId, token, generation) === undefined
  ) {
    return { held: false };
  }
  cacheEndpoint(db, input.endpoint, now);
  if (outcome.kind === "unattempted") {
    db.run("UPDATE status_cards SET due_at = ?2, attempts = attempts - 1 WHERE status_id = ?1", statusId, now);
    return { held: true };
  }
  const fields = outcome.kind === "card" && typeof outcome.fields === "object" ? outcome.fields : null;
  const texts = {
    title: storedCardText(fields?.title, CARD_TEXTS.title),
    description: storedCardText(fields?.description, CARD_TEXTS.description),
    author_name: storedCardText(fields?.authorName, CARD_TEXTS.author_name),
    provider_name: storedCardText(fields?.providerName, CARD_TEXTS.provider_name),
  };
  const type = fields !== null && typeof fields.type === "string" && Object.hasOwn(CARD_TYPES, fields.type);
  const finalUrl = boundedString(fields?.finalUrl, CARD_URL_LIMIT);
  const creator = fields?.creator;
  const author =
    typeof creator === "string" && creator.length <= CARD_CREATOR_CHARS
      ? unverifiedAuthor(db, creator, finalUrl)
      : null;
  const attached =
    fields !== null &&
    db.run(
      `UPDATE status_cards SET title = ?4, description = ?5, author_name = ?6, provider_name = ?7,
				author_url = CASE WHEN ${cardUrlPastSql("?8", true)} THEN '' ELSE ?8 END,
				provider_url = CASE WHEN ${cardUrlPastSql("?9", true)} THEN '' ELSE ?9 END,
				language = CASE WHEN ${cardLanguagePastSql("?10")} THEN NULL ELSE ?10 END,
				published_at = ${isoTimeSql("?11")}, fetched_at = ?12, due_at = NULL, attempts = 0,
				card_type = CASE WHEN ${EMBED_KEPT} THEN ${CARD_TYPES.video}
					WHEN ?13 = ${CARD_TYPES.photo} THEN ${CARD_TYPES.photo} ELSE ${CARD_TYPES.link} END,
				embed_src = CASE WHEN ${EMBED_KEPT} THEN ?14 ELSE '' END,
				iframe_width = CASE WHEN ${EMBED_KEPT} THEN ${cardDimensionSql(integerSql("?15"), "NULL")} END,
				iframe_height = CASE WHEN ${EMBED_KEPT} THEN ${cardDimensionSql(integerSql("?16"), "NULL")} END,
				width = ${cardDimensionSql(integerSql("?17"), "0")}, height = ${cardDimensionSql(integerSql("?18"), "0")},
				image_url = CASE WHEN ${cardUrlPastSql("?19", false)} THEN '' ELSE ?19 END, image_id = NULL,
				image_description = ?20,
				link_type = CASE WHEN ?21 = ${LINK_TYPES.article} THEN ${LINK_TYPES.article} ELSE ${LINK_TYPES.unknown} END,
				final_url = CASE WHEN ${cardUrlPastSql("?22", false)} THEN '' ELSE ?22 END,
				public = CASE WHEN NOT (${cardUrlPastSql("?22", false)}) AND ${cardPublicSql("?1")} THEN 1 ELSE 0 END,
				unverified_author_account_id = CASE WHEN ${cardUrlPastSql("?22", false)} OR (${cardAuthorPastSql("?23")})
					THEN NULL ELSE ?23 END
			WHERE ${FENCE} AND ?4 <> '' AND NOT (${cardTextPastSql("?4", CARD_TEXTS.title)})
				AND NOT (${cardTextPastSql("?5", CARD_TEXTS.description)})
				AND NOT (${cardTextPastSql("?6", CARD_TEXTS.author_name)})
				AND NOT (${cardTextPastSql("?7", CARD_TEXTS.provider_name)})
				AND NOT (${cardTextPastSql("?20", CARD_IMAGE_DESCRIPTION_JSON_BYTES)})`,
      statusId,
      token,
      generation,
      texts.title,
      texts.description,
      texts.author_name,
      texts.provider_name,
      boundedString(fields.authorUrl, CARD_OPTIONAL_URL_LIMIT),
      boundedString(fields.providerUrl, CARD_OPTIONAL_URL_LIMIT),
      typeof fields.language === "string" && fields.language.length <= 16 ? fields.language : null,
      typeof fields.publishedAt === "string" && fields.publishedAt.length <= 32 ? fields.publishedAt : null,
      now,
      type ? CARD_TYPES[fields.type] : 0,
      boundedString(fields.embedSrc, CARD_EMBED_SRC_BYTES),
      integerOf(fields.iframeWidth),
      integerOf(fields.iframeHeight),
      integerOf(fields.width),
      integerOf(fields.height),
      boundedString(fields.imageUrl, CARD_URL_LIMIT),
      storedCardText(fields.imageDescription, CARD_IMAGE_DESCRIPTION_JSON_BYTES),
      fields.linkType === "article" ? LINK_TYPES.article : LINK_TYPES.unknown,
      finalUrl,
      author,
    ) > 0;
  if (!attached) {
    deleteCard(db, statusId);
    return { held: true };
  }
  linkCardImage(db, statusId, now - CARD_FRESH_MS, now);
  return { held: true };
});

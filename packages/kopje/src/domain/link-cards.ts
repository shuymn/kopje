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
import { joinCardImage, linkCardImage } from "./card-images";
import { NEW_GENERATION } from "./ids";
import { writeOperation } from "./operation";
import { actorUriSql, remoteAccountUrl } from "./profile-bounds";
import { parseStatusText } from "./status-text";

// Status cards (Mastodon's FetchLinkCardService and LinkCrawlWorker, app/services/fetch_link_card_service.rb, v4.5.11):
// the Store's part and the only writer of status_cards; federation/link-cards.ts is the Worker's round. Eligibility is
// R43, the departures are in docs/mastodon-deviations.md ("Link previews") and the round's bounds in
// docs/threat-model.md. Accepted risk, as in Mastodon: whoever controls a page on a host chooses, for a day, the oEmbed
// endpoint of every link on it; the endpoint still passes every NET-3 hop rule.

export const CARD_CANDIDATES = 16;
export const CARD_RAW_HREF_LIMIT = CARD_URL_LIMIT;
const CARD_HOST_LIMIT = 253 + ":65535".length;

// One captured anchor, as Mastodon's parse_urls and bad_url? read it (:79-95). `raw` is compared with the mentioned
// accounts' URLs by bytes; `url` is 'invalid' (Mastodon's InvalidURIError, no card), 'skip', or the WHATWG href.
export type CardCandidate = {
  raw: string | null;
  url: "invalid" | "skip" | { href: string | null; host: string };
};

// Bounded and type-checked again: the Worker's capture is not trusted to have done so.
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

// A url an earlier release stored or a dump imported may name another host than its actor id's, so those rows count
// too; past this many, a mention by that url is taken as a link (docs/mastodon-deviations.md, "Link previews").
export const MENTION_URL_ACCOUNTS = 200;

const ACCOUNTS_URL_INDEX = "accounts_url";

const LOCAL_MENTION_SQL = `SELECT 1 AS x FROM accounts a INDEXED BY accounts_local_username
	CROSS JOIN status_mentions m ON m.status_id = ?1 AND m.account_id = a.id
	WHERE a.domain IS NULL AND lower(a.username) = lower(?2) AND a.username = ?2`;

const ACTOR_MENTION_SQL = `SELECT CASE WHEN typeof(a.url) = 'text' THEN a.url END AS url, ${actorUriSql("a.uri")} AS uri
	FROM accounts a INDEXED BY ${ACCOUNTS_URI_INDEX}
	CROSS JOIN status_mentions m ON m.status_id = ?1 AND m.account_id = a.id
	WHERE a.uri = ?2 AND a.domain IS NOT NULL`;

const URL_MENTION_SQL = `SELECT 1 AS x FROM (SELECT id FROM accounts INDEXED BY ${ACCOUNTS_URL_INDEX}
		WHERE domain IS NOT NULL AND url = ?2 LIMIT ${MENTION_URL_ACCOUNTS}) c
	CROSS JOIN status_mentions m ON m.status_id = ?1 AND m.account_id = c.id
	LIMIT 1`;

// Mastodon's mention_link? (:97-101), which reads every mention: this starts from `raw` instead, since a converted or
// imported status keeps any number of mention rows, and compares a stored url in its stored spelling as Mastodon does.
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

export type CardLink = { href: string | null };

// With a Link (`link` undefined is an earlier build's), its href is final: LinkCrawlWorker hands it to
// FetchLinkCardService#call, which skips parse_urls (:18-24). Without one, parse_urls (:79-90); the pick is final.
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

// URL_PATTERN over the text (:80-81).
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

// Mastodon's reset_preview_card! then LinkCrawlWorker.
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

export function deleteCard(db: Db, statusId: SqlStorageValue): void {
  db.run("DELETE FROM status_cards WHERE status_id = ?", statusId);
}

export const CARD_HOLD_MS = 5 * 60 * 1000;
export const CARD_EXPIRE_MS = 24 * 60 * 60 * 1000;
export const CARD_FRESH_MS = 14 * 24 * 60 * 60 * 1000;
export const CARD_EXPIRE_BATCH = 500;
export const CARD_CLAIM_WALK = 64;
export const CARD_ROUND_CLAIMS = 6;

const DOMAIN = /^[a-z0-9.-]{1,253}$/;

function instanceDomain(db: Db): string | null {
  const domain = db.first<{ value: SqlStorageValue }>(
    "SELECT value FROM instance_settings WHERE name = 'domain'",
  )?.value;
  return typeof domain === "string" && DOMAIN.test(domain) ? domain : null;
}

// The lookup takes the claim URL's host (Mastodon's fetch_link_card_service.rb:110), the write the page's final URL's
// (:114, fetch_oembed_service.rb:71).
export function cardHost(url: string): string | null {
  try {
    const { hostname } = new URL(url);
    return DOMAIN.test(hostname) ? hostname : null;
  } catch {
    return null;
  }
}

export type CardClaim = { statusId: string; token: number; generation: number; url: string; oembed: string | null };

export type CardClaims = {
  domain: string | null;
  claims: CardClaim[];
  expired: number;
  attached: number;
  deferred: number;
  givenUp: number;
};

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

const WALKED = `${STATUS_ID_SQL} AS id,
	CASE WHEN NOT (${cardUrlPastSql("url", false)}) THEN url END AS url,
	${storedCountSql("attempts", CARD_MAX_ATTEMPTS)} AS attempts, ${storedCountSql("claim")} AS claim,
	${storedCountSql("generation")} AS generation, ${storedCountSql("enqueued_at")} AS enqueued`;

const WALKED_FAILS = `(${STATUS_ID_SQL} IS NULL OR ${cardUrlPastSql("url", false)}
	OR ${storedCountSql("attempts", CARD_MAX_ATTEMPTS)} IS NULL OR ${storedCountSql("claim")} IS NULL
	OR ${storedCountSql("generation")} IS NULL OR ${storedCountSql("enqueued_at")} IS NULL)`;

// The walk and the delete of the rows whose projection fails share this tail, so in one transaction they pick the same
// rows.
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

export const CARD_DONOR_CANDIDATES = 8;

// The target must be eligible now (R43, VIS-32), judged inside the donor stage so only for a candidate, whatever join
// order the planner picks. `public` comes from the target and the copied final URL, never from the donor.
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

// A row whose stored values fail the projection is deleted, never updated: status_cards_bounds_update would abort the
// claim.
function expireCard(db: Db, id: SqlStorageValue, ok: boolean, now: number): "attached" | "expired" {
  if (ok && db.run(DONOR_COPY_SQL, id, now - CARD_FRESH_MS) > 0) {
    return "attached";
  }
  deleteCard(db, id);
  return "expired";
}

const CACHED_TEMPLATE = `SELECT CASE WHEN NOT (${oembedTemplatePastSql("template")}) THEN template END AS template
	FROM card_oembed_endpoints WHERE domain = ?1 AND expires_at > ?2 AND expires_at <= ?3`;

export const claimCards = writeOperation<{ now: number }, CardClaims>((db, { now }) => {
  const out: CardClaims = { domain: null, claims: [], expired: 0, attached: 0, deferred: 0, givenUp: 0 };
  const domain = instanceDomain(db);
  if (domain === null || !Number.isSafeInteger(now) || now < 0) {
    return out;
  }
  out.domain = domain;
  const cutoff = now - CARD_EXPIRE_MS;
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
      joinCardImage(db, id, now);
      out.attached++;
      continue;
    }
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

const FENCE = `status_id = ?1 AND claim = ?2 AND generation = ?3 AND attempts > 0 AND fetched_at IS NULL
	AND ${cardEligibleSql("?1")}`;

export function storedCardText(value: unknown, jsonBytes: number): string {
  return typeof value === "string" ? cutJsonString(storedText(value), jsonBytes) : "";
}

function boundedString(value: unknown, limit: number): string {
  return typeof value === "string" && value.length <= limit ? value : "";
}

// workerd binds every number as REAL: the SQL casts it back (integerSql) before cardDimensionSql judges it.
const integerOf = (value: unknown): number | null => (Number.isSafeInteger(value) ? (value as number) : null);
const integerSql = (parameter: string) => `CAST(${parameter} AS INTEGER)`;

export type CardEndpoint = { host: string; template: string };

const EMBED_KEPT = `(?13 = ${CARD_TYPES.video} AND ?14 <> '' AND NOT (${cardEmbedSrcPastSql("?14")}))`;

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

export const CARD_CREATOR_CHARS = SCAN_LIMITS.valueChars;

// Ruby's String#split on a string separator, without a limit: its trailing empty fields dropped.
function rubySplit(value: string, separator: string): string[] {
  const fields = value.split(separator);
  while (fields.at(-1) === "") {
    fields.pop();
  }
  return fields;
}

// ResolveAccountService without WebFinger (resolve_account_service.rb:18-38, :71-88), with TagManager#local_domain?
// (tag_manager.rb:13-15). A name Mastodon reaches only through WebFinger names none (docs/mastodon-deviations.md).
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

// DomainNormalizable.domain_variants (domain_normalizable.rb:21-24).
export function domainVariants(host: string): string[] {
  const labels = rubySplit(host, ".");
  return labels.map((_, i) => labels.slice(i).join("."));
}

const CREATOR_ACCOUNT_SQL = `SELECT a.id, ${attributionDomainsSql("l.attribution_domains")} AS domains
	FROM accounts a INDEXED BY accounts_local_username
	CROSS JOIN local_accounts l INDEXED BY ${LOCAL_ACCOUNTS_ID_INDEX} ON l.account_id = a.id
	WHERE a.domain IS NULL AND lower(a.username) = lower(?1)`;

// FetchLinkCardService#attempt_opengraph (fetch_link_card_service.rb:152-171) and
// Account::AttributionDomains#can_be_attributed_from? (attribution_domains.rb:14-17). As Mastodon's find_remote, the
// account's availability is not judged, and a later change of its domains or name does not judge the card again.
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

// The endpoint a cold claim discovered is cached whatever the outcome, as Mastodon caches it before fetching it.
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

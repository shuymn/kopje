import { fixedColumns, selectSql } from "../db/columns";
import {
  ACCOUNTS_ID_INDEX,
  COLLECTION_ITEMS_ID_INDEX,
  COLLECTIONS_ID_INDEX,
  INSTANCE_DOMAIN_BLOCKS_DOMAIN_INDEX,
  POLL_VOTES_KEY_INDEX,
  POLLS_STATUS_INDEX,
  QUOTES_STATUS_INDEX,
  STATUSES_ID_INDEX,
} from "../db/indexes";
import type { Db } from "../db/sql";
import { DNS_NAME_UTF8_BYTES } from "../platform/domain-name";
import { DOMAIN_BYTES } from "../platform/identity-bounds";
import { isoTimeSql } from "../platform/stored-bounds";
import type { QuoteState } from "./quotes";

// Audience and visibility (Mastodon 4.5.11; docs/visibility.md): who may see a status or an account on every read
// path, who is notified, whom an author may address, and how an audience maps to ActivityPub addressing. The policy
// exists only as SQL, so feeds filter before LIMIT and no read path keeps a second copy of a rule.
// limited is Misskey's `specified` (and Mastodon's limited): silent status_mentions rows, which may see the status but
// are neither shown in `mentions` nor notified. The API shows limited as private.

export type Visibility = "public" | "unlisted" | "private" | "direct" | "limited";

export type ApiVisibility = Exclude<Visibility, "limited">;

export const API_VISIBILITIES: readonly ApiVisibility[] = ["public", "unlisted", "private", "direct"];

export function apiVisibility(visibility: Visibility): ApiVisibility {
  return visibility === "limited" ? "private" : visibility;
}

export function requiresMention(visibility: Visibility): boolean {
  return visibility === "direct" || visibility === "limited";
}

export function isDistributable(visibility: Visibility): boolean {
  return visibility === "public" || visibility === "unlisted";
}

// ---------------------------------------------------------------------------------------------------------------
// The policy, as SQL fragments. Only this module reads blocks, mutes, domain_blocks or suspended_at to decide
// visibility, and spells a set of visibilities in SQL (test-node/policy-boundary.test.ts). `s` is a statuses alias, `x`
// an account id, `viewer` the viewer's id (NULL: anonymous), `now` the time a mute's expiry is judged at.
// ---------------------------------------------------------------------------------------------------------------

// Only the auth wrappers (auth.ts) build one, from the credential.
export type ViewerContext = { readonly accountId: string | null; readonly now: string };

const VISIBILITIES: readonly Visibility[] = ["public", "unlisted", "private", "direct", "limited"];

function visibilitySetSql(member: (visibility: Visibility) => boolean): string {
  return `(${VISIBILITIES.filter(member)
    .map((visibility) => `'${visibility}'`)
    .join(", ")})`;
}

export const DISTRIBUTABLE_SQL = visibilitySetSql(isDistributable);
export const REQUIRES_MENTION_SQL = visibilitySetSql(requiresMention);
// The partial index statuses_feed declares this list in this order, and SQLite uses it only for the same list.
export const REACHES_FOLLOWERS_SQL = visibilitySetSql((visibility) => !requiresMention(visibility));

// Mastodon's Status.list_eligible_visibility (AccountStatusesFilter, R11); the predicate of statuses_feed.
export function listEligibleSql(alias: string): string {
  return `${alias}.visibility IN ${REACHES_FOLLOWERS_SQL}`;
}

export function tagPublicSql(id: string): string {
  return `(SELECT tp.visibility = 'public' FROM main.statuses tp WHERE tp.id = ${id})`;
}

export function cardPublicSql(id: string): string {
  return `coalesce((SELECT cp.visibility = 'public' FROM main.statuses cp WHERE cp.id = ${id}), 0)`;
}

export const MENTION_STATUS_COLUMNS = "requires_mention, author_id";

export function mentionStatusSql(id: string): string {
  return `(SELECT mr.visibility IN ${REQUIRES_MENTION_SQL} FROM main.statuses mr WHERE mr.id = ${id}),
		(SELECT ma.account_id FROM main.statuses ma WHERE ma.id = ${id})`;
}

// ---- Accounts. `x` is an expression for an account id, never a status or edge alias.

// R1 (Account#unavailable?), R38. `covered`: statusReads' `hoisted` coverage column, so the walk is resolved ahead of
// the statement's other cursors (docs/engineering.md "Queries").
export function availableSql(x: string, covered?: string): string {
  return `(NOT EXISTS (SELECT 1 FROM main.local_accounts pl WHERE pl.account_id = ${x} AND pl.suspended_at IS NOT NULL
		UNION ALL SELECT 1 FROM main.accounts pa INDEXED BY accounts_deleted WHERE pa.id = ${x} AND pa.deleted_at IS NOT NULL
		UNION ALL SELECT 1 FROM main.accounts ps INDEXED BY accounts_suspended
			WHERE ps.id = ${x} AND ${individuallySuspendedSql("ps")})
		AND NOT ${covered ?? guardedAccountCoveredSql(x)})`;
}

// `copied`: a column of statusReads' hoisted row, so its walk's CTEs are NOT MATERIALIZED (see StatusReads).
function guardedAccountCoveredSql(x: string, copied = false): string {
  return guardedSql(accountCoveredSql(x, copied));
}

export function availableLocalSql(l: string): string {
  return `${l}.suspended_at IS NULL`;
}

export function availableJoinedSql(a: string, l: string): string {
  return `(${availableLocalSql(l)} AND ${a}.deleted_at IS NULL AND NOT ${individuallySuspendedSql(a)}
		AND NOT ${guardedSql(domainCoveredSql(a))})`;
}

export function deletingSql(a: string): string {
  return `${a}.deleted_at IS NOT NULL`;
}

// R1 (Mastodon 4.7's Account.without_requested_deletion).
export function foundSql(a: string): string {
  return `${a}.deleted_at IS NULL`;
}

// R38
export function suspendedSql(a: string): string {
  return `${a}.suspended_at IS NOT NULL`;
}

// R38
export function activeSql(a: string): string {
  return `(${a}.deleted_at IS NULL AND ${a}.suspended_at IS NULL)`;
}

// R38
export function individuallySuspendedSql(a: string): string {
  return `(${a}.suspended_at IS NOT NULL AND ${a}.suspension_source = 'account')`;
}

// R38
export function domainMarkedSql(a: string): string {
  return `(${a}.suspended_at IS NOT NULL AND ${a}.suspension_source = 'domain')`;
}

export function blocksSql(owner: string, x: string): string {
  return `EXISTS (SELECT 1 FROM main.blocks pb WHERE pb.account_id = ${owner} AND pb.target_account_id = ${x})`;
}

export function activeMuteSql(m: string, now: string): string {
  return `(${m}.expires_at IS NULL OR ${m}.expires_at > ${now})`;
}

export function activeMuteJoinSql(m: string, owner: string, x: string, now: string): string {
  return `LEFT JOIN main.mutes ${m} INDEXED BY mutes_pair ON ${m}.account_id = ${owner} AND ${m}.target_account_id = ${x} AND ${activeMuteSql(m, now)}`;
}

export function mutesSql(owner: string, x: string, now: string, notifications = false): string {
  return `EXISTS (SELECT 1 FROM main.mutes pm WHERE pm.account_id = ${owner} AND pm.target_account_id = ${x}
		${notifications ? "AND pm.hide_notifications = 1" : ""} AND ${activeMuteSql("pm", now)})`;
}

// hostDomain's host in SQL. Delimiters are found by bytes: on a restored id with a stray continuation run, SQLite's
// instr counts the run with the character before it and substr does not, so character positions would cut the host.
export function uriHostSql(uri: string): string {
  const scheme = `instr(CAST(${uri} AS BLOB), x'3A2F2F')`;
  const rest = `(CASE WHEN ${scheme} THEN ${afterBytesSql(uri, `${scheme} + 2`)}
		ELSE substr(${uri}, 3) END)`;
  const end = (delimiter: string, hex: string) => `instr(CAST(${rest} || '${delimiter}' AS BLOB), x'${hex}')`;
  return `rtrim(lower(substr(CAST(${rest} || '/' AS BLOB), 1, min(${end("/", "2F")}, ${end(":", "3A")}) - 1)), '.')`;
}

// inDomainSql's character-position cut; it can differ from uriHostSql's byte cut on invalid UTF-8.
function uriTextHostSql(uri: string): string {
  const rest = `substr(${uri}, instr(${uri}, '://') + 3)`;
  const hostPort = `substr(${rest}, 1, instr(${rest} || '/', '/') - 1)`;
  return `rtrim(lower(substr(${hostPort}, 1, instr(${hostPort} || ':', ':') - 1)), '.')`;
}

// Mastodon's AccountDomainBlock: exactly, without subdomains, by stored domain or actor host.
export function inDomainSql(a: string, domain: string): string {
  return `(${a}.domain IS NOT NULL AND ${domain} IN (rtrim(${a}.domain, '.'), ${uriTextHostSql(`${a}.uri`)}))`;
}

// ---- Instance domain blocks (R38, VIS-30)

export const MAX_BLOCK_LABELS = 8;

// It names no outer column, so SQLite evaluates each occurrence once per statement.
export const SUSPEND_BLOCKS_SQL = `EXISTS (SELECT 1 FROM main.instance_domain_blocks INDEXED BY instance_domain_blocks_suspend
	WHERE severity = 'suspend')`;

// A CASE, not an AND: SQLite evaluates both operands of an AND in a result column.
function guardedSql(ruled: string, guard = SUSPEND_BLOCKS_SQL, otherwise = "0"): string {
  return `(CASE WHEN ${guard} THEN ${ruled} ELSE ${otherwise} END)`;
}

export const REJECT_MEDIA_BLOCKS_SQL = `EXISTS (SELECT 1 FROM main.instance_domain_blocks INDEXED BY instance_domain_blocks_reject_media
	WHERE reject_media = 1)`;

// Mastodon's DomainBlock.rule_for (app/models/domain_block.rb:68): the nearest block wins. By bytes (R-exact,
// docs/visibility.md "The label bound"). The keys and walk are CTEs, which add no expression depth
// (docs/engineering.md "Queries").
function ruledSql(keys: string, rule: string, copied = false, unnamed: "ruled" | "unruled" = "ruled"): string {
  const sought = `BETWEEN 1 AND ${MAX_BLOCK_LABELS - 1}`;
  const named = namedKeySql("d");
  const as = copied ? "AS NOT MATERIALIZED" : "AS";
  // CROSS JOIN keeps the walk the driver: a LEFT JOIN whose WHERE requires the match was planned as a scan of the
  // blocks' domain index under singleton statistics.
  const unnamedRuled = unnamed === "ruled" ? "ps.dots < 0 OR " : "";
  const join = unnamed === "ruled" ? "LEFT JOIN" : "CROSS JOIN";
  const dots = literalDotsSql("d");
  return `EXISTS (WITH RECURSIVE pk(d) ${as} (${keys}),
			ps(d, dots) ${as} (SELECT CASE WHEN (${named}) IS NOT TRUE THEN NULL WHEN ${dots} <= ${MAX_BLOCK_LABELS - 1} THEN d
						ELSE ${anchorSql("d")} END,
					CASE WHEN ${named} THEN min(${dots}, ${MAX_BLOCK_LABELS - 1}) ELSE -1 END FROM pk
				UNION ALL SELECT ${afterFirstDotSql("d")}, dots - 1 FROM ps WHERE dots > 1
					AND NOT EXISTS (SELECT 1 FROM main.instance_domain_blocks pn INDEXED BY ${INSTANCE_DOMAIN_BLOCKS_DOMAIN_INDEX}
						WHERE ps.dots ${sought} AND pn.domain = ps.d))
		SELECT 1 FROM ps ${join} main.instance_domain_blocks pr INDEXED BY ${INSTANCE_DOMAIN_BLOCKS_DOMAIN_INDEX}
			ON ps.dots ${sought} AND pr.domain = ps.d
		WHERE ${unnamedRuled}(pr.domain IS NOT NULL AND ${rule}))`;
}

function namedKeySql(d: string): string {
  return `length(CAST(${d} AS BLOB)) <= ${DNS_NAME_UTF8_BYTES}`;
}

// Removing a dot can fuse a lead byte with a stray continuation run; doubling counts every dot.
export function literalDotsSql(d: string): string {
  return `(length(replace(${d}, '.', '..')) - length(${d}))`;
}

// instr counts a stray continuation run with the character before it; substr skips by characters.
function afterBytesSql(text: string, end: string): string {
  return `substr(${text}, length(CAST(substr(CAST(${text} AS BLOB), 1, ${end}) AS TEXT)) + 1)`;
}

function afterFirstDotSql(d: string): string {
  return afterBytesSql(d, `instr(CAST(${d} AS BLOB), x'2E')`);
}

// SQLite has no instr from the right: the labels go through a JSON array (json_quote escapes no dot).
export function anchorSql(d: string): string {
  const prefix = `CAST(substr(${d}, 1, length(${d})) AS TEXT)`;
  const labels = `('[' || replace(json_quote(${prefix}), '.', '","') || ']')`;
  const sum = (from: number, to: number): string =>
    from === to
      ? `octet_length(${labels} ->> '$[#-${from}]')`
      : `(${sum(from, Math.floor((from + to) / 2))} + ${sum(Math.floor((from + to) / 2) + 1, to)})`;
  return `CAST(substr(CAST(${prefix} AS BLOB), -(${sum(1, MAX_BLOCK_LABELS)} + ${MAX_BLOCK_LABELS - 1})) AS TEXT)`;
}

function coveredSql(keys: string, copied = false): string {
  return ruledSql(keys, "pr.severity = 'suspend'", copied);
}

// R38 reject_media (Mastodon's DomainBlock.reject_media?, app/models/domain_block.rb:58-60).
function mediaRejectedSql(keys: string): string {
  return guardedSql(
    ruledSql(keys, "pr.reject_media = 1"),
    REJECT_MEDIA_BLOCKS_SQL,
    `EXISTS (WITH pk(d) AS (${keys}) SELECT 1 FROM pk WHERE (${namedKeySql("d")}) IS NOT TRUE)`,
  );
}

// #1560, VIS-30 (Mastodon's DomainBlock.reject_media?(account.domain)).
export function presentedMediaRejectedSql(x: string): string {
  return guardedSql(
    ruledSql(`SELECT rtrim(${x}.domain, '.') WHERE ${x}.domain IS NOT NULL`, "pr.reject_media = 1", false, "unruled"),
    REJECT_MEDIA_BLOCKS_SQL,
  );
}

export function hostCoveredSql(host: string): string {
  return coveredSql(`SELECT ${host}`);
}

function accountKeysSql(a: string, from: string): string {
  return `SELECT DISTINCT CASE pv.n WHEN 1 THEN rtrim(${a}.domain, '.') ELSE ${uriHostSql(`${a}.uri`)} END
		FROM ${from} (SELECT 1 AS n UNION ALL SELECT 2) pv WHERE ${a}.domain IS NOT NULL`;
}

export function domainCoveredSql(a: string): string {
  return coveredSql(accountKeysSql(a, ""));
}

function accountCoveredSql(x: string, copied = false): string {
  return coveredSql(
    `${accountKeysSql("pc", `main.accounts pc INDEXED BY ${ACCOUNTS_ID_INDEX} CROSS JOIN`)} AND pc.id = ${x}`,
    copied,
  );
}

export function hostMediaRejectedSql(host: string): string {
  return mediaRejectedSql(`SELECT ${host}`);
}

// Mastodon's DomainBlock.reject_media?(account.domain) judges the stored domain only.
export function domainMediaRejectedSql(a: string): string {
  return mediaRejectedSql(`SELECT rtrim(${a}.domain, '.') WHERE ${a}.domain IS NOT NULL`);
}

export function accountMediaRejectedSql(x: string): string {
  return mediaRejectedSql(`SELECT rtrim(pm.domain, '.') FROM main.accounts pm INDEXED BY ${ACCOUNTS_ID_INDEX}
		WHERE pm.id = ${x} AND pm.domain IS NOT NULL`);
}

export function domainBlocksSql(owner: string, x: string): string {
  return `EXISTS (SELECT 1 FROM main.accounts pda INDEXED BY ${ACCOUNTS_ID_INDEX}
		CROSS JOIN main.domain_blocks pdb ON pdb.account_id = ${owner} AND ${inDomainSql("pda", "pdb.domain")}
		WHERE pda.id = ${x})`;
}

export function blocksDomain(db: Db, owner: string, domain: string): boolean {
  return (
    db.first("SELECT 1 AS x FROM main.domain_blocks WHERE account_id = ?1 AND domain = ?2", owner, domain) !== undefined
  );
}

// R17, R23 (Mastodon's ProcessMentionsService drops the mention).
export function blockedSql(owner: string, x: string): string {
  return `(${blocksSql(owner, x)} OR ${domainBlocksSql(owner, x)})`;
}

// R7 (StatusFilter)
export function filteredForSql(x: string, viewer: string, now: string): string {
  return `(${viewer} IS NOT NULL AND ${x} IS NOT ${viewer}
		AND (${blocksSql(viewer, x)} OR ${mutesSql(viewer, x, now)} OR ${domainBlocksSql(viewer, x)}))`;
}

// R12
export function listedForSql(x: string, viewer: string, now: string): string {
  return `(${availableSql(x)} AND NOT ${filteredForSql(x, viewer, now)} AND NOT ${blocksSql(x, viewer)})`;
}

// R17
export function mentionableBySql(x: string, author: string): string {
  return `(${availableSql(x)} AND NOT ${blockedSql(author, x)})`;
}

export function movedTargetShownSql(m: string): string {
  return `(${m}.domain IS NULL OR length(CAST(${m}.domain AS BLOB)) <= ${DOMAIN_BYTES})`;
}

// Account#moved?
function movedSql(x: string): string {
  return `EXISTS (SELECT 1 FROM main.accounts pmv INDEXED BY ${ACCOUNTS_ID_INDEX}
		CROSS JOIN main.accounts pmt INDEXED BY ${ACCOUNTS_ID_INDEX} ON pmt.id = pmv.moved_to_account_id
		WHERE pmv.id = ${x} AND ${movedTargetShownSql("pmt")})`;
}

export function movedRowSql(a: string): string {
  return `(CASE WHEN ${a}.moved_to_account_id IS NULL THEN 0 ELSE EXISTS (SELECT 1 FROM main.accounts pmt
		INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE pmt.id = ${a}.moved_to_account_id AND ${movedTargetShownSql("pmt")}) END)`;
}

// R21 (docs/mastodon-deviations.md, Accounts).
export function moveTargetHeldSql(x: string): string {
  return `(${movedSql(x)} OR EXISTS (SELECT 1 FROM main.accounts pmp INDEXED BY ${ACCOUNTS_ID_INDEX}
		WHERE pmp.id = ${x} AND pmp.move_pending = 1))`;
}

// R21 (FollowService)
export function followableBySql(x: string, viewer: string): string {
  return `(${availableSql(x)} AND ${x} <> ${viewer} AND NOT ${movedSql(x)} AND NOT ${blocksSql(x, viewer)}
		AND NOT ${blockedSql(viewer, x)})`;
}

// R14 (Account::Search). No move term: search resolution answers a moved account, as Mastodon's
// ResolveAccountService and ResolveURLService do.
export function findableBySql(x: string, viewer: string): string {
  return `(${availableSql(x)} AND NOT ${domainBlocksSql(viewer, x)})`;
}

// R14 (Account::Search). Mastodon puts a moved exact address first at offset 0 only (AccountSearchService#exact_match);
// Kopje keeps it at its rank on any page (docs/mastodon-deviations.md, Search).
export function accountSearchListedSql(a: string, viewer: string, domain: string, username: string): string {
  return `(${findableBySql(`${a}.id`, viewer)}
		AND (coalesce(${a}.domain = ${domain} AND lower(${a}.username) = ${username}, 0) OR NOT ${movedRowSql(a)}))`;
}

// R8 on the link timeline (Mastodon's LinkFeed, Account.discoverable).
export function linkFeedAuthorSql(s: string): string {
  return `EXISTS (SELECT 1 FROM main.accounts da INDEXED BY ${ACCOUNTS_ID_INDEX}
		WHERE da.id = ${s}.account_id AND da.discoverable = 1 AND NOT ${movedRowSql("da")})`;
}

// Account#hide_collections
export function hidesCollectionsSql(x: string): string {
  return `(EXISTS (SELECT 1 FROM main.local_accounts ph WHERE ph.account_id = ${x} AND ph.hide_collections = 1)
		OR EXISTS (SELECT 1 FROM main.accounts pha INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE pha.id = ${x} AND pha.hide_collections = 1))`;
}

// R13 (FollowerAccountsController#hide_results?)
export function followListsShownSql(owner: string, viewer: string): string {
  return `(${availableSql(owner)}
		AND (${owner} IS ${viewer} OR (NOT ${hidesCollectionsSql(owner)} AND NOT ${blocksSql(owner, viewer)})))`;
}

// R13 (Account#excluded_from_timeline_account_ids)
export function followListedSql(x: string, owner: string, viewer: string, now: string): string {
  return `(${viewer} IS NULL OR ${viewer} IS ${owner}
		OR NOT (${blocksSql(viewer, x)} OR ${blocksSql(x, viewer)} OR ${mutesSql(viewer, x, now)}))`;
}

// R39 (AccountSuggestions::FriendsOfFriendsSource), VIS-8.
export function suggestionSourceSql(owner: string, viewer: string): string {
  return followListsShownSql(owner, viewer);
}

// R39
export function suggestionCandidateSql(a: string, viewer: string): string {
  return `(${a}.id <> ${viewer} AND ${a}.discoverable = 1 AND ${a}.move_pending = 0
		AND NOT ${movedRowSql(a)}
		AND NOT EXISTS (SELECT 1 FROM main.follows pf WHERE pf.account_id = ${viewer} AND pf.target_account_id = ${a}.id)
		AND NOT EXISTS (SELECT 1 FROM main.follow_recommendation_mutes pr
			WHERE pr.account_id = ${viewer} AND pr.target_account_id = ${a}.id))`;
}

// R28 (Accounts::EndorsementsController#set_endorsed_accounts)
export function endorsementsShownSql(owner: string): string {
  return availableSql(owner);
}

// R28 (`endorsed_accounts.without_suspended`)
export function endorsementListedSql(x: string): string {
  return availableSql(x);
}

// R40 (Announcement.published)
export function announcementShownSql(a: string): string {
  return `${a}.published = 1`;
}

// ---- Statuses. `s` is the alias of a statuses row.

// It names no status, so SQLite evaluates it once per query; a CASE guards the lookup (an AND may evaluate both).
function remoteSql(viewer: string): string {
  return `EXISTS (SELECT 1 FROM main.accounts pv INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE pv.id = ${viewer} AND pv.domain IS NOT NULL)`;
}

// R41 (Trends::Statuses#eligible?, app/models/trends/statuses.rb:91-115).
export function trendableStatusSql(s: string, now: string, langs: string): string {
  const plain = (r: string) =>
    `${r}.sensitive = 0 AND trim(${r}.spoiler_text, ' ' || char(9, 10, 11, 12, 13)) = ''
		AND EXISTS (SELECT 1 FROM main.accounts ${r}_ta INDEXED BY ${ACCOUNTS_ID_INDEX}
			WHERE ${r}_ta.id = ${r}.account_id AND ${r}_ta.discoverable = 1)`;
  return `(${s}.visibility = 'public' AND ${s}.reblog_of_id IS NULL AND ${s}.in_reply_to_uri IS NULL AND ${plain(s)}
		AND ${s}.language IN (SELECT value FROM json_each(${langs}))
		AND ${isoTimeSql(`${s}.published_at`)} <= ${now}
		AND ${visibleSql(s, "NULL")}
		AND (NOT EXISTS (SELECT 1 FROM main.quotes ${s}_tq WHERE ${s}_tq.status_id = ${s}.id)
			OR EXISTS (SELECT 1 FROM main.quotes ${s}_tq CROSS JOIN main.statuses ${s}_tqs ON ${s}_tqs.id = ${s}_tq.quoted_status_id
				WHERE ${s}_tq.status_id = ${s}.id AND (${s}_tq.state = 'accepted' OR ${s}_tq.legacy = 0)
					AND ${s}_tqs.visibility = 'public' AND ${plain(`${s}_tqs`)} AND ${availableSql(`${s}_tqs.account_id`)})))`;
}

// R43 (Mastodon's FetchLinkCardService, app/services/fetch_link_card_service.rb:22).
export function cardEligibleSql(id: string): string {
  return `EXISTS (SELECT 1 FROM main.statuses ce INDEXED BY ${STATUSES_ID_INDEX} WHERE ce.id = ${id}
		AND ce.reblog_of_id IS NULL AND ce.visibility IN ${DISTRIBUTABLE_SQL} AND ${availableSql("ce.account_id")}
		AND NOT EXISTS (SELECT 1 FROM main.media_attachments cm WHERE cm.status_id = ce.id AND cm.shown = 1)
		AND NOT EXISTS (SELECT 1 FROM main.quotes cq WHERE cq.status_id = ce.id))`;
}

// R2 (StatusPolicy#show?)
export function visibleSql(s: string, viewer: string): string {
  return coveredVisibleSql(s, viewer, undefined);
}

function coveredVisibleSql(s: string, viewer: string, covered: string | undefined): string {
  return `(${availableSql(`${s}.account_id`, covered)} AND ${s}.withdrawn = 0
		AND (${s}.account_id IS ${viewer}
			OR (NOT ${blocksSql(`${s}.account_id`, viewer)} AND ${audienceCaseSql(s, viewer)})))`;
}

// R2
function audienceCaseSql(s: string, viewer: string): string {
  return `(CASE WHEN ${s}.visibility IN ${DISTRIBUTABLE_SQL}
		THEN CASE WHEN ${remoteSql(viewer)} THEN NOT ${domainBlocksSql(`${s}.account_id`, viewer)} ELSE 1 END
		ELSE (${s}.visibility = 'private' AND EXISTS (SELECT 1 FROM main.follows fo
				WHERE fo.account_id IS ${viewer} AND fo.target_account_id = ${s}.account_id AND fo.state = 'accepted'))
			OR EXISTS (SELECT 1 FROM main.status_mentions sm WHERE sm.status_id = ${s}.id AND sm.account_id IS ${viewer})
		END)`;
}

// The part of R2 a candidate window keeps (docs/visibility.md "Read bounds").
export function audienceSql(s: string, viewer: string): string {
  const row = (r: string) => `(${r}.account_id IS ${viewer} OR (${r}.withdrawn = 0 AND ${audienceCaseSql(r, viewer)}))`;
  return `(${row(s)} AND (${s}.reblog_of_id IS NULL
		OR EXISTS (SELECT 1 FROM main.statuses ${s}_ao WHERE ${s}_ao.id = ${s}.reblog_of_id AND ${row(`${s}_ao`)})))`;
}

type Coverage = { readonly author: string; readonly original: string };

type RuleOptions = { readonly viewable?: true; readonly coverage?: Coverage | undefined };

// R3
function viewableSql(s: string, viewer: string): string {
  return `(${visibleSql(s, viewer)} AND (${s}.reblog_of_id IS NULL OR EXISTS (SELECT 1 FROM main.statuses ${s}_o
		WHERE ${s}_o.id = ${s}.reblog_of_id AND ${visibleSql(`${s}_o`, viewer)})))`;
}

// R8
export function listableSql(s: string, viewer: string, now: string, options: RuleOptions = {}): string {
  const visible = (r: string, covered: string | undefined) =>
    options.viewable === true ? "" : `${coveredVisibleSql(r, viewer, covered)} AND `;
  return `(${visible(s, options.coverage?.author)}NOT ${filteredForSql(`${s}.account_id`, viewer, now)}
		AND (${s}.reblog_of_id IS NULL OR EXISTS (SELECT 1 FROM main.statuses ${s}_o WHERE ${s}_o.id = ${s}.reblog_of_id
			AND ${visible(`${s}_o`, options.coverage?.original)}NOT ${filteredForSql(`${s}_o.account_id`, viewer, now)})))`;
}

// R9 (FeedManager#filter_from_home; for followed hashtags FeedManager#filter_from_tags?).
export function homeFilterSql(s: string, viewer: string, now: string, options: RuleOptions = {}): string {
  return `(${listableSql(s, viewer, now, options)}
		AND (${s}.account_id IS ${viewer} OR NOT EXISTS (SELECT 1 FROM main.status_mentions phm
			WHERE phm.status_id IN (${s}.id, ${s}.reblog_of_id) AND phm.silent = 0
			AND (${blocksSql(viewer, "phm.account_id")} OR ${mutesSql(viewer, "phm.account_id", now)}))))`;
}

// R33 (Mastodon's streaming server, streaming/index.js streamFrom).
export function mentionsFilteredFor(db: Db, viewerId: string, now: string, statusId: string): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM main.status_mentions fm WHERE fm.status_id = ?2 AND fm.silent = 0
				AND (${blocksSql("?1", "fm.account_id")} OR ${mutesSql("?1", "fm.account_id", "?3")})
			LIMIT 1`,
      viewerId,
      statusId,
      now,
    ) !== undefined
  );
}

export function canView(db: Db, viewerId: string | null, statusId: string): boolean {
  return (
    db.first(
      `SELECT 1 AS ok FROM main.statuses s WHERE s.id = ?2 AND ${viewableSql("s", "?1")}`,
      viewerId,
      statusId,
    ) !== undefined
  );
}

// ---- Status ids the presenter accepts (status-presenter.ts): only the functions below make one, and
// test-node/policy-boundary.test.ts keeps every other module from making one.

declare const visibleStatus: unique symbol;
declare const ownStatus: unique symbol;

export type VisibleStatusId = string & { readonly [visibleStatus]: true };

// R2
export type OwnStatusId = string & { readonly [ownStatus]: true };

type Visible<T> = T extends string ? VisibleStatusId : T;

export type WithVisibleStatus<Row, K extends keyof Row> = { [P in keyof Row]: P extends K ? Visible<Row[P]> : Row[P] };

export type StatusRule = "visible" | "listable" | "homeFilter";

export type StatusSelect = {
  readonly from?: string | undefined;
  readonly join?: string | undefined;
  readonly where?: string;
  readonly and?: string | undefined;
  readonly tail?: string;
};

export type AuthorWindows = {
  readonly authors: string;
  readonly from?: string;
  readonly join?: string;
  readonly author?: string;
  readonly where?: string;
  readonly and?: string;
  readonly tail: string;
};

export type TagWindows = {
  readonly tags: string;
  readonly tag: string;
  readonly from: string;
  readonly join: string;
  readonly where?: string;
  readonly and?: string;
  readonly tail: string;
};

type Columns<Extra, Id extends string> = { readonly [K in keyof Extra]: string } & { readonly [K in Id]?: never };

type Row = Record<string, SqlStorageValue>;

// The status queries of one viewer: every query is written here, and the ids it returns are ones the rule passed.
// `at.only` narrows each read to one status, for the streaming API's positioned reads (R33).
// `at.hoisted` reads that status's row (and its original's) once in a flattened subquery `hp`, so each coverage walk's
// CTE is resolved ahead of the branches' cursors (workerd's cursor rule, docs/engineering.md "Queries"). SQLite counts
// the uses of the copies together and would materialize their walks' CTEs, a materialized CTE being read again from its
// table, so the copies' CTEs are NOT MATERIALIZED. No fragment a branch holds names `hp`
// (test-node/hoisted-alias.test.ts).
export type StatusReads = {
  // oxlint-disable-next-line typescript/no-generated-empty-object-type -- no further columns unless named
  select<Extra extends Row = Record<never, never>>(
    db: Db,
    rule: StatusRule,
    query: StatusSelect & { readonly with?: string; readonly columns?: Columns<Extra, "id"> },
    ...params: SqlStorageValue[]
  ): (Extra & { id: VisibleStatusId })[];
  union(
    db: Db,
    rule: StatusRule,
    query: {
      readonly all: boolean;
      readonly branches: readonly (StatusSelect | AuthorWindows | TagWindows)[];
      readonly tail: string;
    },
    ...params: SqlStorageValue[]
  ): { id: VisibleStatusId }[];
  authorShown(
    db: Db,
    rule: StatusRule,
    query: { readonly author: string; readonly and?: string },
    ...params: SqlStorageValue[]
  ): boolean;
  authorRule(rule: StatusRule, author: string): string;
  // R15, R37; Notification.browserable.
  notifications<Extra extends Row>(
    db: Db,
    query: NotificationQuery & {
      readonly columns: Columns<Extra, "status_id">;
      readonly admin: string | null;
      readonly within?: string;
    },
    ...params: SqlStorageValue[]
  ): (Extra & { status_id: VisibleStatusId | null })[];
  notificationWindow(db: Db, query: NotificationQuery, ...params: SqlStorageValue[]): { id: string }[];
  onlyAuthor(): string;
};

export type NotificationQuery = {
  readonly where: string;
  readonly tail?: string;
  readonly includeFiltered: boolean;
  readonly range?: { readonly max: string; readonly min: string };
  readonly group?: string;
};

const HOISTED = "hp";

export function statusReads(
  viewer: ViewerContext | null,
  at: { readonly viewer: string; readonly now?: string; readonly only?: string; readonly hoisted?: true },
): StatusReads {
  if (at.hoisted === true && at.only === undefined) {
    throw new Error("a hoisted read is narrowed to one status");
  }
  const hoisted = at.hoisted === true ? at.only : undefined;
  const coverage =
    hoisted === undefined
      ? undefined
      : { author: `${HOISTED}.author_covered`, original: `${HOISTED}.original_covered` };
  const now = () => {
    if (viewer === null || at.now === undefined) {
      throw new Error("this rule needs the time of the read");
    }
    return at.now;
  };
  const ruleSql = (rule: StatusRule) => {
    switch (rule) {
      case "visible":
        return coveredVisibleSql("s", at.viewer, coverage?.author);
      case "listable":
        return listableSql("s", at.viewer, now(), { coverage });
      case "homeFilter":
        return homeFilterSql("s", at.viewer, now(), { coverage });
    }
  };
  const where = (...terms: (string | undefined)[]) =>
    terms.flatMap((term) => (term === undefined || term.trim() === "" ? [] : [`(${term})`])).join(" AND ");
  const columns = (extra: Record<string, string> | undefined, id: string) =>
    Object.entries(extra ?? {})
      .map(([name, expression]) => {
        if (!/^[a-z_][a-z0-9_]*$/.test(name) || name === id) {
          throw new Error(`a status query cannot select a column named ${name}`);
        }
        return `, ${expression} AS ${name}`;
      })
      .join("");
  const only = at.only === undefined ? undefined : `s.id = ${at.only}`;
  const selectSql = (rule: string, q: StatusSelect, extra?: Record<string, string>) =>
    `SELECT s.id AS id${columns(extra, "id")} FROM ${q.from ?? ""} main.statuses s ${q.join ?? ""}
		WHERE ${where(only, q.where, rule, q.and)} ${q.tail ?? ""}`;
  const authorRuleSql = (rule: StatusRule, x: string, covered?: string) => {
    const visible = `${availableSql(x, covered)} AND (${x} IS ${at.viewer} OR NOT ${blocksSql(x, at.viewer)})`;
    return rule === "visible" ? visible : `${visible} AND NOT ${filteredForSql(x, at.viewer, now())}`;
  };
  const branchSql = (rule: StatusRule, q: StatusSelect | AuthorWindows | TagWindows) => {
    if ("tags" in q) {
      const window = selectSql(ruleSql(rule), {
        from: q.from,
        join: q.join,
        where: `${q.tag} = g.name${q.where === undefined ? "" : ` AND ${q.where}`}`,
        and: q.and,
        tail: q.tail,
      });
      const tags =
        at.only === undefined
          ? q.tags
          : `SELECT * FROM (${q.tags}) WHERE name IN (SELECT ot.name FROM main.status_tags ot WHERE ot.status_id = ${at.only})`;
      return `SELECT w.id AS id FROM (${tags}) g CROSS JOIN main.statuses w ON w.id IN (${window})`;
    }
    if (!("authors" in q)) {
      return selectSql(ruleSql(rule), q);
    }
    const window = selectSql(ruleSql(rule), {
      from: q.from,
      join: q.join,
      where: `${q.author ?? "s.account_id"} = a.account_id${q.where === undefined ? "" : ` AND ${q.where}`}`,
      and: q.and,
      tail: q.tail,
    });
    const author =
      at.only === undefined
        ? undefined
        : `wa.account_id = ${coverage === undefined ? `(SELECT oa.account_id FROM main.statuses oa WHERE oa.id = ${at.only})` : `${HOISTED}.author`}`;
    const authors = `SELECT wa.account_id FROM (${q.authors}) wa WHERE ${where(author, authorRuleSql(rule, "wa.account_id", coverage?.author))}`;
    return `SELECT w.id AS id FROM (${authors}) a CROSS JOIN main.statuses w ON w.id IN (${window})`;
  };
  const notificationGroupSql = (query: NotificationQuery) =>
    query.group === undefined ? `n.id > ${dismissedSql(at.viewer, "n.group_key")}` : `n.group_key = ${query.group}`;
  // RES-7
  const notificationIndex = (query: NotificationQuery) =>
    query.group !== undefined
      ? "notifications_group"
      : query.includeFiltered
        ? "notifications_account"
        : "notifications_unfiltered";
  const notificationScope = (query: NotificationQuery, groups: boolean) => {
    // A term of its own, so the plan reads notifications_unfiltered.
    const unfiltered = query.includeFiltered ? undefined : UNFILTERED_SQL;
    // A second bound on either side may be the one the plan walks by.
    const floor = keptFloorSql(at.viewer, query.group ?? null);
    const range = `n.id > max(coalesce(CAST(${query.range?.min ?? "NULL"} AS INTEGER), 0), ${floor})
			${query.range === undefined ? "" : `AND n.id < coalesce(CAST(${query.range.max} AS INTEGER), 1e19)`}`;
    const group = groups || query.group !== undefined ? notificationGroupSql(query) : undefined;
    return [range, group, unfiltered];
  };
  const run = <T extends Row>(db: Db, query: string, params: SqlStorageValue[]): T[] => {
    const bound = (placeholder: string) => {
      const index = /^\?([1-9]\d*)$/.exec(placeholder)?.[1];
      return index === undefined ? undefined : params[Number(index) - 1];
    };
    if (bound(at.viewer) !== (viewer?.accountId ?? null) || (at.now !== undefined && bound(at.now) !== viewer?.now)) {
      throw new Error("a status query must bind the viewer's account id and time");
    }
    return db.all<T>(query, ...params);
  };
  return {
    // oxlint-disable-next-line typescript/no-generated-empty-object-type -- no further columns unless named
    select<Extra extends Row = Record<never, never>>(
      db: Db,
      rule: StatusRule,
      query: StatusSelect & { readonly with?: string; readonly columns?: Columns<Extra, "id"> },
      ...params: SqlStorageValue[]
    ) {
      if (hoisted !== undefined) {
        throw new Error("a hoisted read is a union");
      }
      const sql = `${query.with ?? ""} ${selectSql(ruleSql(rule), query, query.columns)}`;
      return run<Extra & { id: VisibleStatusId }>(db, sql, params);
    },
    union(db, rule, query, ...params) {
      const branches = query.branches.map((branch) => `SELECT * FROM (${branchSql(rule, branch)})`);
      const union = `SELECT id FROM (${branches.join(query.all ? " UNION ALL " : " UNION ")}) ${query.tail}`;
      if (hoisted === undefined) {
        return run<{ id: VisibleStatusId }>(db, union, params);
      }
      return run<{ id: VisibleStatusId }>(
        db,
        `SELECT ${HOISTED}.id AS id FROM (SELECT x.id AS id, x.account_id AS author,
					${guardedAccountCoveredSql("x.account_id", true)} AS author_covered,
					${guardedAccountCoveredSql("xo.account_id", true)} AS original_covered
				FROM main.statuses x INDEXED BY ${STATUSES_ID_INDEX}
				LEFT JOIN main.statuses xo INDEXED BY ${STATUSES_ID_INDEX} ON xo.id = x.reblog_of_id
				WHERE x.id = ${hoisted}) ${HOISTED}
			WHERE ${HOISTED}.id IN (${union})`,
        params,
      );
    },
    onlyAuthor() {
      if (hoisted === undefined) {
        throw new Error("only a hoisted read names its status's author");
      }
      return `${HOISTED}.author`;
    },
    authorRule(rule, author) {
      return authorRuleSql(rule, author);
    },
    authorShown(db, rule, query, ...params) {
      return (
        run<{ shown: number }>(
          db,
          `SELECT 1 AS shown WHERE ${where(authorRuleSql(rule, query.author), query.and)}`,
          params,
        ).length > 0
      );
    },
    notifications<Extra extends Row>(
      db: Db,
      query: NotificationQuery & {
        readonly columns: Columns<Extra, "status_id">;
        readonly admin: string | null;
        readonly within?: string;
      },
      ...params: SqlStorageValue[]
    ) {
      const admin =
        viewer !== null && viewer.accountId !== null && query.admin === viewer.accountId ? at.viewer : "NULL";
      const rule = shownNotificationSql("n", at.viewer, now(), admin);
      const from =
        query.within === undefined
          ? `main.notifications n INDEXED BY ${notificationIndex(query)}`
          : `json_each(${query.within}) c CROSS JOIN main.notifications n INDEXED BY notifications_account
						ON n.id = CAST(json_extract(c.value, '$.id') AS INTEGER)`;
      const scope = query.within === undefined ? notificationScope(query, true) : [notificationGroupSql(query)];
      return run<Extra & { status_id: VisibleStatusId | null }>(
        db,
        `SELECT n.status_id AS status_id${columns(query.columns, "status_id")} FROM ${from}
				WHERE ${where(`n.account_id = ${at.viewer}`, ...scope, query.where, rule)} ${query.tail ?? ""}`,
        params,
      );
    },
    notificationWindow(db, query, ...params) {
      return db.all<{ id: string }>(
        `SELECT CAST(n.id AS TEXT) AS id FROM main.notifications n INDEXED BY ${notificationIndex(query)}
				WHERE ${where(`n.account_id = ${at.viewer}`, ...notificationScope(query, false), query.where)} ${query.tail ?? ""}`,
        ...params,
      );
    },
  };
}

export const CAPTURE_BOOST_SCAN = 2000;

// R32, R3.
export function deleteAudience(
  db: Db,
  statusId: string,
  viewers: readonly string[],
  boosts: number,
  scan = CAPTURE_BOOST_SCAN,
): { accountId: string; boosts: string[] }[] {
  const found = db.all<{ id: string }>(
    "SELECT id FROM main.statuses INDEXED BY statuses_reblog WHERE reblog_of_id = ? AND reblog_of_id IS NOT NULL LIMIT ?",
    statusId,
    scan + 1,
  ).length;
  const candidates =
    found <= scan
      ? `SELECT r.id FROM main.statuses r INDEXED BY statuses_reblog
				WHERE r.reblog_of_id = ?2 AND r.reblog_of_id IS NOT NULL AND r.withdrawn = 0 AND (r.account_id = ?1
				OR EXISTS (SELECT 1 FROM main.follows f
					WHERE f.account_id = ?1 AND f.target_account_id = r.account_id AND f.state = 'accepted'))`
      : `SELECT r.id FROM main.statuses r INDEXED BY statuses_account_reblogs_kept
				WHERE r.account_id = ?1 AND r.reblog_of_id = ?2 AND r.reblog_of_id IS NOT NULL AND r.withdrawn = 0
				UNION SELECT r.id FROM main.follows f CROSS JOIN main.statuses r INDEXED BY statuses_account_reblogs_kept
					ON r.account_id = f.target_account_id AND r.reblog_of_id = ?2 AND r.reblog_of_id IS NOT NULL
						AND r.withdrawn = 0
				WHERE f.account_id = ?1 AND f.state = 'accepted'`;
  return viewers.flatMap((viewerId) => {
    if (!canView(db, viewerId, statusId)) {
      return [];
    }
    const ids =
      found === 0
        ? []
        : db
            .all<{ id: string }>(
              `SELECT b.id FROM (${candidates}) b
							WHERE EXISTS (SELECT 1 FROM main.statuses s INDEXED BY ${STATUSES_ID_INDEX} WHERE s.id = b.id AND ${viewableSql("s", "?1")})
							ORDER BY b.id LIMIT ?3`,
              viewerId,
              statusId,
              boosts,
            )
            .map((row) => row.id);
    return [{ accountId: viewerId, boosts: ids }];
  });
}

export function viewableStatusIds(db: Db, viewerId: string | null, statusIds: readonly string[]): VisibleStatusId[] {
  if (statusIds.length === 0) {
    return [];
  }
  return db
    .all<{ id: string }>(
      `SELECT s.id FROM json_each(?2) c CROSS JOIN main.statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = c.value
			WHERE ${viewableSql("s", "?1")}`,
      viewerId,
      JSON.stringify([...new Set(statusIds)]),
    )
    .map((row) => row.id as VisibleStatusId);
}

export function viewableStatusId(db: Db, viewerId: string | null, statusId: string): VisibleStatusId | null {
  return canView(db, viewerId, statusId) ? (statusId as VisibleStatusId) : null;
}

// R2
export function ownStatusId(db: Db, authorId: string, statusId: string): OwnStatusId | null {
  return db.first(
    "SELECT 1 AS own FROM main.statuses WHERE id = ? AND account_id = ? AND withdrawn = 0",
    statusId,
    authorId,
  ) === undefined
    ? null
    : (statusId as OwnStatusId);
}

// ---- Quotes (R35, VIS-27; Mastodon 4.5's REST::BaseQuoteSerializer and StatusFilter#filter_state_for_quote).

export type ApiQuoteState = QuoteState | "unauthorized" | "blocked_domain" | "blocked_account" | "muted_account";

export type QuoteRead = { status_id: string; state: ApiQuoteState; quoted_status_id: VisibleStatusId | null };

// R35 (test-node/policy-boundary.test.ts).
export type QuoteReads = {
  // R35 (docs/visibility.md).
  of(db: Db, statusIds: readonly string[], source?: readonly string[]): QuoteRead[];
};

export const QUOTE_READ_COLUMNS = fixedColumns(
  {
    status_id: "r.status_id",
    state: "r.state",
    quoted_status_id: `CASE WHEN r.state IN ('accepted', 'blocked_domain', 'blocked_account', 'muted_account')
			OR (r.stored <> 'accepted' AND r.visible AND r.status_id IN (SELECT value FROM json_each(?4)))
		THEN r.quoted END`,
  },
  { status_id: 18, state: 15, quoted_status_id: 18 },
);

export function quotedStatusIdSql(status: string): string {
  return `(SELECT q.quoted_status_id FROM main.quotes q WHERE q.status_id = ${status})`;
}

export function quoteReads(viewer: ViewerContext): QuoteReads {
  return {
    of(db, statusIds, source = []) {
      if (statusIds.length === 0) {
        return [];
      }
      // A withdrawn quoted status is deleted, with no id, for its author too, as Mastodon's serializer treats a
      // discarded one (base_quote_serializer.rb:10).
      return db.all<QuoteRead>(
        `SELECT ${selectSql(QUOTE_READ_COLUMNS.columns)}
				FROM (SELECT v.status_id, v.stored, v.quoted, v.visible,
						CASE WHEN v.stored <> 'accepted' THEN v.stored
							WHEN v.quoted IS NULL THEN 'deleted'
							WHEN v.author IS ?2 THEN 'accepted'
							WHEN NOT v.visible THEN 'unauthorized'
							WHEN ?2 IS NOT NULL AND ${domainBlocksSql("?2", "v.author")} THEN 'blocked_domain'
							WHEN ?2 IS NOT NULL AND ${blocksSql("?2", "v.author")} THEN 'blocked_account'
							WHEN ?2 IS NOT NULL AND ${mutesSql("?2", "v.author", "?3")} THEN 'muted_account'
							ELSE 'accepted' END AS state
					FROM (SELECT q.status_id, q.state AS stored, t.id AS quoted, t.account_id AS author,
							CASE WHEN t.id IS NULL THEN 0 ELSE ${visibleSql("t", "?2")} END AS visible
						FROM main.quotes q LEFT JOIN main.statuses t INDEXED BY ${STATUSES_ID_INDEX}
							ON t.id = q.quoted_status_id AND t.withdrawn = 0
						WHERE q.status_id IN (SELECT value FROM json_each(?1)) AND (q.legacy = 0 OR q.state = 'accepted')) v) r
				ORDER BY r.status_id`,
        JSON.stringify(statusIds),
        viewer.accountId,
        viewer.now,
        JSON.stringify(source),
      );
    },
  };
}

// ---- Quote policies (R36; Mastodon 4.5's Status::InteractionPolicyConcern). Mastodon's bit flags, automatic
// approval in the high 16 bits.

export const QUOTE_POLICY_FLAGS = { unsupported_policy: 1, public: 2, followers: 4, following: 8 } as const;

export type QuotePolicyFlag = keyof typeof QUOTE_POLICY_FLAGS;

// Mastodon's QUOTE_APPROVAL_POLICY_FLAGS order.
const QUOTE_POLICY_FLAG_ORDER = Object.keys(QUOTE_POLICY_FLAGS) as QuotePolicyFlag[];

export type QuotePolicyName = "public" | "followers" | "nobody";

export const QUOTE_POLICY_NAMES: readonly QuotePolicyName[] = ["public", "followers", "nobody"];

// Api::InteractionPoliciesConcern#quote_approval_policy and Status#downgrade_quote_policy.
export function storedQuotePolicy(name: QuotePolicyName, visibility: Visibility): number {
  if (!isDistributable(visibility)) {
    return 0;
  }
  switch (name) {
    case "public":
      return QUOTE_POLICY_FLAGS.public << 16;
    case "followers":
      return QUOTE_POLICY_FLAGS.followers << 16;
    case "nobody":
      return 0;
  }
}

// Status#quote_policy_as_keys
export function quotePolicyFlags(policy: number, kind: "automatic" | "manual"): QuotePolicyFlag[] {
  const half = kind === "automatic" ? policy >> 16 : policy & 0xffff;
  return QUOTE_POLICY_FLAG_ORDER.filter((flag) => (half & QUOTE_POLICY_FLAGS[flag]) !== 0);
}

// R36 (Status#quote_policy_for_account).
export function quotePolicySql(t: string, quoter: string): string {
  const { unsupported_policy, public: everyone, followers, following } = QUOTE_POLICY_FLAGS;
  const follower = `EXISTS (SELECT 1 FROM main.follows qpf
		WHERE qpf.account_id = ${quoter} AND qpf.target_account_id = ${t}.account_id AND qpf.state = 'accepted')`;
  const followed = `EXISTS (SELECT 1 FROM main.follows qpg
		WHERE qpg.account_id = ${t}.account_id AND qpg.target_account_id = ${quoter} AND qpg.state = 'accepted')`;
  const allows = (half: string) => `((${half}) & ${everyone} <> 0
		OR ((${half}) & ${followers} <> 0 AND ${follower})
		OR ((${half}) & ${following} <> 0 AND ${followed}))`;
  const automatic = `(${t}.quote_policy >> 16)`;
  const manual = `(${t}.quote_policy & 65535)`;
  return `(CASE WHEN ${quoter} IS NULL THEN 'denied'
		WHEN ${allows(automatic)} THEN 'automatic'
		WHEN ${allows(manual)} THEN 'manual'
		WHEN (${automatic} | ${manual}) & ${unsupported_policy} <> 0 THEN 'unknown'
		ELSE 'denied' END)`;
}

// R36 (StatusPolicy#quote? with Quote's validations).
export function mayQuoteSql(t: string, quoter: string): string {
  return `(${t}.reblog_of_id IS NULL AND ${viewableSql(t, quoter)} AND NOT ${blockedSql(quoter, `${t}.account_id`)}
		AND ((${t}.account_id = ${quoter} AND ${t}.visibility IN ${REACHES_FOLLOWERS_SQL})
			OR (${t}.visibility IN ${DISTRIBUTABLE_SQL} AND ${quotePolicySql(t, quoter)} <> 'denied')))`;
}

// Mastodon's quote_approval.current_user, read as R36 decides it: stricter than Mastodon, which reads the policy
// alone, so a client never offers a quote that the post would refuse.
export type QuoteApprovalReads = {
  of(db: Db, statusIds: readonly string[]): Map<string, "automatic" | "manual" | "unknown" | "denied">;
};

export const QUOTE_APPROVAL_COLUMNS = fixedColumns(
  {
    id: "t.id",
    current_user: `CASE WHEN ${mayQuoteSql("t", "?2")}
			THEN CASE WHEN t.account_id = ?2 THEN 'automatic' ELSE ${quotePolicySql("t", "?2")} END
			ELSE 'denied' END`,
  },
  { id: 18, current_user: 9 },
);

export function quoteApprovalReads(viewer: ViewerContext): QuoteApprovalReads {
  return {
    of(db, statusIds) {
      if (viewer.accountId === null || statusIds.length === 0) {
        return new Map();
      }
      const rows = db.all<{ id: string; current_user: "automatic" | "manual" | "unknown" | "denied" }>(
        `SELECT ${selectSql(QUOTE_APPROVAL_COLUMNS.columns)} FROM main.statuses t INDEXED BY ${STATUSES_ID_INDEX}
				WHERE t.id IN (SELECT value FROM json_each(?1))`,
        JSON.stringify(statusIds),
        viewer.accountId,
      );
      return new Map(rows.map((row) => [row.id, row.current_user]));
    },
  };
}

// R26
export function scheduledOwnSql(ss: string, viewer: string): string {
  return `${ss}.account_id = ${viewer}`;
}

// R44
export function annualReportOwnSql(r: string, viewer: string): string {
  return `${r}.account_id = ${viewer}`;
}

// R44
export function annualReportCountedSql(s: string): string {
  return `${s}.withdrawn = 0`;
}

// ---- Collections (R45). `viewer` NULL: anonymous or app-only (Mastodon's nil current_account).

// R45, R1 (docs/mastodon-deviations.md, "Collections").
export function collectionFoundSql(c: string): string {
  return availableSql(`${c}.account_id`);
}

// R45 (CollectionPolicy#show?, AccountPolicy#index_collections?)
export function collectionShownSql(c: string, viewer: string): string {
  return `(${collectionFoundSql(c)} AND ${collectionViewerSql(c, viewer)})`;
}

// R45
export function collectionViewerSql(c: string, viewer: string): string {
  return `(${viewer} IS NULL OR NOT ${blockedSql(`${c}.account_id`, viewer)})`;
}

// R45 (CollectionsController#set_collections)
export function collectionListedSql(c: string, viewer: string): string {
  return `(${collectionShownSql(c, viewer)} AND (${c}.discoverable = 1 OR ${c}.account_id IS ${viewer}))`;
}

// R45 (Collection#items_for), ID-9.
export function collectionItemShownSql(i: string, c: string, viewer: string): string {
  return `(${i}.account_id IS NOT NULL AND ${availableSql(`${i}.account_id`)}
		AND (${i}.state = 1 OR (${i}.state = 0 AND ${c}.account_id IS ${viewer}))
		AND (${c}.local = 1 OR ${i}.uri IS NOT NULL OR (${viewer} IS NOT NULL AND ${i}.account_id = ${viewer}))
		AND (${viewer} IS NULL OR NOT ${blocksSql(viewer, `${i}.account_id`)}))`;
}

// InteractionPolicy::POLICY_FLAGS, automatic half in the high 16 bits; SubPolicy#as_keys order.
export const FEATURE_POLICY_FLAGS = {
  unsupported_policy: 1,
  public: 2,
  followers: 4,
  following: 8,
  disabled: 16,
} as const;

export type FeaturePolicyFlag = keyof typeof FEATURE_POLICY_FLAGS;

// SubPolicy#as_keys
export function featurePolicyKeys(half: number): FeaturePolicyFlag[] {
  return (Object.keys(FEATURE_POLICY_FLAGS) as FeaturePolicyFlag[]).filter(
    (key) => (half & FEATURE_POLICY_FLAGS[key]) !== 0,
  );
}

// R45 (Account#feature_policy_for_account, AccountPolicy#feature?; docs/mastodon-deviations.md, "Collections").
export function featureApprovalSql(a: string, viewer: string): string {
  const follows = (follower: string, target: string) => `EXISTS (SELECT 1 FROM main.follows pff
			WHERE pff.account_id = ${follower} AND pff.target_account_id = ${target} AND pff.state = 'accepted')`;
  const half = (shift: number) => {
    const flag = (name: FeaturePolicyFlag) =>
      `((${a}.feature_policy >> ${shift}) & ${FEATURE_POLICY_FLAGS[name]}) <> 0`;
    return `(${flag("public")} OR (${flag("followers")} AND ${follows(viewer, `${a}.id`)})
			OR (${flag("following")} AND ${follows(`${a}.id`, viewer)}))`;
  };
  const unsupported = FEATURE_POLICY_FLAGS.unsupported_policy;
  return `CASE WHEN ${viewer} IS NULL OR NOT ${availableSql(`${a}.id`)} OR ${blocksSql(`${a}.id`, viewer)}
			OR ${blocksSql(viewer, `${a}.id`)} THEN 'denied'
		WHEN ${a}.domain IS NOT NULL THEN CASE WHEN ${a}.feature_policy = 0 THEN 'missing'
			WHEN ${half(16)} THEN 'automatic'
			WHEN ${half(0)} THEN 'manual'
			WHEN (${a}.feature_policy & ${(unsupported << 16) | unsupported}) <> 0 THEN 'unknown'
			ELSE 'denied' END
		WHEN ${a}.discoverable IS NOT 1 THEN 'denied'
		WHEN ${a}.locked = 1 AND ${a}.id <> ${viewer} AND NOT ${follows(viewer, `${a}.id`)} THEN 'denied'
		ELSE 'automatic' END`;
}

export type FeatureApproval = "automatic" | "manual" | "unknown" | "missing" | "denied";

export const FEATURE_APPROVAL_COLUMNS = fixedColumns(
  { id: "a.id", current_user: featureApprovalSql("a", "?2") },
  { id: 18, current_user: 9 },
);

export function featureApprovalReads(
  db: Db,
  accountIds: readonly string[],
  viewerId: string | null,
): Map<string, FeatureApproval> {
  if (viewerId === null || accountIds.length === 0) {
    return new Map();
  }
  const rows = db.all<{ id: string; current_user: FeatureApproval }>(
    `SELECT ${selectSql(FEATURE_APPROVAL_COLUMNS.columns)} FROM main.accounts a INDEXED BY ${ACCOUNTS_ID_INDEX}
				WHERE a.id IN (SELECT value FROM json_each(?1))`,
    JSON.stringify(accountIds),
    viewerId,
  );
  return new Map(rows.map((row) => [row.id, row.current_user]));
}

// R45 (AccountPolicy#feature?, Account#featureable_by?)
export function mayFeatureSql(owner: string, member: string): string {
  return `coalesce((SELECT ${featureApprovalSql("pfm", owner)} FROM main.accounts pfm INDEXED BY ${ACCOUNTS_ID_INDEX}
		WHERE pfm.id = ${member}) IN ('automatic', 'manual'), 0)`;
}

// R45 (Account#featured_in_collections, AccountPolicy#index_featured_in_collections?)
export function inCollectionsSql(i: string, c: string, viewer: string): string {
  return `(${i}.account_id = ${viewer} AND ${collectionFoundSql(c)})`;
}

// R27 (PollPolicy#vote?), POLL-2.
export function mayVoteSql(s: string, voter: string): string {
  return `(${viewableSql(s, voter)} AND NOT ${blockedSql(voter, `${s}.account_id`)})`;
}

// ---- Notifications.

// Status.without_replies
export const NOT_A_REPLY_TO_OTHERS = "(s.in_reply_to_uri IS NULL OR s.in_reply_to_account_id = s.account_id)";

function silencedSql(r: string, a: string, now: string): string {
  return `(${blocksSql(r, a)} OR ${mutesSql(r, a, now, true)})`;
}

// R15, R35, R37, R42, R45 (NotifyService::DropCondition#drop?, FeedManager#filter_from_mentions,
// FeedInsertWorker#notify?). Each arm is written where `type` may be that type and as early as its terms allow, so
// every statement holding the rule prepares within CTE_GUARD_LIMIT cursors (docs/engineering.md "Queries").
export function shownSql(
  r: string,
  type: string,
  from: string,
  status: string,
  now: string,
  admin: string,
  warning: string,
  item: string,
  collection: string,
): string {
  const terms = [
    `(${from} <> ${r} OR ${type} IN ('poll', 'moderation_warning'))`,
    armSql(
      type,
      "moderation_warning",
      `(${from} = ${r}
			AND EXISTS (SELECT 1 FROM main.account_warnings aw WHERE aw.id = ${warning} AND aw.target_account_id = ${r}))`,
    ),
    armSql(type, "admin.report", `${r} IS ${admin}`),
    availableSql(from),
    `NOT ${silencedSql(r, from, now)}`,
    `NOT ${blocksSql(from, r)}`,
    `NOT ${domainBlocksSql(r, from)}`,
    `(${status} IS NULL OR EXISTS (SELECT 1 FROM main.statuses s WHERE s.id = ${status} AND ${viewableSql("s", r)}))`,
    armSql(
      type,
      "quoted_update",
      `EXISTS (SELECT 1 FROM main.quotes nq INDEXED BY ${QUOTES_STATUS_INDEX}
			CROSS JOIN main.statuses nt INDEXED BY ${STATUSES_ID_INDEX} ON nt.id = nq.quoted_status_id
			WHERE nq.status_id = ${status} AND nq.state = 'accepted' AND ${viewableSql("nt", r)})`,
    ),
    // R45
    armSql(
      type,
      "added_to_collection",
      `(EXISTS (SELECT 1 FROM main.collection_items nci INDEXED BY ${COLLECTION_ITEMS_ID_INDEX}
				CROSS JOIN main.collections ncc INDEXED BY ${COLLECTIONS_ID_INDEX} ON ncc.id = nci.collection_id
			WHERE nci.id = ${item} AND ncc.account_id = ${from})
			AND NOT ${domainBlocksSql(from, r)})`,
    ),
    armSql(
      type,
      "collection_update",
      `(EXISTS (SELECT 1 FROM main.collections ncu INDEXED BY ${COLLECTIONS_ID_INDEX}
			WHERE ncu.id = ${collection} AND ncu.account_id = ${from})
			AND NOT ${domainBlocksSql(from, r)})`,
    ),
    armSql(
      type,
      "reblog",
      `EXISTS (SELECT 1 FROM main.statuses nr WHERE nr.account_id = ${from} AND nr.reblog_of_id = ${status}
			AND nr.withdrawn = 0 AND (nr.account_id IS ${r} OR ${audienceCaseSql("nr", r)}))`,
    ),
    armSql(
      type,
      "mention",
      `NOT EXISTS (SELECT 1 FROM main.statuses mt WHERE mt.id = ${status}
			AND (EXISTS (SELECT 1 FROM main.status_mentions mm WHERE mm.status_id = mt.id AND mm.silent = 0
					AND ${silencedSql(r, "mm.account_id", now)})
				OR (mt.in_reply_to_account_id IS NOT NULL AND ${silencedSql(r, "mt.in_reply_to_account_id", now)})))`,
    ),
    armSql(
      type,
      "status",
      `EXISTS (SELECT 1 FROM main.statuses s WHERE s.id = ${status}
			AND ${NOT_A_REPLY_TO_OTHERS} AND ${homeFilterSql("s", r, now, { viewable: true })})`,
    ),
  ];
  return `(${terms.filter((term) => term !== undefined).join("\n\t\tAND ")})`;
}

function armSql(type: string, t: string, body: string): string | undefined {
  if (/^'[^']*'$/.test(type)) {
    return type === `'${t}'` ? body : undefined;
  }
  return `(${type} <> '${t}' OR ${body})`;
}

// R15
export function shownNotificationSql(n: string, r: string, now: string, admin: string): string {
  return shownSql(
    r,
    `${n}.type`,
    `${n}.from_account_id`,
    `${n}.status_id`,
    now,
    admin,
    `${n}.account_warning_id`,
    `${n}.collection_item_id`,
    `${n}.collection_id`,
  );
}

// R31 (Account#muting_conversation?)
export function conversationMutedSql(owner: string, thread: string): string {
  return `EXISTS (SELECT 1 FROM main.conversation_mutes pcm WHERE pcm.account_id = ${owner} AND pcm.thread = ${thread})`;
}

// R15, R31 (NotifyService#drop?, NotifyService::DropCondition#conversation_muted?).
export function notifiedSql(
  r: string,
  type: string,
  from: string,
  status: string,
  now: string,
  admin: string,
  warning: string,
  item: string,
  collection: string,
): string {
  return `((${status} IS NULL OR NOT EXISTS (SELECT 1 FROM main.statuses nc INDEXED BY ${STATUSES_ID_INDEX} WHERE nc.id = ${status}
			AND ${conversationMutedSql(r, "nc.thread")}))
		AND ${shownSql(r, type, from, status, now, admin, warning, item, collection)})`;
}

// ---- Notification policies (R15; Mastodon 4.5's NotifyService::DropCondition and FilterCondition).

// Notification.browserable
export const UNFILTERED_SQL = "n.filtered = 0";

// ---- Cleared notifications and dismissed groups (R15).

export function keptFloorSql(r: string, group: string | null): string {
  const cleared = `coalesce((SELECT kc.max_id FROM main.notification_clears kc WHERE kc.account_id = ${r}), 0)`;
  return group === null ? cleared : `max(${cleared}, ${dismissedSql(r, group)})`;
}

function dismissedSql(r: string, group: string): string {
  return `coalesce((SELECT kd.max_id FROM main.notification_dismissals kd
		WHERE kd.account_id = ${r} AND kd.group_key = ${group}), 0)`;
}

export function keptSql(n: string): string {
  return `(${n}.id > ${keptFloorSql(`${n}.account_id`, null)}
		AND ${n}.id > ${dismissedSql(`${n}.account_id`, `${n}.group_key`)})`;
}

// Notification::PROPERTIES `filterable` (app/models/notification.rb:37-105).
export const FILTERABLE_TYPES: readonly string[] = [
  "mention",
  "reblog",
  "follow",
  "follow_request",
  "favourite",
  "quote",
  "added_to_collection",
];

// NotificationPolicy's enums (app/models/notification_policy.rb:35-40 in v4.7.5).
export type PolicyChoice = "accept" | "filter" | "drop";

// Mastodon's defaults (app/models/notification_policy.rb:8-13 in v4.7.5; for_bots from 4.6).
export const POLICY_DEFAULTS = {
  for_not_following: "accept",
  for_not_followers: "accept",
  for_new_accounts: "accept",
  for_private_mentions: "filter",
  for_limited_accounts: "filter",
  for_bots: "accept",
} as const satisfies Record<string, PolicyChoice>;

export type PolicyColumn = keyof typeof POLICY_DEFAULTS;

// Account::AUTOMATED_ACTOR_TYPES (app/models/account.rb:90 in v4.7.5), compared exactly (Account#bot?, :213-215).
const BOT_ACTOR_TYPES = ["Application", "Service"] as const;

export function isBotActorType(actorType: unknown): boolean {
  return (BOT_ACTOR_TYPES as readonly unknown[]).includes(actorType);
}

// BaseCondition::NEW_FOLLOWER_THRESHOLD and NEW_ACCOUNT_THRESHOLD (app/services/notify_service.rb:20-22).
const NEW_FOLLOWER_DAYS = 3;
const NEW_ACCOUNT_DAYS = 30;

// statuses_that_mention_sender's depth_limit (app/services/notify_service.rb:90 and :102).
export const PRIVATE_MENTION_WALK = 100;

function policyChoiceSql(r: string, column: PolicyColumn): string {
  return `coalesce((SELECT pp.${column} FROM main.notification_policies pp WHERE pp.account_id = ${r}), '${POLICY_DEFAULTS[column]}')`;
}

function daysBeforeSql(now: string, days: number): string {
  return `strftime('%Y-%m-%dT%H:%M:%fZ', ${now}, '-${days} days')`;
}

// BaseCondition#not_following? (:47-49)
function notFollowingSql(r: string, from: string): string {
  return `NOT EXISTS (SELECT 1 FROM main.follows pf WHERE pf.account_id = ${r} AND pf.target_account_id = ${from}
		AND pf.state = 'accepted')`;
}

// BaseCondition#not_follower? (:45-48). An accepted follow's time is its acceptance, when Mastodon creates the Follow
// (follow_request.rb:33-45).
function notFollowerSql(r: string, from: string, now: string): string {
  return `NOT EXISTS (SELECT 1 FROM main.follows pr WHERE pr.account_id = ${from} AND pr.target_account_id = ${r}
		AND pr.state = 'accepted' AND pr.created_at <= ${daysBeforeSql(now, NEW_FOLLOWER_DAYS)})`;
}

// BaseCondition#new_account? (:56-58)
function newAccountSql(from: string, now: string): string {
  return `EXISTS (SELECT 1 FROM main.accounts pn INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE pn.id = ${from}
		AND pn.created_at > ${daysBeforeSql(now, NEW_ACCOUNT_DAYS)})`;
}

// BaseCondition#from_bot? (app/services/notify_service.rb:101-103 in v4.7.5), compared BINARY.
function botSql(from: string): string {
  return `EXISTS (SELECT 1 FROM main.accounts pb INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE pb.id = ${from}
		AND pb.actor_type IN (${BOT_ACTOR_TYPES.map((t) => `'${t}'`).join(", ")}))`;
}

// BaseCondition#private_mention_not_in_response? (:76-109).
function privateMentionNotInResponseSql(r: string, type: string, from: string, status: string): string {
  const mentionsSender = (s: string) => `EXISTS (SELECT 1 FROM main.status_mentions pm WHERE pm.status_id = ${s}.id
		AND pm.account_id = ${from} AND pm.silent = 0)`;
  return `(${type} = 'mention' AND EXISTS (SELECT 1 FROM main.statuses pd INDEXED BY ${STATUSES_ID_INDEX} WHERE pd.id = ${status}
		AND pd.visibility = 'direct' AND NOT (pd.in_reply_to_id IS NOT NULL AND EXISTS (
			WITH RECURSIVE pw(id, parent, hit, depth) AS (
				SELECT ps.id, ps.in_reply_to_id, ${mentionsSender("ps")}, 0 FROM main.statuses ps INDEXED BY ${STATUSES_ID_INDEX}
				WHERE ps.id = pd.in_reply_to_id
				UNION ALL
				SELECT ps.id, ps.in_reply_to_id, ps.account_id = ${r} AND ${mentionsSender("ps")}, pw.depth + 1
				FROM pw CROSS JOIN main.statuses ps INDEXED BY ${STATUSES_ID_INDEX} ON ps.id = pw.parent
				WHERE pw.hit = 0 AND pw.depth < ${PRIVATE_MENTION_WALK})
			SELECT 1 FROM pw CROSS JOIN main.statuses pa INDEXED BY ${STATUSES_ID_INDEX} ON pa.id = pw.id
			WHERE pw.hit AND pa.account_id = ${r} AND pa.visibility = 'direct'))))`;
}

// Mastodon's blocked_by_*_policy? (:154-172) and filtered_by_*_policy? (:190-208). Kopje silences no account: the
// limited condition matches a notification its writer marks `limited` (NotifyService's `silenced`, mastodon#37583).
function policyMatchesSql(
  choice: Exclude<PolicyChoice, "accept">,
  r: string,
  type: string,
  from: string,
  status: string,
  now: string,
  limited: string,
): string {
  const is = (column: PolicyColumn) => `${policyChoiceSql(r, column)} = '${choice}'`;
  return `(${notFollowingSql(r, from)} AND (${is("for_not_following")}
			OR (${is("for_new_accounts")} AND ${newAccountSql(from, now)})
			OR (${is("for_private_mentions")} AND ${privateMentionNotInResponseSql(r, type, from, status)})
			OR (${limited} = 1 AND ${is("for_limited_accounts")})
			OR (${is("for_bots")} AND ${botSql(from)})))
		OR (${is("for_not_followers")} AND ${notFollowerSql(r, from, now)})`;
}

// R15 (NotifyService#drop? and #filter?, app/services/notify_service.rb:113-134 and :176-186). Kopje has no staff role
// that bypasses blocks (from_staff? is false).
export function notificationPolicySql(
  r: string,
  type: string,
  from: string,
  status: string,
  now: string,
  limited: string,
): string {
  return `(CASE WHEN ${type} NOT IN (${FILTERABLE_TYPES.map((t) => `'${t}'`).join(", ")})
			OR EXISTS (SELECT 1 FROM main.notification_permissions pp WHERE pp.account_id = ${r} AND pp.from_account_id = ${from})
		THEN 'accept'
		WHEN ${policyMatchesSql("drop", r, type, from, status, now, limited)} THEN 'drop'
		WHEN ${policyMatchesSql("filter", r, type, from, status, now, limited)} THEN 'filter'
		ELSE 'accept' END)`;
}

// ---------------------------------------------------------------------------------------------------------------
// ActivityPub addressing.
// ---------------------------------------------------------------------------------------------------------------

export const PUBLIC_COLLECTION = "https://www.w3.org/ns/activitystreams#Public";

const PUBLIC_FORMS = new Set([PUBLIC_COLLECTION, "as:Public", "Public"]);

export function isPublicCollection(uri: string): boolean {
  return PUBLIC_FORMS.has(uri);
}

export type StatusMention = { accountId: string; silent: boolean };

export type InboundAddressing = {
  to: readonly string[];
  cc: readonly string[];
  followersUri: string | null;
  mentionUris: readonly string[];
  // Unknown recipients are not fetched and are dropped.
  known: ReadonlyMap<string, string>;
  deliveredTo?: string | null;
};

// Mastodon's StatusParser#visibility and ProcessStatus#process_audience.
export function interpretAddressing(input: InboundAddressing): { visibility: Visibility; mentions: StatusMention[] } {
  let visibility: Visibility;
  if (input.to.some(isPublicCollection)) {
    visibility = "public";
  } else if (input.cc.some(isPublicCollection)) {
    visibility = "unlisted";
  } else if (input.followersUri !== null && input.to.includes(input.followersUri)) {
    visibility = "private";
  } else {
    visibility = "direct";
  }
  const mentions = new Map<string, StatusMention>();
  for (const uri of input.mentionUris) {
    const accountId = input.known.get(uri);
    if (accountId !== undefined) {
      mentions.set(accountId, { accountId, silent: false });
    }
  }
  for (const uri of [...input.to, ...input.cc]) {
    const accountId = input.known.get(uri);
    if (accountId !== undefined && !mentions.has(accountId)) {
      mentions.set(accountId, { accountId, silent: true });
    }
  }
  const deliveredTo = input.deliveredTo ?? null;
  if (deliveredTo !== null && !mentions.has(deliveredTo)) {
    mentions.set(deliveredTo, { accountId: deliveredTo, silent: true });
  }
  const list = [...mentions.values()];
  if (visibility === "direct" && list.some((mention) => mention.silent)) {
    visibility = "limited";
  }
  return { visibility, mentions: list };
}

export type Recipient = { accountId: string; uri: string; silent: boolean };

// Mastodon's ActivityPub::TagManager#to and #cc. Silent recipients are never written into the addressing.
export function addressingOf(
  visibility: Visibility,
  followersUri: string,
  recipients: readonly Recipient[],
): { to: string[]; cc: string[] } {
  const mentioned = recipients.filter((r) => !r.silent).map((r) => r.uri);
  switch (visibility) {
    case "public":
      return { to: [PUBLIC_COLLECTION], cc: [followersUri, ...mentioned] };
    case "unlisted":
      return { to: [followersUri], cc: [PUBLIC_COLLECTION, ...mentioned] };
    case "private":
      return { to: [followersUri], cc: mentioned };
    case "direct":
    case "limited":
      return { to: mentioned, cc: [] };
  }
}

// VIS-3
export type Audience = {
  followers: boolean;
  accounts: string[];
  pollVoters?: string;
  status?: string;
  distributable?: true;
  shares?: string[];
  receiptShares?: string[];
};

export function audienceOf(visibility: Visibility, recipients: readonly Recipient[], extra: readonly string[] = []) {
  const accounts = new Set([...recipients.map((r) => r.accountId), ...extra]);
  return { followers: !requiresMention(visibility), accounts: [...accounts] } satisfies Audience;
}

// ---------------------------------------------------------------------------------------------------------------
// Outbound recipients (R22, R23): nothing else selects the followers or the addressed accounts of an activity.
// ---------------------------------------------------------------------------------------------------------------

// R1, VIS-13, VIS-15. Mastodon 4.5 filters only content by block or domain block: FavouriteService, FollowService,
// BlockService, RejectFollowService and ActivityPub::UpdateDistributionWorker do not.
export type OutboundKind = "content" | "retraction" | "other";

const ACTOR_TYPES = new Set(["Person", "Service", "Group", "Application", "Organization"]);

export function isActorObject(object: unknown): boolean {
  return typeof object === "object" && object !== null && ACTOR_TYPES.has(String((object as { type?: unknown }).type));
}

export function outboundKind(activity: Record<string, unknown>, withdraws = false): OutboundKind {
  switch (activity.type) {
    case "Create":
    case "Announce":
      return "content";
    case "Update":
      return isActorObject(activity.object) ? "other" : "content";
    case "Delete":
    case "Undo":
      return "retraction";
    case "Reject":
      return withdraws ? "retraction" : "other";
    default:
      return "other";
  }
}

function leavesOutSql(kind: OutboundKind, as: "follower" | "addressed", signer: string, x: string): string {
  if (kind !== "content") {
    return "0";
  }
  return `(NOT ${availableSql(x)} OR ${as === "follower" ? domainBlocksSql(signer, x) : blockedSql(signer, x)})`;
}

// R22
export function addresses(db: Db, kind: OutboundKind, signerId: string, accountId: string): boolean {
  return (
    kind !== "content" ||
    db.first(`SELECT 1 AS x WHERE NOT ${leavesOutSql(kind, "addressed", "?1", "?2")}`, signerId, accountId) !==
      undefined
  );
}

// R23, R34 (Mastodon's ReportService, app/services/report_service.rb:53-79).
export function reportForwardees(
  db: Db,
  target: string,
  statusIds: readonly string[],
  domains: readonly string[],
): string[] {
  return db
    .all<{ id: string }>(
      `SELECT t.id FROM main.accounts t INDEXED BY ${ACCOUNTS_ID_INDEX}
			WHERE t.id = ?1 AND t.domain IS NOT NULL AND t.domain IN (SELECT value FROM json_each(?3))
			UNION
			SELECT a.id FROM main.accounts t INDEXED BY ${ACCOUNTS_ID_INDEX}
			CROSS JOIN main.statuses s INDEXED BY ${STATUSES_ID_INDEX}
			CROSS JOIN main.accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.in_reply_to_account_id
			WHERE t.id = ?1 AND s.id IN (SELECT value FROM json_each(?2))
				AND a.domain IS NOT NULL AND a.domain IN (SELECT value FROM json_each(?3))
				AND COALESCE(NULLIF(a.shared_inbox_url, ''), a.inbox_url) IS NOT NULLIF(t.inbox_url, '')
				AND COALESCE(NULLIF(a.shared_inbox_url, ''), a.inbox_url) IS NOT NULLIF(t.shared_inbox_url, '')
			ORDER BY 1`,
      target,
      JSON.stringify(statusIds),
      JSON.stringify(domains),
    )
    .map((row) => row.id);
}

// R34 (ReportService#reported_status_ids, app/services/report_service.rb:84-93). Mastodon's mention term is not
// correlated to the status (report_service.rb:89); here it is the status's own mention.
export function remoteReportableSql(s: string, target: string, domain: string, follower: string): string {
  return `(${s}.account_id = ${target} AND ${s}.reblog_of_id IS NULL AND ${s}.withdrawn = 0
		AND ${availableSql(`${s}.account_id`)} AND (
		${s}.visibility IN ${DISTRIBUTABLE_SQL}
		OR (${s}.visibility = 'private' AND ${follower})
		OR EXISTS (SELECT 1 FROM main.status_mentions rm JOIN main.accounts ra ON ra.id = rm.account_id
			WHERE rm.status_id = ${s}.id AND ra.domain = ${domain})))`;
}

// RES-7
export const FOLLOWER_PROBE = 1000;

// Mastodon's `followers.with_domain(domain).exists?`. RES-7.
export function hasFollowerOn(db: Db, target: string, domain: string): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM (SELECT f.account_id FROM main.follows f INDEXED BY follows_target
				WHERE f.target_account_id = ?1 AND f.state = 'accepted' LIMIT ?3) w
			CROSS JOIN main.accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = w.account_id WHERE a.domain = ?2
			UNION ALL
			SELECT 1 FROM (SELECT a.id FROM main.accounts a INDEXED BY accounts_domain_username WHERE a.domain = ?2 LIMIT ?3) d
			WHERE EXISTS (SELECT 1 FROM main.follows f INDEXED BY follows_pair
				WHERE f.account_id = d.id AND f.target_account_id = ?1 AND f.state = 'accepted')
			LIMIT 1`,
      target,
      domain,
      FOLLOWER_PROBE,
    ) !== undefined
  );
}

// R37
export function remoteReportStatusIds(
  db: Db,
  domain: string,
  target: string,
  ids: readonly string[],
): { id: VisibleStatusId }[] {
  if (ids.length === 0) {
    return [];
  }
  const read = (follower: boolean) =>
    db.all<{ id: VisibleStatusId; is_private: number }>(
      `SELECT s.id, s.visibility = 'private' AS is_private FROM main.statuses s
			WHERE s.id IN (SELECT value FROM json_each(?1)) AND ${remoteReportableSql("s", "?2", "?3", follower ? "1" : "0")}
			ORDER BY s.id`,
      JSON.stringify(ids),
      target,
      domain,
    );
  const admitted = read(true);
  const rows =
    admitted.some((row) => row.is_private === 1) && !hasFollowerOn(db, target, domain) ? read(false) : admitted;
  return rows.map((row) => ({ id: row.id }));
}

// VIS-30
export type RemoteRecipient = { id: string; host: string };

export type ReachedInbox = RemoteRecipient & { inbox: string | null };

export type AddressedAccount = RemoteRecipient & {
  uri: string;
  inbox_url: string | null;
  shared_inbox_url: string | null;
};

// VIS-30
export const PROVENANCE_MAX = 16;

export type OutboundRecipients = {
  followers: ReachedInbox[];
  accounts: AddressedAccount[];
  voters: ReachedInbox[];
};

const RECIPIENT_COLUMNS = `a.id, ${uriHostSql("a.uri")} AS host`;

export const REACH_INBOX_BYTES = 4096;

export function reachInboxWithinSql(value: string, bytes: string): string {
  return `typeof(${value}) = 'text'
		AND length(CAST(${value} AS BLOB)) BETWEEN 1 AND ${bytes} AND instr(CAST(${value} AS BLOB), x'00') = 0`;
}

// RES-2: accounts' inbox columns have no stored bound. A shared inbox past the rule reads as none, never as the
// personal inbox.
export function reachInboxSql(a: string, bytes: string): string {
  const inbox = `COALESCE(NULLIF(${a}.shared_inbox_url, ''), ${a}.inbox_url)`;
  return `CASE WHEN ${a}.domain IS NOT NULL AND ${reachInboxWithinSql(inbox, bytes)} THEN ${inbox} END`;
}

function byInbox(query: string): string {
  return `SELECT id, host, inbox FROM (
		SELECT id, host, inbox, row_number() OVER (PARTITION BY inbox ORDER BY id) AS pn,
			row_number() OVER (PARTITION BY inbox, host ORDER BY id) AS hn,
			dense_rank() OVER (PARTITION BY inbox ORDER BY host) AS hr
		FROM (${query}))
	WHERE pn <= ${PROVENANCE_MAX + 1} OR (hn = 1 AND hr <= ${PROVENANCE_MAX + 1})`;
}

export function addressedInboxSql(a: string): string {
  return `COALESCE(NULLIF(${a}.shared_inbox_url, ''), NULLIF(${a}.inbox_url, ''))`;
}

// R23, RES-7.
export function recipientsFor(
  db: Db,
  signerId: string,
  activity: Record<string, unknown>,
  audience: Audience,
  withdraws = false,
): OutboundRecipients {
  const kind = outboundKind(activity, withdraws);
  const followers = audience.followers
    ? db.all<ReachedInbox>(
        byInbox(`SELECT ${RECIPIENT_COLUMNS}, ${reachInboxSql("a", String(REACH_INBOX_BYTES))} AS inbox
				FROM main.follows f INDEXED BY follows_target CROSS JOIN main.accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = f.account_id
				WHERE f.target_account_id = ?1 AND f.state = 'accepted' AND a.domain IS NOT NULL
					AND NOT ${leavesOutSql(kind, "follower", "?1", "a.id")}`),
        signerId,
      )
    : [];
  const addressed =
    audience.status === undefined
      ? audience.accounts
      : [...audience.accounts, ...statusAccounts(db, audience.status, audience.distributable === true)];
  const accounts = db.all<AddressedAccount>(
    `SELECT ${RECIPIENT_COLUMNS}, a.uri, NULLIF(a.inbox_url, '') AS inbox_url,
			NULLIF(a.shared_inbox_url, '') AS shared_inbox_url
		FROM main.accounts a
		WHERE a.id IN (SELECT value FROM json_each(?1)) AND a.domain IS NOT NULL
			AND NOT ${leavesOutSql(kind, "addressed", "?2", "a.id")}
		ORDER BY a.id`,
    JSON.stringify(addressed),
    ...signerParams(kind, signerId),
  );
  const voters =
    audience.pollVoters === undefined
      ? []
      : db.all<ReachedInbox>(
          byInbox(`SELECT DISTINCT ${RECIPIENT_COLUMNS}, ${reachInboxSql("a", String(REACH_INBOX_BYTES))} AS inbox
					FROM main.statuses vs INDEXED BY ${STATUSES_ID_INDEX}
						CROSS JOIN main.polls pp INDEXED BY ${POLLS_STATUS_INDEX} ON pp.status_id = vs.id AND pp.removed = 0
						CROSS JOIN main.poll_votes pv INDEXED BY ${POLL_VOTES_KEY_INDEX}
							ON pv.poll_id = pp.status_id AND pv.generation = pp.generation
						CROSS JOIN main.accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = pv.account_id
					WHERE vs.id = ?1 AND vs.account_id = ?2
						AND ${kind === "retraction" ? "1" : `vs.visibility IN ${DISTRIBUTABLE_SQL}`}
						AND a.domain IS NOT NULL AND NOT ${leavesOutSql(kind, "addressed", "?2", "a.id")}`),
          audience.pollVoters,
          signerId,
        );
  return { followers, accounts, voters };
}

function statusAccounts(db: Db, statusId: string, distributable: boolean): string[] {
  const mentioned = db
    .all<{ id: string }>("SELECT account_id AS id FROM main.status_mentions WHERE status_id = ?", statusId)
    .map((row) => row.id);
  return distributable ? [...mentioned, ...reachedAccounts(db, statusId)] : mentioned;
}

// A boost or quoting status being withdrawn still counts: the forward is staged before its evidence goes.
const SHARE_SQL = `s.account_id = ?2 AND (s.reblog_of_id IS NOT NULL
	OR EXISTS (SELECT 1 FROM main.quotes q WHERE q.status_id = s.id AND q.local = 1))`;

// RES-7
export function shareReaches(db: Db, signerId: string, shares: readonly string[]): string[] {
  return db
    .all<{ uri: string }>(
      `SELECT s.uri FROM json_each(?1) j CROSS JOIN main.statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = j.value
			WHERE ${SHARE_SQL}`,
      JSON.stringify(shares),
      signerId,
    )
    .map((row) => row.uri);
}

// StatusReachFinder. RES-7.
export function reachedAccounts(db: Db, statusId: string): string[] {
  const reached = db
    .all<{ id: string }>(
      `SELECT r.account_id AS id FROM main.statuses r INDEXED BY statuses_reblog
				CROSS JOIN main.accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = r.account_id
			WHERE r.reblog_of_id = ?1 AND a.domain IS NOT NULL
			UNION
			SELECT p.account_id FROM main.statuses s INDEXED BY ${STATUSES_ID_INDEX}
				CROSS JOIN main.statuses p INDEXED BY ${STATUSES_ID_INDEX} ON p.id = s.in_reply_to_id
				CROSS JOIN main.accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = p.account_id
			WHERE s.id = ?1 AND a.domain IS NOT NULL`,
      statusId,
    )
    .map((row) => row.id);
  return [...reached, ...reachQuoters(db, statusId)];
}

// R23 (AccountReachFinder).
export type ReachedAccount = { inbox: string | null };

const REACH_INBOX = "COALESCE(NULLIF(a.shared_inbox_url, ''), a.inbox_url)";
const REACHED_INBOX = `${reachInboxSql("a", String(REACH_INBOX_BYTES))} AS inbox`;

// DATA-6
export function reachFollowerInboxes(
  db: Db,
  accountId: string,
  after: string,
  bound: string,
  limit: number,
  bytes: number,
): { id: string; inbox: string | null }[] {
  return db.all<{ id: string; inbox: string | null }>(
    `SELECT CAST(w.id AS TEXT) AS id, ${reachInboxSql("a", "?5")} AS inbox
		FROM (SELECT f.id, f.account_id FROM main.follows f INDEXED BY follows_target
			WHERE f.target_account_id = ?1 AND f.state = 'accepted' AND f.id > CAST(?2 AS INTEGER)
				AND f.id <= CAST(?3 AS INTEGER) ORDER BY f.id LIMIT ?4) w
		LEFT JOIN main.accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = w.account_id ORDER BY w.id`,
    accountId,
    after,
    bound,
    limit,
    bytes,
  );
}

// DATA-6
export function reachFollowing(
  db: Db,
  accountId: string,
  after: string,
  bound: string,
  limit: number,
): (ReachedAccount & { bounded: number; target: string; state: string; created_at: string })[] {
  return db.all<ReachedAccount & { bounded: number; target: string; state: string; created_at: string }>(
    `SELECT f.id <= CAST(?4 AS INTEGER) AS bounded, f.target_account_id AS target, f.state, f.created_at,
			${REACHED_INBOX}
		FROM main.follows f INDEXED BY follows_pair JOIN main.accounts a ON a.id = f.target_account_id
		WHERE f.account_id = ?1 AND f.target_account_id > ?2 ORDER BY f.target_account_id LIMIT ?3`,
    accountId,
    after,
    limit,
    bound,
  );
}

export function reachMentioned(
  db: Db,
  statusId: string,
  after: string,
  limit: number,
): (ReachedAccount & { account_id: string })[] {
  return db.all<ReachedAccount & { account_id: string }>(
    `SELECT m.account_id, ${REACHED_INBOX} FROM main.status_mentions m
		JOIN main.accounts a ON a.id = m.account_id
		WHERE m.status_id = ?1 AND m.account_id > ?2 ORDER BY m.account_id LIMIT ?3`,
    statusId,
    after,
    limit,
  );
}

// AccountReachFinder#reporters_inboxes
export function reachAccount(db: Db, accountId: string): ReachedAccount | undefined {
  return db.first<ReachedAccount>(`SELECT ${REACHED_INBOX} FROM main.accounts a WHERE a.id = ?1`, accountId);
}

// StatusReachFinder#quotes_account_ids. Read in the transaction that serializes it with acceptances: a quoter is
// either reached or accepted later. RES-7.
export function reachQuoters(db: Db, statusId: string): string[] {
  return db
    .all<{ id: string }>(
      `SELECT DISTINCT s.account_id AS id FROM main.quotes q INDEXED BY quotes_accepted
				CROSS JOIN main.statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = q.status_id
				CROSS JOIN main.accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.account_id
			WHERE q.quoted_status_id = ? AND q.state = 'accepted' AND a.domain IS NOT NULL`,
      statusId,
    )
    .map((row) => row.id);
}

// R23 read a page at a time. A text value over `bound` UTF-8 bytes is read as NULL with its length, never reaching
// the Worker.
export type StagedAccount = {
  key: string;
  id: string | null;
  uri: string | null;
  uri_bytes: number | null;
  inbox_url: string | null;
  inbox_url_bytes: number | null;
  reach: string | null;
  reach_bytes: number | null;
};

export type StagedInbox = { key: string; id: string | null; inbox: string | null; inbox_bytes: number | null };

const STAGED_REACH = `${reachInboxSql("a", String(REACH_INBOX_BYTES))} AS inbox,
	length(CAST(${reachInboxSql("a", String(REACH_INBOX_BYTES))} AS BLOB)) AS inbox_bytes`;

export function projectedSql(value: string, as: string, bound: string): string {
  return `CASE WHEN typeof(${value}) = 'text' AND length(CAST(${value} AS BLOB)) <= ${bound} THEN ${value} END AS ${as},
		CASE WHEN typeof(${value}) = 'text' THEN length(CAST(${value} AS BLOB)) END AS ${as}_bytes`;
}

function stagedAccountSql(kind: OutboundKind, signer: string, bound: string): string {
  return `CASE WHEN a.domain IS NOT NULL AND NOT ${leavesOutSql(kind, "addressed", signer, "a.id")} THEN a.id END AS id,
		${projectedSql("a.uri", "uri", bound)}, ${projectedSql("NULLIF(a.inbox_url, '')", "inbox_url", bound)},
		${projectedSql(REACH_INBOX, "reach", bound)}`;
}

const INTENT_BODY = "(SELECT o.body FROM main.outbound_activities o WHERE o.id = CAST(?1 AS INTEGER))";

function signerParams(kind: OutboundKind, signerId: string): SqlStorageValue[] {
  return kind === "content" ? [signerId] : [];
}

// 18 ASCII digits by their bytes (length() would stop at a NUL): no other element can equal a key.
export function stagedList(
  db: Db,
  intentId: string,
  path: "$.audience.accounts" | "$.audience.shares" | "$.audience.receiptShares",
  offset: number,
  limit: number,
): Generator<{ id: string | null }> {
  return db.iterate<{ id: string | null }>(
    `SELECT CASE WHEN j.type IN ('text', 'integer') AND length(CAST(CAST(j.value AS TEXT) AS BLOB)) = 18
				AND instr(CAST(CAST(j.value AS TEXT) AS BLOB), X'00') = 0 AND CAST(j.value AS TEXT) NOT GLOB '*[^0-9]*'
			THEN CAST(j.value AS TEXT) END AS id
		FROM json_each(${INTENT_BODY}, ?2) j LIMIT ?4 OFFSET ?3`,
    intentId,
    path,
    offset,
    limit,
  );
}

export function stagedAccount(
  db: Db,
  kind: OutboundKind,
  signerId: string,
  id: string,
  bound: number,
): StagedAccount | undefined {
  return db.first<StagedAccount>(
    `SELECT a.id AS key, ${stagedAccountSql(kind, "?3", "?2")}
		FROM main.accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} WHERE a.id = ?1`,
    id,
    bound,
    ...signerParams(kind, signerId),
  );
}

export function stagedMentions(
  db: Db,
  kind: OutboundKind,
  signerId: string,
  statusId: SqlStorageValue,
  after: string,
  limit: number,
  bound: number,
): Generator<StagedAccount> {
  return db.iterate<StagedAccount>(
    `SELECT w.account_id AS key, ${stagedAccountSql(kind, "?5", "?4")}
		FROM (SELECT m.account_id FROM main.status_mentions m INDEXED BY sqlite_autoindex_status_mentions_1
			WHERE m.status_id = ?1 AND m.account_id > ?2 ORDER BY m.account_id LIMIT ?3) w
		LEFT JOIN main.accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = w.account_id ORDER BY w.account_id`,
    statusId,
    after,
    limit,
    bound,
    ...signerParams(kind, signerId),
  );
}

export function stagedParent(
  db: Db,
  kind: OutboundKind,
  signerId: string,
  statusId: SqlStorageValue,
  bound: number,
): Generator<StagedAccount> {
  return db.iterate<StagedAccount>(
    `SELECT p.account_id AS key, ${stagedAccountSql(kind, "?3", "?2")}
		FROM main.statuses s INDEXED BY ${STATUSES_ID_INDEX}
			CROSS JOIN main.statuses p INDEXED BY ${STATUSES_ID_INDEX} ON p.id = s.in_reply_to_id
			LEFT JOIN main.accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = p.account_id
		WHERE s.id = ?1`,
    statusId,
    bound,
    ...signerParams(kind, signerId),
  );
}

export function stagedBoosters(
  db: Db,
  kind: OutboundKind,
  signerId: string,
  statusId: SqlStorageValue,
  after: string,
  limit: number,
  bound: number,
): Generator<StagedAccount> {
  return db.iterate<StagedAccount>(
    `SELECT w.account_id AS key, ${stagedAccountSql(kind, "?5", "?4")}
		FROM (SELECT r.account_id FROM main.statuses r INDEXED BY statuses_reblog
			WHERE r.reblog_of_id = ?1 AND r.reblog_of_id IS NOT NULL AND r.account_id > ?2 ORDER BY r.account_id LIMIT ?3) w
		LEFT JOIN main.accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = w.account_id ORDER BY w.account_id`,
    statusId,
    after,
    limit,
    bound,
    ...signerParams(kind, signerId),
  );
}

export function stagedQuoters(
  db: Db,
  kind: OutboundKind,
  signerId: string,
  statusId: SqlStorageValue,
  after: string,
  limit: number,
  bound: number,
): Generator<StagedAccount> {
  return db.iterate<StagedAccount>(
    `SELECT w.status_id AS key, ${stagedAccountSql(kind, "?5", "?4")}
		FROM (SELECT q.status_id FROM main.quotes q INDEXED BY quotes_accepted
			WHERE q.quoted_status_id = ?1 AND q.state = 'accepted' AND q.status_id > ?2 ORDER BY q.status_id LIMIT ?3) w
		LEFT JOIN main.statuses s INDEXED BY ${STATUSES_ID_INDEX} ON s.id = w.status_id
		LEFT JOIN main.accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = s.account_id ORDER BY w.status_id`,
    statusId,
    after,
    limit,
    bound,
    ...signerParams(kind, signerId),
  );
}

export function stagedVoters(
  db: Db,
  kind: OutboundKind,
  signerId: string,
  pollId: SqlStorageValue,
  after: string,
  limit: number,
): Generator<StagedInbox> {
  return db.iterate<StagedInbox>(
    `SELECT w.account_id AS key,
			CASE WHEN a.domain IS NOT NULL AND NOT ${leavesOutSql(kind, "addressed", "?2", "a.id")} THEN a.id END AS id,
			${STAGED_REACH}
		FROM (SELECT v.account_id FROM main.statuses ps INDEXED BY ${STATUSES_ID_INDEX}
			CROSS JOIN main.polls pp INDEXED BY ${POLLS_STATUS_INDEX} ON pp.status_id = ps.id
			CROSS JOIN main.poll_votes v INDEXED BY ${POLL_VOTES_KEY_INDEX}
				ON v.poll_id = pp.status_id AND v.generation = pp.generation
			WHERE ps.id = ?1 AND ps.account_id = ?2 AND pp.removed = 0
				AND ${kind === "retraction" ? "1" : `ps.visibility IN ${DISTRIBUTABLE_SQL}`}
				AND v.account_id > ?3 ORDER BY v.account_id LIMIT ?4) w
		LEFT JOIN main.accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = w.account_id ORDER BY w.account_id`,
    pollId,
    signerId,
    after,
    limit,
  );
}

// DATA-6
export function stagedFollowers(
  db: Db,
  kind: OutboundKind,
  signerId: string,
  after: string | null,
  followBound: string,
  limit: number,
): Generator<StagedInbox> {
  return db.iterate<StagedInbox>(
    `SELECT CAST(w.id AS TEXT) AS key,
			CASE WHEN a.domain IS NOT NULL AND NOT ${leavesOutSql(kind, "follower", "?1", "a.id")} THEN a.id END AS id,
			${STAGED_REACH}
		FROM (SELECT f.id, f.account_id FROM main.follows f INDEXED BY follows_target
			WHERE f.target_account_id = ?1 AND f.state = 'accepted' AND f.id ${after === null ? ">=" : ">"} CAST(?2 AS INTEGER)
				AND f.id <= CAST(?3 AS INTEGER) ORDER BY f.id LIMIT ?4) w
		LEFT JOIN main.accounts a INDEXED BY ${ACCOUNTS_ID_INDEX} ON a.id = w.account_id ORDER BY w.id`,
    signerId,
    after ?? "-9223372036854775808",
    followBound,
    limit,
  );
}

export function stagedShare(db: Db, signerId: string, id: string): boolean {
  return (
    db.first(
      `SELECT 1 AS x FROM main.statuses s INDEXED BY ${STATUSES_ID_INDEX} WHERE s.id = ?1 AND ${SHARE_SQL}`,
      id,
      signerId,
    ) !== undefined
  );
}

export function removalBegunSql(status: string, author: string): string {
  return `(${status}.withdrawn = 1 OR ${author}.deleted_at IS NOT NULL)`;
}

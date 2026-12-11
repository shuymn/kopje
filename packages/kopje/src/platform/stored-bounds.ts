// RES-2: the stored bounds of the columns a remote server controls or a converted row may carry. Each column has a
// projection P (the SQL builders below) and a writer that every write path, the cutover's conversion and its
// verification apply. Triggers (domain/stored-triggers.ts) refuse what is not a fixed point of P, so reads take the
// columns of STORED_COLUMNS as stored. Every writer's output, as SQLite stores it, is a fixed point of P, and
// P(P(x)) = P(x). Malformed UTF-8 can pass P for an account's display name and note and a status's content, source
// text and content warning, so those are read and presented through their own bounds ("... as presented" below).
//
// Text writers apply storedText, then cut by code points, as SQLite's substr and length count them. JSON-bounded
// columns keep the writers of security/html.ts, applied to storedText's output.
//
// No relative imports: the cutover runs it from the sources on Node (cli/lib/cutover/kopje-runtime.js), so the JSON
// bounds of security/html.ts and the limits of identity-bounds.ts are repeated here (a test pins them equal).

export const DISPLAY_NAME_LIMIT = 2048;
// In UTF-8 bytes; a serialized URL is ASCII.
export const PROFILE_URL_LIMIT = 2048;
// As identity-bounds.ts STATUS_URI_LIMIT bounds the uri.
export const STATUS_URL_LIMIT = 4096;
// In UTF-8 bytes, and as a presented JSON string: an href is ASCII, and JSON escapes none of its characters to more
// than two bytes (controls, spaces and quotes are percent-encoded).
export const MEDIA_URL_LIMIT = 2048;
export const MEDIA_URL_JSON_BYTES = 2 * MEDIA_URL_LIMIT + 2;
// The stored dimensions take about 80 bytes.
export const MEDIA_META_BYTES = 1024;
// Mastodon's Status::MEDIA_ATTACHMENTS_LIMIT.
export const MAX_STATUS_MEDIA = 4;
// A version's snapshot (status_edits.media_json) past it reads as no media.
export const EDIT_MEDIA_BYTES = MAX_STATUS_MEDIA * 77 * 1024;
// RES-3: the most one version adds to GET /api/v1/statuses/:id/history as the cutover writes it, as JSON bytes, derived
// in test/status-bounds.test.ts: the version's account occurrence (presented-maxima.ts CONSERVATIVE_JSON.account), a
// snapshot entry on any presenter branch, and the version's other members with its separator. HISTORY_ANSWER_BYTES
// repeats answer-budget.ts ARRAY_ANSWER_BYTES.
export const ACCOUNT_OCCURRENCE_JSON_MAX = 150_428;
export const EDIT_ENTRY_JSON_MAX = 78_002;
export const EDIT_FRAME_JSON_MAX = 146;
export const HISTORY_ANSWER_BYTES = 8_388_607;
// Code points: Mastodon's MediaAttachment::MAX_DESCRIPTION_LENGTH (local validation) and
// MAX_DESCRIPTION_HARD_LENGTH_LIMIT (remote cut).
export const MAX_MEDIA_DESCRIPTION_LENGTH = 10_000;
// A code point takes at most four bytes, so no description storedMediaDescription writes passes it.
export const MEDIA_DESCRIPTION_BYTES = 4 * MAX_MEDIA_DESCRIPTION_LENGTH;
// Code points: Mastodon's Account::Avatar/Header::MAX_DESCRIPTION_LENGTH, applied to remote ones too
// (docs/mastodon-deviations.md). Bytes: at most four a code point.
export const PROFILE_DESCRIPTION_LIMIT = 150;
export const PROFILE_DESCRIPTION_BYTES = 4 * PROFILE_DESCRIPTION_LIMIT;
// RES-4: a poll's choices, and code points each as read.
export const MAX_REMOTE_OPTIONS = 100;
export const MAX_REMOTE_OPTION_LENGTH = 1000;
// polls.options' CHECK; an edit's poll_options past it reads as none.
export const POLL_OPTIONS_BYTES = 655_360;
// Copies of security/html.ts REMOTE_BIO_BYTES, STATUS_CONTENT_BYTES and SPOILER_BYTES: UTF-8 bytes of the escaped
// string with its quotes.
export const BIO_JSON_BYTES = 64 * 1024;
export const CONTENT_JSON_BYTES = 128 * 1024;
export const SPOILER_JSON_BYTES = 16 * 1024;

// ---- Projections (P)

// SQLite's substr and length stop at an embedded NUL, so a string is cut only when its UTF-8 bytes pass the limit
// (a code point is never longer than its bytes). A string containing a NUL is kept whole while its UTF-8 bytes fit
// the limit; otherwise it may come out shorter than a cut in code units would be, never longer.
export function cutSql(column: string, limit: number): string {
  return `CASE WHEN length(CAST(${column} AS BLOB)) <= ${limit} THEN ${column} ELSE substr(${column}, 1, ${limit}) END`;
}

// json_quote runs only below the raw bound, so its escaped copy stays far below SQLite's largest string.
export function jsonBoundSql(column: string, bytes: number, over: string): string {
  return `CASE WHEN length(CAST(${column} AS BLOB)) > ${bytes} THEN ${over}
	WHEN length(CAST(json_quote(${column}) AS BLOB)) > ${bytes} THEN ${over} ELSE ${column} END`;
}

// Cut by bytes: SQLite's length and substr count characters, skipping continuation bytes, so a malformed imported value
// would pass a character cut whole. Each byte presents as at most six JSON bytes.
export function byteCut(column: string, bytes: number): string {
  return `CAST(substr(CAST(${column} AS BLOB), 1, ${bytes}) AS TEXT)`;
}

// byteCut of a NOT NULL column: substr of an empty BLOB is NULL, read as ''.
export function textCut(column: string, bytes: number): string {
  return `coalesce(${byteCut(column, bytes)}, '')`;
}

export function byteBoundSql(column: string, bytes: number): string {
  return `CASE WHEN length(CAST(${column} AS BLOB)) <= ${bytes} THEN ${column} END`;
}

export function displayNameSql(column: string): string {
  return cutSql(column, DISPLAY_NAME_LIMIT);
}

export function noteSql(column: string): string {
  return jsonBoundSql(column, BIO_JSON_BYTES, "''");
}

export function profileUrlSql(column: string): string {
  return byteBoundSql(column, PROFILE_URL_LIMIT);
}

// The status keeps its url, which links its original.
export function contentSql(column: string): string {
  return jsonBoundSql(column, CONTENT_JSON_BYTES, "''");
}

// A local one is at most 10,000 code units, 60 KB escaped.
export function sourceTextSql(column: string): string {
  return jsonBoundSql(column, CONTENT_JSON_BYTES, "''");
}

// The code points that fit however they escape (6 bytes each at most).
export const SPOILER_CUT_LIMIT = Math.floor((SPOILER_JSON_BYTES - 2) / 6);

// Cut rather than emptied, so the warning stays.
export function spoilerSql(column: string): string {
  return jsonBoundSql(column, SPOILER_JSON_BYTES, `substr(${column}, 1, ${SPOILER_CUT_LIMIT})`);
}

// NULL, so it reads as its uri.
export function statusUrlSql(column: string): string {
  return byteBoundSql(column, STATUS_URL_LIMIT);
}

// url is NOT NULL, so its writer stores '' instead, which presentMedia shows as null.
export function mediaUrlSql(column: string): string {
  return byteBoundSql(column, MEDIA_URL_LIMIT);
}

// Cut by bytes (textCut, which also makes a BLOB text), then by SQLite's characters, so within both: SQLite counts a
// malformed run as one character, which the byte cut bounds.
export function mediaDescriptionSql(column: string): string {
  return `CASE WHEN typeof(${column}) = 'text' AND length(CAST(${column} AS BLOB)) <= ${MAX_MEDIA_DESCRIPTION_LENGTH}
	THEN ${column} ELSE substr(${textCut(column, MEDIA_DESCRIPTION_BYTES)}, 1, ${MAX_MEDIA_DESCRIPTION_LENGTH}) END`;
}

export function mediaMetaSql(column: string): string {
  return byteBoundSql(column, MEDIA_META_BYTES);
}

// Also the read projection of polls.options. A stored choice is longer only in a converted row; a vote names it as
// stored (polls.ts cut_options).
export function pollOptionsSql(column: string): string {
  return `CASE WHEN length(CAST(${column} AS BLOB)) <= ${POLL_OPTIONS_BYTES} THEN
		(SELECT json_group_array(${cutSql("value", MAX_REMOTE_OPTION_LENGTH)} ORDER BY key) FROM json_each(${column})
			WHERE key < ${MAX_REMOTE_OPTIONS}) END`;
}

// ---- Writers

const ENCODER = new TextEncoder();

// A lone surrogate counts three bytes, as U+FFFD or as workerd binds it.
function withinBytes(value: string | null, bytes: number): string | null {
  return value !== null && ENCODER.encode(value).length <= bytes ? value : null;
}

// workerd binds a lone surrogate as its three-byte surrogate encoding, which reads back as three U+FFFD; replaced
// first, it is one U+FFFD either way. Mastodon never stores U+0000 (PostgreSQL text cannot hold it); SQLite's substr
// and length stop at it.
export function storedText(text: string): string {
  const wellFormed = text.toWellFormed();
  return wellFormed.includes("\u0000") ? wellFormed.replaceAll("\u0000", "") : wellFormed;
}

// SQLite's length() stops at the first U+0000, so a CHECK on length() reads a text that starts with one as empty. A
// writer that keeps text as sent under such a CHECK refuses that text itself, before the write.
export function sqliteLength(text: string): number {
  const nul = text.indexOf("\u0000");
  return [...(nul === -1 ? text : text.slice(0, nul))].length;
}

export function cutCodePoints(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  let points = 0;
  let end = 0;
  for (const char of text) {
    if (points === limit) {
      return text.slice(0, end);
    }
    points++;
    end += char.length;
  }
  return text;
}

export function storedDisplayName(text: string): string {
  return cutCodePoints(storedText(text), DISPLAY_NAME_LIMIT);
}

export function storedMediaDescription(text: string): string {
  return cutCodePoints(storedText(text), MAX_MEDIA_DESCRIPTION_LENGTH);
}

export function storedProfileDescription(text: string): string {
  return cutCodePoints(storedText(text), PROFILE_DESCRIPTION_LIMIT);
}

export function storedProfileUrl(url: string | null): string | null {
  return withinBytes(url, PROFILE_URL_LIMIT);
}

export function storedStatusUrl(url: string | null): string | null {
  return withinBytes(url, STATUS_URL_LIMIT);
}

export function storedMediaLink(url: string | null): string | null {
  return withinBytes(url, MEDIA_URL_LIMIT);
}

// A row with a file token holds a URL mediaUrl (media-files.ts) built, always within the bound.
export function storedMediaUrl(url: string): string {
  return storedMediaLink(url) ?? "";
}

export function storedMediaMeta(meta: string | null): string | null {
  return withinBytes(meta, MEDIA_META_BYTES);
}

// ---- Account text as presented (RES-3)

// An imported display name or note may hold malformed UTF-8 that passes P and decodes past it: 0xFF and any number of
// continuation bytes is one character to SQLite, and each byte decodes to a three-byte U+FFFD. The read cuts the
// display name by its stored bytes, and the presenters bound both again after decoding.

// Four bytes a code point, so a writer's value is never cut.
export const DISPLAY_NAME_READ_BYTES = 4 * DISPLAY_NAME_LIMIT;

export function displayNameReadSql(column: string): string {
  return textCut(column, DISPLAY_NAME_READ_BYTES);
}

export function presentedDisplayName(stored: string): string {
  return cutCodePoints(stored, DISPLAY_NAME_LIMIT);
}

// noteSql's rule after decoding. For well-formed text JSON.stringify and json_quote write the same bytes, so no note a
// writer stored changes.
export function presentedNote(stored: string): string {
  return ENCODER.encode(JSON.stringify(stored)).length <= BIO_JSON_BYTES ? stored : "";
}

// 0xFF and 599 continuation bytes pass profileSettingsPastBoundSql as one character and decode to 600 U+FFFD.
export function presentedProfileDescription(stored: string): string {
  return cutCodePoints(stored, PROFILE_DESCRIPTION_LIMIT);
}

// ---- Status text as presented (RES-3)

// An imported content, source text or content warning may hold malformed UTF-8 that passes P and decodes past it:
// json_quote copies a malformed byte as one, which decodes to a three-byte U+FFFD; 0xFF and any number of continuation
// bytes is one character to spoilerSql's substr, so the warning has no stored ceiling but the Store's value limit. The
// warning is read through a byte cut, and the presenters bound all three again after decoding.

// A writer's warning is at most this, so none is cut. Content and source text need no read cut: their trigger's byte
// branch already holds a malformed value to CONTENT_JSON_BYTES - 2 bytes.
export const SPOILER_READ_BYTES = SPOILER_JSON_BYTES - 2;

// Every read into JavaScript takes this; NULL (an outer join's missing row) passes. Statements that copy, compare or
// measure the warning in SQL read the column, so a stored value is never written back cut.
export function spoilerReadSql(column: string): string {
  return `CASE WHEN length(CAST(${column} AS BLOB)) <= ${SPOILER_READ_BYTES} THEN ${column}
		ELSE ${byteCut(column, SPOILER_READ_BYTES)} END`;
}

// contentSql's rule after decoding; as presentedNote, no value a writer stored changes.
export function presentedContent(stored: string): string {
  return ENCODER.encode(JSON.stringify(stored)).length <= CONTENT_JSON_BYTES ? stored : "";
}

export function presentedSpoiler(stored: string): string {
  return ENCODER.encode(JSON.stringify(stored)).length <= SPOILER_JSON_BYTES
    ? stored
    : cutCodePoints(stored, SPOILER_CUT_LIMIT);
}

// ---- Attribution domains (local_accounts.attribution_domains)

// Account::AttributionDomains::ATTRIBUTION_DOMAINS_LIMIT.
export const MAX_ATTRIBUTION_DOMAINS = 100;
// One domain as written, in UTF-8 bytes: a compliant host is shorter than 256 ASCII characters
// (DomainValidator::MAX_DOMAIN_LENGTH), and each code point IDNA keeps takes at least one of them, so only a host
// padded with characters IDNA ignores (U+00AD) is longer (docs/mastodon-deviations.md).
export const ATTRIBUTION_DOMAIN_BYTES = 4 * 255;
// No character a compliant domain holds is escaped.
export const ATTRIBUTION_DOMAINS_BYTES = MAX_ATTRIBUTION_DOMAINS * (ATTRIBUTION_DOMAIN_BYTES + 3) + 2;
// One comma fewer than ATTRIBUTION_DOMAINS_BYTES counts.
export const ATTRIBUTION_DOMAINS_JSON_MAX = ATTRIBUTION_DOMAINS_BYTES - 1;

// Its CHECK holds only its shape, so an imported value may be of any size.
export function attributionDomainsSql(column: string): string {
  return `CASE WHEN length(CAST(${column} AS BLOB)) <= ${ATTRIBUTION_DOMAINS_BYTES} THEN ${column} ELSE '[]' END`;
}

// The one rule a domain is written and presented by; for a decoded import it also bounds what escaping and U+FFFD add.
export function withinAttributionDomainBound(value: string): boolean {
  return ENCODER.encode(JSON.stringify(value)).length <= ATTRIBUTION_DOMAIN_BYTES + 2;
}

// Never throws.
export function presentedAttributionDomains(stored: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed
    .slice(0, MAX_ATTRIBUTION_DOMAINS)
    .filter((domain): domain is string => typeof domain === "string" && withinAttributionDomainBound(domain));
}

// ---- Migration 0048_stored_bounds and its triggers

// `stored`: what is stored where P's value cannot be (a NOT NULL column).
type StoredColumn = {
  column: string;
  projection: (column: string) => string;
  // A JSON-bounded column's bound: a value of at most a sixth of it (less the quotes) in UTF-8 bytes cannot escape past
  // it, so the test skips P (and json_quote) for it.
  jsonBytes?: number;
  stored?: (column: string) => string;
};

// accounts.uri and username, statuses.uri, status_tags.name, polls.options and status_edits.media_json keep read-time
// projections instead; media_attachments.blurhash has triggers of its own.
export const STORED_COLUMNS: Readonly<Record<string, readonly StoredColumn[]>> = {
  statuses: [
    { column: "content", projection: contentSql, jsonBytes: CONTENT_JSON_BYTES },
    { column: "spoiler_text", projection: spoilerSql, jsonBytes: SPOILER_JSON_BYTES },
    { column: "source_text", projection: sourceTextSql, jsonBytes: CONTENT_JSON_BYTES },
    { column: "url", projection: statusUrlSql },
  ],
  accounts: [
    { column: "display_name", projection: displayNameSql },
    { column: "note", projection: noteSql, jsonBytes: BIO_JSON_BYTES },
    { column: "url", projection: profileUrlSql },
    { column: "avatar_url", projection: profileUrlSql },
    { column: "header_url", projection: profileUrlSql },
  ],
  media_attachments: [
    {
      column: "url",
      projection: mediaUrlSql,
      stored: (column) => `coalesce(${mediaUrlSql(column)}, '')`,
    },
    { column: "preview_url", projection: mediaUrlSql },
    { column: "description", projection: mediaDescriptionSql },
    { column: "meta", projection: mediaMetaSql },
  ],
  status_edits: [
    { column: "content", projection: contentSql, jsonBytes: CONTENT_JSON_BYTES },
    { column: "spoiler_text", projection: spoilerSql, jsonBytes: SPOILER_JSON_BYTES },
    { column: "poll_options", projection: pollOptionsSql },
  ],
};

// Migration 0105_media_description_bytes before its triggers (stored-triggers.ts emits those).
export function mediaDescriptionBytesMigrationSql(): string {
  const p = mediaDescriptionSql("description");
  return `DROP TRIGGER media_attachments_bounds_insert;

DROP TRIGGER media_attachments_bounds_update;

UPDATE media_attachments SET description = ${p}
WHERE (${p}) IS NOT description;
`;
}

// ---- Instance settings: migration 0049_instance_bounds and its triggers

// The instance's public settings (data, unlike access-settings.ts CONFIG_KEYS). Each name has a projection P (NULL: no
// row) and a writer, its JS twin over storedText's output. The admin write refuses what its writer would change or
// drop; the cutover stores the writer's output. Reads take these rows as stored.

// Code points, cut past it; Mastodon sets no limit.
export const INSTANCE_TITLE_LIMIT = 1024;
// Code points: Mastodon's DESCRIPTION_LIMIT (app/models/form/admin_settings.rb:86,107), cut past it.
export const INSTANCE_DESCRIPTION_LIMIT = 200;
// RFC 5321's path limit; no row past it.
export const CONTACT_EMAIL_BYTES = 254;
// No row past it (a cut array is not JSON).
export const INSTANCE_RULES_BYTES = 65_536;
// No row past it (a cut document loses its end). Also at most 50,000 UTF-16 code units, so security/html.ts
// REMOTE_HTML_RAW_LIMIT never cuts one.
export const INSTANCE_DOCUMENT_BYTES = 50_000;

export const INSTANCE_DOCUMENTS = ["extended_description", "privacy_policy", "terms_of_service"] as const;
export type InstanceDocument = (typeof INSTANCE_DOCUMENTS)[number];

// Mastodon's config/settings.yml:29-30.
export const DOMAIN_BLOCKS_SHOWN = ["disabled", "users", "all"] as const;
export type DomainBlocksShown = (typeof DOMAIN_BLOCKS_SHOWN)[number];

// Shared by SQL and JS. Not String#trim's set, which SQLite's trim cannot list (it includes the Unicode spaces).
const BLANK_CODES = [32, 9, 10, 11, 12, 13];
const BLANK = new Set(BLANK_CODES.map((code) => String.fromCharCode(code)));

export function isBlank(text: string): boolean {
  for (const char of text) {
    if (!BLANK.has(char)) {
      return false;
    }
  }
  return true;
}

export function trimBlank(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && BLANK.has(text[start] ?? "")) {
    start++;
  }
  while (end > start && BLANK.has(text[end - 1] ?? "")) {
    end--;
  }
  return text.slice(start, end);
}

function blankSql(column: string): string {
  return `trim(${column}, char(${BLANK_CODES.join(", ")})) = ''`;
}

// As SQLite's date() writes it.
function isCalendarDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return false;
  }
  const parsed = new Date(`${text}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text;
}

// Date#toISOString for years 0 to 9999 (24 bytes), as SQLite's strftime('%Y-%m-%dT%H:%M:%fZ') writes it.
export function isIsoTime(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(text)) {
    return false;
  }
  const parsed = new Date(text);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === text;
}

function isJsonArray(text: string): boolean {
  try {
    return Array.isArray(JSON.parse(text));
  } catch {
    return false;
  }
}

const ISO_TIME_FORMAT = "%Y-%m-%dT%H:%M:%fZ";

// `cut`, for a name cut past its bound: the value 0049 rewrites it to before it deletes the rows whose P is NULL.
type InstanceSettingBound = {
  projection: (column: string) => string;
  writer: (value: string) => string | null;
  cut?: (column: string) => string;
};

function cutText(points: number): InstanceSettingBound {
  return {
    projection: (column) =>
      `CASE WHEN ${blankSql(cutSql(column, points))} THEN NULL ELSE ${cutSql(column, points)} END`,
    writer: (value) => {
      const cut = cutCodePoints(storedText(value), points);
      return isBlank(cut) ? null : cut;
    },
    cut: (column) => cutSql(column, points),
  };
}

function boundedText(bytes: number): InstanceSettingBound {
  return {
    projection: (column) =>
      `CASE WHEN length(CAST(${column} AS BLOB)) > ${bytes} THEN NULL WHEN ${blankSql(column)} THEN NULL ELSE ${column} END`,
    writer: (value) => {
      const text = withinBytes(storedText(value), bytes);
      return text === null || isBlank(text) ? null : text;
    },
  };
}

function oneOf(values: readonly string[]): InstanceSettingBound {
  return {
    projection: (column) => `CASE WHEN ${column} IN (${values.map((v) => `'${v}'`).join(", ")}) THEN ${column} END`,
    writer: (value) => (values.includes(value) ? value : null),
  };
}

const DOCUMENT = boundedText(INSTANCE_DOCUMENT_BYTES);
const SHOWN = oneOf(DOMAIN_BLOCKS_SHOWN);
// SQLite's strftime writes an hour of 24 back as given, which Date#toISOString never writes.
function isoTimeAcceptedSql(column: string): string {
  return `length(CAST(${column} AS BLOB)) = 24 AND substr(${column}, 12, 2) < '24'
	AND strftime('${ISO_TIME_FORMAT}', ${column}) = ${column}`;
}

const STAMP: InstanceSettingBound = {
  projection: (column) => `CASE WHEN ${isoTimeAcceptedSql(column)} THEN ${column} END`,
  writer: (value) => (isIsoTime(value) ? value : null),
};

// Other names (CONFIG_KEYS, the instance actor's key, the web client) are not covered.
export const INSTANCE_SETTING_BOUNDS = {
  title: cutText(INSTANCE_TITLE_LIMIT),
  description: cutText(INSTANCE_DESCRIPTION_LIMIT),
  contact_email: boundedText(CONTACT_EMAIL_BYTES),
  rules: {
    projection: (column) =>
      `CASE WHEN length(CAST(${column} AS BLOB)) > ${INSTANCE_RULES_BYTES} THEN NULL
	WHEN json_valid(${column}) THEN CASE WHEN json_type(${column}) = 'array' THEN ${column} END END`,
    writer: (value) => {
      const text = withinBytes(storedText(value), INSTANCE_RULES_BYTES);
      return text !== null && isJsonArray(text) ? text : null;
    },
  },
  extended_description: DOCUMENT,
  privacy_policy: DOCUMENT,
  terms_of_service: DOCUMENT,
  terms_of_service_effective_date: {
    projection: (column) =>
      `CASE WHEN length(CAST(${column} AS BLOB)) = 10 AND ${column} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
	AND date(${column}) = ${column} THEN ${column} END`,
    writer: (value) => (isCalendarDate(value) ? value : null),
  },
  show_domain_blocks: SHOWN,
  show_domain_blocks_rationale: SHOWN,
  extended_description_updated_at: STAMP,
  privacy_policy_updated_at: STAMP,
} as const satisfies Record<string, InstanceSettingBound>;

export type InstanceSettingName = keyof typeof INSTANCE_SETTING_BOUNDS;

export const INSTANCE_SETTING_NAMES = Object.keys(INSTANCE_SETTING_BOUNDS) as InstanceSettingName[];

// null: no row.
export function storedInstanceSetting(name: InstanceSettingName, value: string): string | null {
  return INSTANCE_SETTING_BOUNDS[name].writer(value);
}

// ---- Custom emoji snapshots: migration 0053_custom_emoji_snapshots and its triggers

// RES-2: NULL, or a JSON array of [shortcode, url] pairs in tag order. EMOJI_SHORTCODE follows Mastodon's
// MAX_SHORTCODE_SIZE (app/models/custom_emoji.rb:29) and Misskey's name column (models/Emoji.ts); isEmojiUrl's
// alphabet means a presented entry needs no JSON escape. A boost row's value is never read.
export const EMOJI_SHORTCODE = /^[A-Za-z0-9_+-]{1,128}$/;
export const EMOJI_SHORTCODE_LIMIT = 128;
// Misskey's url columns hold 512 characters (models/Emoji.ts).
export const EMOJI_URL_LIMIT = 512;
// '!' to '~' but '"' and '\': a literal '\' can survive WHATWG normalization in a query or fragment.
export const EMOJI_URL_ALPHABET = /^[!#-[\]-~]+$/;
// Emoji tags examined per object (RES-1), and entries per snapshot.
export const MAX_EMOJI_TAGS = 64;
export const MAX_EMOJIS = 64;
// The presented JSON bytes of Status.emojis (StatusEdit's and a Poll's are subsets) and Account.emojis, and the stored
// bytes of the columns. A nonempty presented array of entries {"shortcode":n,"url":u,"static_url":u,
// "visible_in_picker":true} takes 1 + Σ(EMOJI_ENTRY_BYTES + n + 2u) bytes with separators (presentedEmojiBytes).
export const STATUS_EMOJIS_BYTES = 12_288;
export const ACCOUNT_EMOJIS_BYTES = 6_144;
export const EMOJI_ENTRY_BYTES = 67;

// MEDIA-7: the cached copies of a remote snapshot's emoji, read with its row: of its first EMOJI_CACHE_LIMIT entries,
// those whose (domain, url) slot holds a stored file, as [entry index, "token:ext:still_ext" (at most 74 bytes)]. The
// limit is the Store's memory bound (RES-3); an entry past it, or one not cached, keeps its remote URL.
export const EMOJI_CACHE_LIMIT = 16;
// At most `[15,"<74>"]` and its separator an entry, and the brackets.
export const EMOJI_CACHE_BYTES = 2 + EMOJI_CACHE_LIMIT * 82;
export function emojiCacheSql(snapshot: string, domain: string): string {
  return `CASE WHEN ${domain} IS NOT NULL AND ${snapshot} IS NOT NULL THEN (SELECT json_group_array(json_array(ee.key,
		ce.token || ':' || ce.ext || ':' || COALESCE(ce.still_ext, ''))) FROM json_each(${snapshot}) ee
		CROSS JOIN remote_media ce INDEXED BY ${REMOTE_MEDIA_EMOJI_INDEX} ON ce.kind = 'emoji' AND ce.domain = ${domain}
			AND ce.url = json_extract(ee.value, '$[1]')
		WHERE ee.key < ${EMOJI_CACHE_LIMIT} AND ce.token IS NOT NULL) END`;
}

// A slot's `category`; NULL (unknown) is never cached. remoteMediaCategory is the same rule in code.
export function mediaCategorySql(type: string): string {
  return `CASE ${type} WHEN 'image' THEN 'image' WHEN 'gifv' THEN 'video' WHEN 'video' THEN 'video' WHEN 'audio' THEN 'audio' END`;
}

export function remoteMediaCategory(type: string): "image" | "video" | "audio" | null {
  return type === "image" ? "image" : type === "gifv" || type === "video" ? "video" : type === "audio" ? "audio" : null;
}

// The attachment rows a status's removal reads for cache slots at a time, local uploads included, so what is read stays
// bounded however many rows of either kind the status has; the conditions are judged inside it. The removal's media
// steps take rows from the same front (inbox.ts STATUS_CHILDREN), so the window moves as they go.
export const MEDIA_SLOT_WINDOW = 64;
export function statusMediaWindowSql(status: string): string {
  return `SELECT id, file_token FROM media_attachments INDEXED BY media_attachments_status WHERE status_id = ${status}
		LIMIT ${MEDIA_SLOT_WINDOW}`;
}

// Whether slot `r` is the current one of the remote attachment row `m`, byte for byte. The one rule the cache's
// eligibility (domain/remote-media.ts slotOwnsSql) and the presenter (mediaCacheSql) share.
export function mediaSlotOwnsSql(r: string, m: string): string {
  return `(${m}.file_token IS NULL AND ${m}.account_id = ${r}.account_id
		AND CASE ${r}.kind
			WHEN 'attachment' THEN CAST(${m}.url AS BLOB) = CAST(${r}.url AS BLOB) AND ${mediaCategorySql(`${m}.type`)} = ${r}.category
			WHEN 'thumbnail' THEN CAST(${m}.preview_url AS BLOB) = CAST(${r}.url AS BLOB)
			ELSE 0 END)`;
}

// The packed form is remote-media.ts cachedImageUrls' and cachedMediaUrls' (CACHED_MEDIA_BYTES).
export function mediaCacheSql(m: string, kind: "attachment" | "thumbnail"): string {
  const still =
    kind === "attachment" ? ` || COALESCE(':' || rc.still_key || ' ' || COALESCE(rc.still_blurhash, ''), '')` : "";
  return `(SELECT rc.token || ':' || rc.ext || ':' || COALESCE(rc.still_ext, '')${still} FROM remote_media rc
		INDEXED BY ${REMOTE_MEDIA_OWNER_INDEX} WHERE rc.owner_id = ${m}.id AND rc.kind = '${kind}' AND rc.token IS NOT NULL
			AND ${mediaSlotOwnsSql("rc", m)})`;
}

// No entry needs an escape (EMOJI_SHORTCODE, EMOJI_URL_ALPHABET).
export function presentedEmojiBytes(pairs: readonly (readonly [string, string])[]): number {
  return pairs.length === 0
    ? 2
    : 1 + pairs.reduce((sum, [n, u]) => sum + EMOJI_ENTRY_BYTES + n.length + 2 * u.length, 0);
}

export function isEmojiUrl(url: string): boolean {
  return url.length <= EMOJI_URL_LIMIT && EMOJI_URL_ALPHABET.test(url) && /^https?:\/\/./.test(url);
}

// The JS twin of emojisPastBoundSql.
export function emojisValid(text: string | null, bytes: number): boolean {
  if (text === null) {
    return true;
  }
  if (text.includes("\u0000") || new TextEncoder().encode(text).length > bytes) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > MAX_EMOJIS) {
    return false;
  }
  const names = new Set<string>();
  const pairs: [string, string][] = [];
  for (const entry of parsed as unknown[]) {
    if (!Array.isArray(entry) || entry.length !== 2) {
      return false;
    }
    const [name, url] = entry as unknown[];
    if (typeof name !== "string" || typeof url !== "string" || !EMOJI_SHORTCODE.test(name) || !isEmojiUrl(url)) {
      return false;
    }
    if (names.has(name)) {
      return false;
    }
    names.add(name);
    pairs.push([name, url]);
  }
  return presentedEmojiBytes(pairs) <= bytes;
}

// The byte bound comes first, so nothing else scans a value past it; then a raw NUL anywhere (SQLite's JSON functions
// stop at one, so a complete value followed by NUL and anything would pass them). `->>` decodes escapes, so a decoded
// name or url whose bytes and characters differ holds a NUL or a non-ASCII character.
export function emojisPastBoundSql(column: string, bytes: number): string {
  const name = "e.value ->> '$[0]'";
  const url = "e.value ->> '$[1]'";
  const element = `CASE WHEN e.type <> 'array' THEN 1
		WHEN json_array_length(e.value) <> 2 THEN 1
		WHEN json_type(e.value, '$[0]') <> 'text' OR json_type(e.value, '$[1]') <> 'text' THEN 1
		WHEN length(CAST(${name} AS BLOB)) NOT BETWEEN 1 AND ${EMOJI_SHORTCODE_LIMIT} THEN 1
		WHEN length(CAST(${name} AS BLOB)) <> length(${name}) THEN 1
		WHEN ${name} GLOB '*[^A-Za-z0-9_+-]*' THEN 1
		WHEN length(CAST(${url} AS BLOB)) > ${EMOJI_URL_LIMIT} THEN 1
		WHEN length(CAST(${url} AS BLOB)) <> length(${url}) THEN 1
		WHEN NOT (${url} GLOB 'https://?*' OR ${url} GLOB 'http://?*') THEN 1
		WHEN ${url} GLOB '*[^!-~]*' OR ${url} GLOB '*["\\]*' THEN 1
		ELSE 0 END`;
  return `CASE WHEN ${column} IS NULL THEN 0
	WHEN typeof(${column}) <> 'text' THEN 1
	WHEN length(CAST(${column} AS BLOB)) > ${bytes} THEN 1
	WHEN instr(CAST(${column} AS BLOB), X'00') > 0 THEN 1
	WHEN NOT json_valid(${column}) THEN 1
	WHEN json_type(${column}) <> 'array' THEN 1
	WHEN json_array_length(${column}) NOT BETWEEN 1 AND ${MAX_EMOJIS} THEN 1
	WHEN EXISTS (SELECT 1 FROM json_each(${column}) e WHERE ${element}) THEN 1
	WHEN (SELECT count(DISTINCT ${name}) FROM json_each(${column}) e) <> json_array_length(${column}) THEN 1
	WHEN 1 + (SELECT sum(${EMOJI_ENTRY_BYTES} + length(${name}) + 2 * length(${url})) FROM json_each(${column}) e)
		> ${bytes} THEN 1
	ELSE 0 END`;
}

export const EMOJI_COLUMNS: Readonly<Record<"statuses" | "status_edits" | "accounts", number>> = {
  statuses: STATUS_EMOJIS_BYTES,
  status_edits: STATUS_EMOJIS_BYTES,
  accounts: ACCOUNT_EMOJIS_BYTES,
};

// ---- Local custom emoji: migration 0055_local_custom_emojis

// RES-2: Mastodon's SHORTCODE_ONLY_RE, MINIMUM_SHORTCODE_SIZE and MAX_SHORTCODE_SIZE (app/models/custom_emoji.rb:28-38,
// 50-51). A subset of EMOJI_SHORTCODE, so a local snapshot passes the snapshot triggers.
export const LOCAL_EMOJI_SHORTCODE = /^[A-Za-z0-9_]{2,128}$/;
// The CHECK bounds the stored bytes only: SQLite cannot judge UTF-8 well-formedness, so presentedCategory judges the
// decoded value again.
export const EMOJI_CATEGORY_LENGTH = 64;
export const EMOJI_CATEGORY_BYTES = 256;
// Enabled local emoji at most (RES-3: the whole list is one answer); disabled ones are not counted.
export const MAX_ENABLED_EMOJIS = 1000;

// oxlint-disable-next-line no-control-regex
const CATEGORY_CONTROL = /[\u0000-\u001f\u007f]/;

// Reads no further than the one past `max`.
export function yieldsMoreThan(items: Iterable<unknown>, max: number): boolean {
  const iterator = items[Symbol.iterator]();
  for (let count = 0; !iterator.next().done;) {
    if (++count > max) {
      return true;
    }
  }
  return false;
}

export function isEmojiCategory(text: string): boolean {
  if (text === "" || text.length > EMOJI_CATEGORY_BYTES || !text.isWellFormed() || CATEGORY_CONTROL.test(text)) {
    return false;
  }
  if (yieldsMoreThan(text, EMOJI_CATEGORY_LENGTH)) {
    return false;
  }
  return ENCODER.encode(text).length <= EMOJI_CATEGORY_BYTES;
}

// Made well-formed first: workerd stores a bound lone surrogate as its three-byte encoding, which no check of the
// stored bytes would see. null: no category; undefined: refused.
export function storedEmojiCategory(raw: string): string | null | undefined {
  const text = raw.toWellFormed().trim();
  if (text === "") {
    return null;
  }
  return isEmojiCategory(text) ? text : undefined;
}

// An imported value of malformed UTF-8 can pass the CHECK and decode to more, or to replacement characters.
export function presentedCategory(stored: string | null): string | null {
  return stored !== null && isEmojiCategory(stored) ? stored : null;
}

// ---- Announcements: migration 0056_announcements

// RES-1, RES-2: a text within the bytes decodes to at most as many UTF-16 code units, so it never passes status-text.ts
// MAX_RAW_LENGTH when presented.
export const ANNOUNCEMENT_TEXT_BYTES = 10_000;
// RES-3, RES-4: live (published or scheduled) ones are bounded because the list holds every published one.
export const MAX_ANNOUNCEMENTS = 1000;
export const MAX_LIVE_ANNOUNCEMENTS = 16;
// RES-2: a name's bytes, judged before the emoji pattern runs; names per announcement (Mastodon's
// ReactionValidator::LIMIT).
export const REACTION_NAME_BYTES = 128;
export const MAX_REACTION_NAMES = 8;

// null: refused. Made well-formed first (a bound lone surrogate would be stored as its three-byte encoding).
function adminPlainText(raw: string, bytes: number): string | null {
  const text = raw.toWellFormed();
  if (text.includes("\u0000") || text.length > bytes) {
    return null;
  }
  return ENCODER.encode(text).length <= bytes ? text : null;
}

// JavaScript's trim removes every character the CHECK's ASCII trim does, and Unicode spaces.
export function storedAnnouncementText(raw: string): string | null {
  const text = adminPlainText(raw, ANNOUNCEMENT_TEXT_BYTES);
  return text === null || text.trim() === "" ? null : text;
}

// ---- Trends: migration 0057_trends

// RES-4: rows the round keeps allowed, and awaiting review or rejected; MAX_TREND_REVIEWS per review table.
export const TREND_ALLOWED_ROWS = 200;
export const TREND_REVIEW_POOL = 50;
export const MAX_TREND_TAGS = TREND_ALLOWED_ROWS + TREND_REVIEW_POOL;
export const MAX_TREND_STATUSES = TREND_ALLOWED_ROWS + TREND_REVIEW_POOL;
export const TREND_STATUSES_PER_AUTHOR = 3;
export const MAX_TREND_REVIEWS = 10_000;
// RES-2: the round clamps what it scores.
export const TREND_SCORE_MAX = 1e15;
// RES-2: no ASCII but what a normalized hashtag holds (tag-name.ts normalizeTag). The GLOB pattern is 14 bytes
// (workerd refuses one over 50).
export const TREND_TAG_NAME_BYTES = 1024;
export const TREND_TAG_NAME_LENGTH = 256;

// Shared by the CHECKs and the round's hashtag filter.
export function trendTagNameCheckSql(column: string): string {
  return `typeof(${column}) = 'text' AND length(CAST(${column} AS BLOB)) BETWEEN 1 AND ${TREND_TAG_NAME_BYTES}
    AND instr(CAST(${column} AS BLOB), x'00') = 0 AND length(${column}) <= ${TREND_TAG_NAME_LENGTH}
    AND ${column} NOT GLOB ('*[' || char(1) || '-/:-^\`{-' || char(127) || ']*')`;
}

// Mastodon's config/settings.yml; bound by the trends triggers, not the instance settings ones.
export const TREND_SETTING_BOUNDS = {
  trends: oneOf(["true", "false"]),
  trendable_by_default: oneOf(["true", "false"]),
} as const satisfies Record<string, InstanceSettingBound>;

export type TrendSettingName = keyof typeof TREND_SETTING_BOUNDS;

// ---- The contact account and activity: migration 0059_contact_and_activity

// Mastodon's site_contact_username: `username` or `username@domain`. CONTACT_USERNAME_LIMIT is identity-bounds.ts
// REMOTE_USERNAME_LIMIT, and a domain name takes at most 253 bytes. Each GLOB pattern is at most 19 bytes (workerd
// refuses one over 50).
export const CONTACT_USERNAME_LIMIT = 255;
export const CONTACT_USERNAME_BYTES = CONTACT_USERNAME_LIMIT + 1 + 253;

const CONTACT_ALPHABET = /^[-.0-9@A-Z_a-z]+$/;

// CASE-free, for the migration's DELETE.
function contactStructurePastSql(column: string): string {
  return `${column} = '' OR ${column} GLOB '*[^-.0-9@A-Z_a-z]*' OR ${column} GLOB '@*' OR ${column} GLOB '*@'
	OR ${column} GLOB '*@*@*'
	OR (instr(${column}, '@') = 0 AND length(${column}) > ${CONTACT_USERNAME_LIMIT})
	OR instr(${column}, '@') - 1 > ${CONTACT_USERNAME_LIMIT}`;
}

function contactUsernameSql(column: string): string {
  return `CASE WHEN typeof(${column}) <> 'text' THEN NULL
	WHEN length(CAST(${column} AS BLOB)) > ${CONTACT_USERNAME_BYTES} THEN NULL
	WHEN instr(CAST(${column} AS BLOB), x'00') > 0 THEN NULL
	WHEN ${contactStructurePastSql(column)} THEN NULL
	ELSE ${column} END`;
}

// P(x) IS NOT x, without CASE so a migration's DELETE may use it (test/migration-lint.test.ts).
export function contactUsernamePastBoundSql(column: string): string {
  return `${column} IS NOT NULL AND (typeof(${column}) <> 'text'
	OR length(CAST(${column} AS BLOB)) > ${CONTACT_USERNAME_BYTES}
	OR instr(CAST(${column} AS BLOB), x'00') > 0
	OR ${contactStructurePastSql(column)})`;
}

export function storedContactUsername(value: string): string | null {
  if (ENCODER.encode(value).length > CONTACT_USERNAME_BYTES || !CONTACT_ALPHABET.test(value)) {
    return null;
  }
  const parts = value.split("@");
  return parts.length > 2 || parts.some((part) => part === "") || parts[0]!.length > CONTACT_USERNAME_LIMIT
    ? null
    : value;
}

export const CONTACT_SETTING_BOUNDS = {
  contact_username: { projection: contactUsernameSql, writer: storedContactUsername },
} as const satisfies Record<string, InstanceSettingBound>;

export type ContactSettingName = keyof typeof CONTACT_SETTING_BOUNDS;

// Mastodon's config/settings.yml; no row reads as 'true', Mastodon's default.
export const ACTIVITY_SETTING_BOUNDS = {
  activity_api_enabled: oneOf(["true", "false"]),
} as const satisfies Record<string, InstanceSettingBound>;

type ActivitySettingName = keyof typeof ACTIVITY_SETTING_BOUNDS;

// Mastodon's config/settings.yml; no row reads as 'true', Mastodon's default.
export const WRAPSTODON_SETTING_BOUNDS = {
  wrapstodon: oneOf(["true", "false"]),
} as const satisfies Record<string, InstanceSettingBound>;

type WrapstodonSettingName = keyof typeof WRAPSTODON_SETTING_BOUNDS;

export type StoredSettingName =
  | InstanceSettingName
  | TrendSettingName
  | ContactSettingName
  | ActivitySettingName
  | WrapstodonSettingName;

function settingBound(name: StoredSettingName): InstanceSettingBound {
  if (name in TREND_SETTING_BOUNDS) {
    return TREND_SETTING_BOUNDS[name as TrendSettingName];
  }
  if (name in ACTIVITY_SETTING_BOUNDS) {
    return ACTIVITY_SETTING_BOUNDS[name as ActivitySettingName];
  }
  if (name in WRAPSTODON_SETTING_BOUNDS) {
    return WRAPSTODON_SETTING_BOUNDS[name as WrapstodonSettingName];
  }
  return name in CONTACT_SETTING_BOUNDS
    ? CONTACT_SETTING_BOUNDS[name as ContactSettingName]
    : INSTANCE_SETTING_BOUNDS[name as InstanceSettingName];
}

// null: no row.
export function storedSetting(name: StoredSettingName, value: string): string | null {
  return settingBound(name).writer(value);
}

export function settingProjectionSql(name: StoredSettingName, column: string): string {
  return settingBound(name).projection(column);
}

// As the active_on and activity CHECKs accept it; null outside the years 0 to 9999.
export function utcDay(now: number): string | null {
  const date = new Date(now);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const day = date.toISOString().slice(0, 10);
  return isCalendarDate(day) ? day : null;
}

// NULL unless the 24-byte form Kopje writes; the bytes are judged before strftime reads the value, so a long imported
// value costs one length.
export function isoTimeSql(column: string): string {
  return `(${STAMP.projection(column)})`;
}

// The CHECK form of isoTimeSql's rule, inside a CASE ending ELSE 0, so never NULL: SQLite accepts a CHECK that is NULL,
// and strftime answers NULL for text it cannot read.
function isoTimeWhen(column: string): string[] {
  return [
    `WHEN typeof(${column}) <> 'text' THEN 0`,
    `WHEN length(CAST(${column} AS BLOB)) <> 24 THEN 0`,
    `WHEN instr(CAST(${column} AS BLOB), x'00') > 0 THEN 0`,
    `WHEN ${isoTimeAcceptedSql(column).replace(/\s*\n\s*/g, "\n        ")} THEN 1`,
  ];
}

// ---- Profile credentials: migration 0058_profile_credentials

// NULL: a remote account not stored again since the column was added.
export function indexablePastBoundSql(column: string): string {
  return `CASE WHEN ${column} IS NULL THEN 0
	WHEN typeof(${column}) <> 'integer' THEN 1
	WHEN ${column} NOT IN (0, 1) THEN 1
	ELSE 0 END`;
}

// ---- Profile descriptions and display settings: migration 0097_profile_descriptions

// Column affinity has already stored numeric text as an integer in a setting, and a number as its text in a
// description; NULL reaches a BEFORE trigger before NOT NULL.
export const PROFILE_DESCRIPTION_COLUMNS = ["avatar_description", "header_description"] as const;
export const PROFILE_SETTING_COLUMNS = ["show_featured", "show_media", "show_media_replies"] as const;

export function profileSettingsPastBoundSql(row: string): string {
  const descriptions = PROFILE_DESCRIPTION_COLUMNS.map((name) => {
    const column = `${row}.${name}`;
    return `WHEN typeof(${column}) <> 'text' THEN 1
	WHEN length(CAST(${column} AS BLOB)) > ${PROFILE_DESCRIPTION_BYTES} THEN 1
	WHEN instr(CAST(${column} AS BLOB), x'00') > 0 THEN 1
	WHEN length(${column}) > ${PROFILE_DESCRIPTION_LIMIT} THEN 1`;
  });
  const settings = PROFILE_SETTING_COLUMNS.map((name) => {
    const column = `${row}.${name}`;
    return `WHEN typeof(${column}) <> 'integer' THEN 1
	WHEN ${column} NOT IN (0, 1) THEN 1`;
  });
  return `CASE ${[...descriptions, ...settings].join("\n\t")}
	ELSE 0 END`;
}

// ---- Account moves: migration 0060_account_moves

// Another account's id, on a remote row only. No foreign key holds it: the purge of a remote account clears the
// references to it first (PURGED_ACCOUNT_REFERENCES in domain/inbox.ts).
export const MOVED_TO_ID_BYTES = 18;

export function movedToPastBoundSql(row: string): string {
  const column = `${row}.moved_to_account_id`;
  return `CASE WHEN ${column} IS NULL THEN 0
	WHEN typeof(${column}) <> 'text' THEN 1
	WHEN length(CAST(${column} AS BLOB)) <> ${MOVED_TO_ID_BYTES} THEN 1
	WHEN instr(CAST(${column} AS BLOB), x'00') > 0 THEN 1
	WHEN ${column} GLOB '*[^0-9]*' THEN 1
	WHEN ${column} = ${row}.id THEN 1
	WHEN ${row}.domain IS NULL THEN 1
	ELSE 0 END`;
}

export const MOVED_TO_INDEX = "accounts_moved_to";

// ---- Pending moves: migration 0125_account_move_pending

// 1 while a remote account's movedTo names a destination not yet held, work left to its collection sync
// (domain/remote-collections.ts): only on a remote row whose moved_to_account_id is NULL.
export function movePendingPastBoundSql(row: string): string {
  const column = `${row}.move_pending`;
  return `CASE WHEN typeof(${column}) <> 'integer' THEN 1
	WHEN ${column} NOT IN (0, 1) THEN 1
	WHEN ${column} = 1 AND ${row}.domain IS NULL THEN 1
	WHEN ${column} = 1 AND ${row}.moved_to_account_id IS NOT NULL THEN 1
	ELSE 0 END`;
}

// ---- Account static images: migration 0061_account_static_images

// NULL means "the same as the image". mediaUrl's preview URLs (media-files.ts) take at most 349 bytes, so a longer one
// is not copied and the account shows its image.
export const STATIC_URL_LIMIT = 512;

// TEXT affinity stores a number as its text, so only a BLOB fails the storage class.
function staticValueCases(value: string): string {
  return `WHEN ${value} IS NULL THEN 0
	WHEN typeof(${value}) <> 'text' THEN 1
	WHEN length(CAST(${value} AS BLOB)) > ${STATIC_URL_LIMIT} THEN 1
	WHEN instr(CAST(${value} AS BLOB), x'00') > 0 THEN 1`;
}

// What the writer judges before it copies a preview URL.
export function staticUrlPastBoundSql(value: string): string {
  return `CASE ${staticValueCases(value)}
	ELSE 0 END`;
}

// None on a remote row (ID-3) or without its image.
export function staticImagesPastBoundSql(row: string): string {
  return (["avatar", "header"] as const)
    .map(
      (image) => `CASE ${staticValueCases(`${row}.${image}_static_url`)}
	WHEN ${row}.domain IS NOT NULL THEN 1
	WHEN ${row}.${image}_url IS NULL THEN 1
	ELSE 0 END`,
    )
    .join("\n\tOR ");
}

// ---- Account warnings: migrations 0062_account_warnings and 0063_account_warning_notifications_key

// RES-1, RES-2: Mastodon sets no bound (and a NUL is its 500).
export const WARNING_TEXT_BYTES = 10_000;
// WARNING_STATUS_IDS is the report's own bound (MAX_REPORT_STATUSES in domain/reports.ts).
export const WARNING_STATUS_IDS = 100;
export const WARNING_STATUS_ID_BYTES = 18;
export const WARNING_STATUS_IDS_BYTES = 2 + WARNING_STATUS_IDS * (WARNING_STATUS_ID_BYTES + 3) - 1;

// null: refused (422).
export function storedWarningText(raw: string): string | null {
  return adminPlainText(raw, WARNING_TEXT_BYTES);
}

const WARNING_STATUS_ID = /^[0-9]{18}$/;

// The JS twin of warningStatusIdsPastBoundSql. A restored report is bound only by its own CHECK, which does not judge
// the elements, so this never throws on one.
export function warningStatusIdsOf(raw: string | null): string[] | null {
  if (raw === null || raw.length > WARNING_STATUS_IDS_BYTES || raw.includes("\u0000")) {
    return null;
  }
  if (ENCODER.encode(raw).length > WARNING_STATUS_IDS_BYTES) {
    return null;
  }
  let ids: unknown;
  try {
    ids = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(ids) || ids.length > WARNING_STATUS_IDS) {
    return null;
  }
  return ids.every((id): id is string => typeof id === "string" && WARNING_STATUS_ID.test(id)) ? ids : null;
}

export function storedWarningStatusIds(raw: string | null): string | null {
  const ids = warningStatusIdsOf(raw);
  return ids === null ? null : JSON.stringify(ids);
}

// A CHECK may not read json_each, so triggers judge the elements. A JSON escape decodes to a NUL that GLOB stops at.
export function warningStatusIdsPastBoundSql(column: string): string {
  return `CASE WHEN ${column} IS NULL THEN 0
	WHEN typeof(${column}) <> 'text' THEN 1
	WHEN length(CAST(${column} AS BLOB)) > ${WARNING_STATUS_IDS_BYTES} THEN 1
	WHEN instr(CAST(${column} AS BLOB), x'00') > 0 THEN 1
	WHEN NOT json_valid(${column}) THEN 1
	WHEN json_type(${column}) <> 'array' THEN 1
	WHEN json_array_length(${column}) > ${WARNING_STATUS_IDS} THEN 1
	WHEN EXISTS (SELECT 1 FROM json_each(${column}) e WHERE e.type <> 'text'
		OR length(CAST(e.value AS BLOB)) <> ${WARNING_STATUS_ID_BYTES} OR instr(CAST(e.value AS BLOB), x'00') > 0
		OR e.value GLOB '*[^0-9]*') THEN 1
	ELSE 0 END`;
}

// ---- Status applications: migration 0064_status_applications

// AUTH-6: the client a local original was posted through. Kopje's client ids are 43 base64url characters and a
// converted legacy client's a UUID, so 64 holds both. No foreign key (Mastodon has none): removing an app writes no
// status row, and an id whose app is gone reads as no app (RES-6). Mastodon records an app on no boost or remote
// status.
export const APP_ID_BYTES = 64;
const APP_ID = new RegExp(`^[A-Za-z0-9_-]{1,${APP_ID_BYTES}}$`);

export function applicationIdPastBoundSql(row: string): string {
  const column = `${row}.application_id`;
  return `CASE WHEN ${column} IS NULL THEN 0
	WHEN typeof(${column}) <> 'text' THEN 1
	WHEN length(CAST(${column} AS BLOB)) NOT BETWEEN 1 AND ${APP_ID_BYTES} THEN 1
	WHEN instr(CAST(${column} AS BLOB), x'00') > 0 THEN 1
	WHEN ${column} GLOB '*[^0-9A-Za-z_-]*' THEN 1
	WHEN ${row}.reblog_of_id IS NOT NULL THEN 1
	WHEN (SELECT a.domain FROM accounts a WHERE a.id = ${row}.account_id) IS NOT NULL THEN 1
	ELSE 0 END`;
}

// The post is written without an app rather than refused.
export function storedApplicationId(value: unknown): string | null {
  return typeof value === "string" && APP_ID.test(value) ? value : null;
}

// An app's name and website as a status presents them. APP_NAME_LIMIT is Mastodon's ApplicationExtension's, in code
// points.
export const APP_NAME_LIMIT = 60;
export const APP_NAME_BYTES = 4 * APP_NAME_LIMIT;
export const APP_NAME_JSON_BYTES = 6 * APP_NAME_LIMIT + 2;
export const APP_WEBSITE_LIMIT = 2000;
export const APP_WEBSITE_JSON_BYTES = 2 * APP_WEBSITE_LIMIT + 2;

// Characters that end or split an HTML attribute or a URL in common parsers (U+0085 NEL is not in \s).
// oxlint-disable-next-line no-control-regex
const WEBSITE_EXCLUDED = /[\u0000-\u0020\u007f-\u009f"'<>\\^`{|}]|\s/u;

// Registration and presentation share it. Mastodon's UrlValidator may accept some of the excluded characters
// (docs/mastodon-deviations.md, "Instance and apps").
export function isAppWebsite(text: string): boolean {
  if (text.length > APP_WEBSITE_LIMIT || !text.isWellFormed() || WEBSITE_EXCLUDED.test(text)) {
    return false;
  }
  if (
    ENCODER.encode(text).length > APP_WEBSITE_LIMIT ||
    ENCODER.encode(JSON.stringify(text)).length > APP_WEBSITE_JSON_BYTES
  ) {
    return false;
  }
  try {
    const url = new URL(text);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "";
  } catch {
    return false;
  }
}

// RES-2: read projections of oauth_clients.name and website, bounded whatever was imported. The presenter judges the
// decoded value again (presentedAppName, isAppWebsite): malformed bytes decode to U+FFFD, three bytes each.
export function appNameSql(column: string): string {
  return `CASE WHEN typeof(${column}) = 'text' THEN ${byteBoundSql(column, APP_NAME_BYTES)} END`;
}

export function appWebsiteSql(column: string): string {
  return `CASE WHEN typeof(${column}) = 'text' THEN ${byteBoundSql(column, APP_WEBSITE_LIMIT)} END`;
}

export function presentedAppName(name: string | null): string | null {
  if (name === null || name === "" || name.length > APP_NAME_BYTES || name.includes("\u0000")) {
    return null;
  }
  if (yieldsMoreThan(name, APP_NAME_LIMIT)) {
    return null;
  }
  return ENCODER.encode(name).length <= APP_NAME_BYTES &&
    ENCODER.encode(JSON.stringify(name)).length <= APP_NAME_JSON_BYTES
    ? name
    : null;
}

// A BlurHash Mastodon's MediaAttachmentParser#supported_blurhash? keeps (the blurhash gem's Blurhash.components):
// base83, x and y components of 1 to 5 from the first character (x = flag mod 9 + 1, y = floor(flag / 9) + 1), and
// 4 + 2xy characters. Mastodon's character check is line-anchored (Ruby's ^ and $); Kopje checks the whole string
// (docs/mastodon-deviations.md, Media).
export const BLURHASH_BYTES = 54;
export const BLURHASH_MIN = 6;
export const BASE83 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~";
const BLURHASH = new RegExp(`^[0-9A-Za-z#$%*+,\\-.:;=?@[\\]^_{|}~]{${BLURHASH_MIN},${BLURHASH_BYTES}}$`);
const BLURHASH_COMPONENTS = 5;

export function blurhashPastBoundSql(value: string): string {
  return `CASE WHEN ${value} IS NULL THEN 0
	WHEN typeof(${value}) <> 'text' THEN 1
	WHEN length(CAST(${value} AS BLOB)) NOT BETWEEN ${BLURHASH_MIN} AND ${BLURHASH_BYTES} THEN 1
	WHEN instr(CAST(${value} AS BLOB), x'00') > 0 THEN 1
	WHEN rtrim(${value}, '${BASE83}') <> '' THEN 1
	WHEN (SELECT f % 9 >= ${BLURHASH_COMPONENTS} OR f / 9 >= ${BLURHASH_COMPONENTS}
			OR length(${value}) <> 4 + 2 * (f % 9 + 1) * (f / 9 + 1)
		FROM (SELECT instr('${BASE83}', substr(${value}, 1, 1)) - 1 AS f)) THEN 1
	ELSE 0 END`;
}

// The attachment is stored without one rather than refused. The presenter applies it again to what it reads, so an
// imported value it would refuse is never shown.
export function storedBlurhash(value: unknown): string | null {
  if (typeof value !== "string" || !BLURHASH.test(value)) {
    return null;
  }
  const flag = BASE83.indexOf(value[0]!);
  const x = (flag % 9) + 1;
  const y = Math.floor(flag / 9) + 1;
  return x <= BLURHASH_COMPONENTS && y <= BLURHASH_COMPONENTS && value.length === 4 + 2 * x * y ? value : null;
}

// ---- Field verification: migration 0066_field_verification

// Mastodon's limits for local fields (Account::DEFAULT_FIELDS_SIZE, 255 characters each), in code points.
export const MAX_FIELDS = 4;
export const MAX_FIELD_NAME = 255;
export const MAX_FIELD_VALUE = 255;

// local_accounts.fields as the verification reads it: LOCAL_FIELDS_BYTES holds Kopje's writer at its worst (every
// character a control JSON escapes to six bytes). Only a converted or imported row can hold more; it is never
// verified.
export const LOCAL_FIELDS_BYTES = 16_384;
/** @alias */
export const LOCAL_FIELDS = MAX_FIELDS;
// A verifiable value is printable ASCII, one byte a character.
/** @alias */
export const FIELD_LINK_VALUE_BYTES = MAX_FIELD_VALUE;
// [value, verified at] pairs: at most 2,169 bytes of JSON when every value character escapes to two bytes.
const VERIFIED_LINKS = MAX_FIELDS;
export const VERIFIED_LINKS_BYTES = 4096;
// Claims of an account's links since the last finish.
export const FIELD_LINK_MAX_ATTEMPTS = 2;

// The structure is judged in the Worker (accounts.ts fieldSources).
export function presentedLocalFieldsSql(column: string): string {
  return `CASE WHEN typeof(${column}) = 'text' AND length(CAST(${column} AS BLOB)) <= ${LOCAL_FIELDS_BYTES}
		AND instr(CAST(${column} AS BLOB), x'00') = 0 THEN ${column} END`;
}

// The raw NUL check: SQLite's JSON functions stop at one, so a valid array followed by NUL and anything would pass.
export function boundedLocalFieldsSql(column: string): string {
  return `CASE WHEN typeof(${column}) = 'text' AND length(CAST(${column} AS BLOB)) <= ${LOCAL_FIELDS_BYTES}
		AND instr(CAST(${column} AS BLOB), x'00') = 0 AND json_valid(${column}) AND json_type(${column}) = 'array'
		AND json_array_length(${column}) <= ${LOCAL_FIELDS} THEN ${column} END`;
}

// A JSON escape decodes to a NUL, which GLOB stops at.
export function fieldLinkValueSql(value: string): string {
  return `(length(CAST(${value} AS BLOB)) BETWEEN 1 AND ${FIELD_LINK_VALUE_BYTES}
		AND instr(CAST(${value} AS BLOB), x'00') = 0 AND ${value} NOT GLOB '*[^!-~]*')`;
}

export function verifiedLinksPastBoundSql(column: string): string {
  const value = "e.value ->> '$[0]'";
  const at = "e.value ->> '$[1]'";
  const element = `CASE WHEN e.type <> 'array' THEN 1
		WHEN json_array_length(e.value) <> 2 THEN 1
		WHEN json_type(e.value, '$[0]') <> 'text' OR json_type(e.value, '$[1]') <> 'text' THEN 1
		WHEN NOT ${fieldLinkValueSql(value)} THEN 1
		WHEN ${isoTimeSql(at)} IS NULL THEN 1
		ELSE 0 END`;
  return `CASE WHEN ${column} IS NULL THEN 0
	WHEN typeof(${column}) <> 'text' THEN 1
	WHEN length(CAST(${column} AS BLOB)) > ${VERIFIED_LINKS_BYTES} THEN 1
	WHEN instr(CAST(${column} AS BLOB), x'00') > 0 THEN 1
	WHEN NOT json_valid(${column}) THEN 1
	WHEN json_type(${column}) <> 'array' THEN 1
	WHEN json_array_length(${column}) NOT BETWEEN 1 AND ${VERIFIED_LINKS} THEN 1
	WHEN EXISTS (SELECT 1 FROM json_each(${column}) e WHERE ${element}) THEN 1
	WHEN (SELECT count(DISTINCT ${value}) FROM json_each(${column}) e) <> json_array_length(${column}) THEN 1
	ELSE 0 END`;
}

// ---- Unverified field links: migration 0076_field_link_checks

// At most 2,053 bytes of JSON when every value character escapes to two bytes.
const UNVERIFIED_LINKS = LOCAL_FIELDS;
export const UNVERIFIED_LINKS_BYTES = 4096;

export function unverifiedLinksPastBoundSql(column: string): string {
  return `CASE WHEN ${column} IS NULL THEN 0
	WHEN typeof(${column}) <> 'text' THEN 1
	WHEN length(CAST(${column} AS BLOB)) > ${UNVERIFIED_LINKS_BYTES} THEN 1
	WHEN instr(CAST(${column} AS BLOB), x'00') > 0 THEN 1
	WHEN NOT json_valid(${column}) THEN 1
	WHEN json_type(${column}) <> 'array' THEN 1
	WHEN json_array_length(${column}) NOT BETWEEN 1 AND ${UNVERIFIED_LINKS} THEN 1
	WHEN EXISTS (SELECT 1 FROM json_each(${column}) e WHERE e.type <> 'text' OR NOT ${fieldLinkValueSql("e.value")}) THEN 1
	WHEN (SELECT count(DISTINCT e.value) FROM json_each(${column}) e) <> json_array_length(${column}) THEN 1
	ELSE 0 END`;
}

// ---- Status cards: migration 0067_status_cards

// status_cards: Mastodon's PreviewCard and PreviewCardsStatus, as one copy per status. CARD_URL_LIMIT is web-page.ts
// WEB_PAGE_URL_LIMIT; the texts are JSON-escaped bytes with their quotes; CARD_LANGUAGE_BYTES fits mn-Mong, the longest
// of TREND_LANGUAGES. Mastodon bounds only the url; the others keep a status with its cards within RES-3's budgets.
export const CARD_URL_LIMIT = 2048;
export const CARD_OPTIONAL_URL_LIMIT = 1024;
export const CARD_TITLE_JSON_BYTES = 512;
export const CARD_DESCRIPTION_JSON_BYTES = 1024;
export const CARD_NAME_JSON_BYTES = 512;
export const CARD_LANGUAGE_BYTES = 7;
// Claims of a pending row since it was enqueued or released.
export const CARD_MAX_ATTEMPTS = 2;
// So each counter or time crosses RPC whole.
export const SAFE_INTEGER_MAX = Number.MAX_SAFE_INTEGER;

export function storedCountSql(column: string, max = SAFE_INTEGER_MAX): string {
  return `CASE WHEN typeof(${column}) = 'integer' AND ${column} BETWEEN 0 AND ${max} THEN ${column} END`;
}

// In column order.
export const CARD_TEXTS = {
  title: CARD_TITLE_JSON_BYTES,
  description: CARD_DESCRIPTION_JSON_BYTES,
  author_name: CARD_NAME_JSON_BYTES,
  provider_name: CARD_NAME_JSON_BYTES,
} as const;
export type CardText = keyof typeof CARD_TEXTS;

// Characters that end or split an HTML attribute or a URL. 13 bytes (workerd refuses a GLOB pattern over 50).
const CARD_URL_EXCLUDED_GLOB = '*["<>\\^`{|}]*';

function cardTextCases(value: string, jsonBytes: number): string {
  return `WHEN typeof(${value}) <> 'text' THEN 1
	WHEN length(CAST(${value} AS BLOB)) > ${jsonBytes - 2} THEN 1
	WHEN instr(CAST(${value} AS BLOB), x'00') > 0 THEN 1
	WHEN length(CAST(json_quote(${value}) AS BLOB)) > ${jsonBytes} THEN 1`;
}

// Shared by the triggers and the writers.
export function cardTextPastSql(value: string, jsonBytes: number): string {
  return `CASE ${cardTextCases(value, jsonBytes)}
	ELSE 0 END`;
}

// `optional` (author_url, provider_url): http as well as https, or ''.
function cardUrlCases(value: string, optional: boolean): string {
  const scheme = optional
    ? `NOT (${value} GLOB 'https://?*' OR ${value} GLOB 'http://?*')`
    : `${value} NOT GLOB 'https://?*'`;
  return `WHEN typeof(${value}) <> 'text' THEN 1
	WHEN length(CAST(${value} AS BLOB)) > ${optional ? CARD_OPTIONAL_URL_LIMIT : CARD_URL_LIMIT} THEN 1
	WHEN instr(CAST(${value} AS BLOB), x'00') > 0 THEN 1${optional ? `\n\tWHEN ${value} = '' THEN 0` : ""}
	WHEN ${scheme} THEN 1
	WHEN ${value} GLOB '*[^!-~]*' THEN 1
	WHEN ${value} GLOB '${CARD_URL_EXCLUDED_GLOB}' THEN 1`;
}

export function cardUrlPastSql(value: string, optional: boolean): string {
  return `CASE ${cardUrlCases(value, optional)}
	ELSE 0 END`;
}

export function cardLanguagePastSql(value: string): string {
  return `CASE WHEN ${value} IS NULL THEN 0
	WHEN typeof(${value}) <> 'text' THEN 1
	WHEN length(CAST(${value} AS BLOB)) NOT BETWEEN 2 AND ${CARD_LANGUAGE_BYTES} THEN 1
	WHEN instr(CAST(${value} AS BLOB), x'00') > 0 THEN 1
	WHEN ${value} GLOB '*[^A-Za-z-]*' THEN 1
	ELSE 0 END`;
}

function cardCountCase(value: string, nullable: boolean, max: number): string {
  const refused = `typeof(${value}) <> 'integer' OR ${value} NOT BETWEEN 0 AND ${max}`;
  return nullable ? `WHEN ${value} IS NOT NULL AND (${refused}) THEN 1` : `WHEN ${refused} THEN 1`;
}

function statusCardBaseCases(row: string): string {
  const c = (name: string) => `${row}.${name}`;
  const texts = Object.entries(CARD_TEXTS).map(([name, bytes]) => `WHEN ${cardTextPastSql(c(name), bytes)} THEN 1`);
  return `WHEN typeof(${c("status_id")}) <> 'text' THEN 1
	WHEN length(CAST(${c("status_id")} AS BLOB)) <> 18 THEN 1
	WHEN instr(CAST(${c("status_id")} AS BLOB), x'00') > 0 THEN 1
	WHEN ${c("status_id")} GLOB '*[^0-9]*' THEN 1
	WHEN ${cardUrlPastSql(c("url"), false)} THEN 1
	${cardCountCase(c("due_at"), true, SAFE_INTEGER_MAX)}
	${cardCountCase(c("enqueued_at"), false, SAFE_INTEGER_MAX)}
	${cardCountCase(c("claim"), false, SAFE_INTEGER_MAX)}
	${cardCountCase(c("attempts"), false, CARD_MAX_ATTEMPTS)}
	${cardCountCase(c("generation"), false, SAFE_INTEGER_MAX)}
	${cardCountCase(c("fetched_at"), true, SAFE_INTEGER_MAX)}
	${texts.join("\n\t")}
	WHEN ${cardUrlPastSql(c("author_url"), true)} THEN 1
	WHEN ${cardUrlPastSql(c("provider_url"), true)} THEN 1
	WHEN ${cardLanguagePastSql(c("language"))} THEN 1
	WHEN ${c("published_at")} IS NOT NULL AND ${isoTimeSql(c("published_at"))} IS NULL THEN 1`;
}

// An imported value of malformed UTF-8 can pass the triggers and decode to more (U+FFFD, three bytes each).
export function presentedCardText(value: unknown, jsonBytes: number): string {
  if (typeof value !== "string" || value.length > jsonBytes || !value.isWellFormed() || value.includes("\u0000")) {
    return "";
  }
  return ENCODER.encode(value).length <= jsonBytes - 2 && ENCODER.encode(JSON.stringify(value)).length <= jsonBytes
    ? value
    : "";
}

// U+FFFD: a stored value that is not well-formed UTF-8 decodes to it.
// oxlint-disable-next-line no-control-regex
const CARD_URL_REFUSED = /[\u0000-\u0020\u007f-\u009f\ufffd"<>\\^`{|}]|\s/u;

// HTML-3: judged as decoded, then normalized and judged again.
export function presentedCardUrl(value: unknown, limit = CARD_URL_LIMIT): string | null {
  if (
    typeof value !== "string" ||
    value.length > limit ||
    !value.isWellFormed() ||
    CARD_URL_REFUSED.test(value) ||
    ENCODER.encode(value).length > limit
  ) {
    return null;
  }
  let href: string;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
    href = url.href;
  } catch {
    return null;
  }
  return href.length <= limit && ENCODER.encode(JSON.stringify(href)).length <= limit + 2 ? href : null;
}

export const CARD_DUE_INDEX = "status_cards_due";
export const CARD_EXPIRY_INDEX = "status_cards_expiry";
export const CARD_CLAIMED_INDEX = "status_cards_claimed";
export const CARD_FRESH_INDEX = "status_cards_fresh";

// ---- Remote field verification: migration 0068_remote_field_verification

// remote_field_links: one row per remote account with a field link to verify. REMOTE_FIELD_LINK_BYTES is the longest X
// of Mastodon's shortest anchor `<a href="X">X</a>` within Account::Field::MAX_CHARACTERS_COMPAT.
// REMOTE_LINK_BACK_BYTES covers identity-bounds.ts ACTOR_URI_LIMIT and PROFILE_URL_LIMIT (the link back is either).
export const REMOTE_FIELD_INDEXES = 16;
export const REMOTE_VERIFIED_SHOWN = 4;
export const REMOTE_FIELD_LINK_BYTES = 1016;
export const REMOTE_LINK_BACK_BYTES = 2048;
export const REMOTE_FIELD_LINKS_BYTES = 4213;

// A JSON escape decodes to a NUL, which GLOB stops at.
function remoteFieldHrefCases(value: string): string {
  return `WHEN length(CAST(${value} AS BLOB)) NOT BETWEEN 1 AND ${REMOTE_FIELD_LINK_BYTES} THEN 1
	WHEN instr(CAST(${value} AS BLOB), x'00') > 0 THEN 1
	WHEN ${value} GLOB '*[^!-~]*' THEN 1
	WHEN ${value} GLOB '${CARD_URL_EXCLUDED_GLOB}' THEN 1
	WHEN ${value} NOT GLOB 'https://?*' THEN 1`;
}

// Each step runs only once every earlier one passed. The canonical form (json() of it, and no escape, which json()
// keeps and no stored character needs) leaves one spelling. Shared by the writer's drop rule and the triggers.
export function remoteFieldLinksPastBoundSql(column: string): string {
  const element = (path: string) => `e.value ->> '${path}'`;
  const shape = `CASE WHEN e.type <> 'array' THEN 1
		WHEN json_array_length(e.value) <> 4 THEN 1
		WHEN json_type(e.value, '$[0]') <> 'integer' OR json_type(e.value, '$[1]') <> 'text' THEN 1
		WHEN json_type(e.value, '$[2]') NOT IN ('null', 'text') OR json_type(e.value, '$[3]') <> 'integer' THEN 1
		ELSE 0 END`;
  const decoded = `CASE ${remoteFieldHrefCases(element("$[1]"))}
		WHEN json_type(e.value, '$[2]') = 'text' AND ${isoTimeSql(element("$[2]"))} IS NULL THEN 1
		ELSE 0 END`;
  const invariant = `CASE WHEN ${element("$[0]")} NOT BETWEEN 0 AND ${REMOTE_FIELD_INDEXES - 1} THEN 1
		WHEN ${element("$[3]")} NOT IN (0, 1) THEN 1
		WHEN json_type(e.value, '$[2]') = 'text' AND ${element("$[3]")} <> 1 THEN 1
		WHEN e.key > 0 AND ${element("$[0]")} <= (${column} ->> ('$[' || (e.key - 1) || '][0]')) THEN 1
		ELSE 0 END`;
  return `CASE WHEN typeof(${column}) <> 'text' THEN 1
	WHEN length(CAST(${column} AS BLOB)) > ${REMOTE_FIELD_LINKS_BYTES} THEN 1
	WHEN instr(CAST(${column} AS BLOB), x'00') > 0 THEN 1
	WHEN NOT json_valid(${column}) THEN 1
	WHEN CAST(json(${column}) AS BLOB) <> CAST(${column} AS BLOB) OR instr(${column}, '\\') > 0 THEN 1
	WHEN json_type(${column}) <> 'array' THEN 1
	WHEN json_array_length(${column}) NOT BETWEEN 1 AND ${REMOTE_VERIFIED_SHOWN} THEN 1
	WHEN EXISTS (SELECT 1 FROM json_each(${column}) e WHERE ${shape}) THEN 1
	WHEN EXISTS (SELECT 1 FROM json_each(${column}) e WHERE ${decoded}) THEN 1
	WHEN EXISTS (SELECT 1 FROM json_each(${column}) e WHERE ${invariant}) THEN 1
	ELSE 0 END`;
}

export function remoteLinkBackPastBoundSql(value: string): string {
  return `CASE WHEN typeof(${value}) <> 'text' THEN 1
	WHEN length(CAST(${value} AS BLOB)) NOT BETWEEN 1 AND ${REMOTE_LINK_BACK_BYTES} THEN 1
	WHEN instr(CAST(${value} AS BLOB), x'00') > 0 THEN 1
	WHEN ${value} GLOB '*[^!-~]*' THEN 1
	WHEN NOT (${value} GLOB 'https://?*' OR ${value} GLOB 'http://?*') THEN 1
	ELSE 0 END`;
}

// The table's CHECK holds that a row is armed (due_at and armed_at set) or not (both NULL).
export function remoteFieldLinkRowPastBoundSql(row: string): string {
  const c = (name: string) => `${row}.${name}`;
  return `CASE WHEN typeof(${c("account_id")}) <> 'text' OR typeof(${c("link_back")}) <> 'text'
		OR typeof(${c("links")}) <> 'text' THEN 1
	WHEN length(CAST(${c("account_id")} AS BLOB)) <> 18 THEN 1
	WHEN instr(CAST(${c("account_id")} AS BLOB), x'00') > 0 THEN 1
	WHEN ${c("account_id")} GLOB '*[^0-9]*' THEN 1
	WHEN ${remoteLinkBackPastBoundSql(c("link_back"))} THEN 1
	WHEN ${remoteFieldLinksPastBoundSql(c("links"))} THEN 1
	${cardCountCase(c("generation"), false, SAFE_INTEGER_MAX)}
	${cardCountCase(c("claim"), false, SAFE_INTEGER_MAX)}
	${cardCountCase(c("attempts"), false, FIELD_LINK_MAX_ATTEMPTS)}
	${cardCountCase(c("due_at"), true, SAFE_INTEGER_MAX)}
	${cardCountCase(c("armed_at"), true, SAFE_INTEGER_MAX)}
	${cardCountCase(c("hold_until"), true, SAFE_INTEGER_MAX)}
	${cardCountCase(c("checked_at"), true, SAFE_INTEGER_MAX)}
	ELSE 0 END`;
}

export const REMOTE_LINK_DUE_INDEX = "remote_field_links_due";
export const REMOTE_LINK_EXPIRY_INDEX = "remote_field_links_expiry";

// ---- Card embeds: migration 0069_card_embeds

// What an oEmbed or twitter:player card adds to status_cards, and card_oembed_endpoints, Mastodon's
// oembed_endpoint:<host> cache (fetch_oembed_service.rb:4, 69-78). CARD_EMBED_SRC_ESCAPED_BYTES bounds embed_src after
// its one HTML escape (embedSrcAttribute). OEMBED_TEMPLATE_BYTES is web-page.ts WEB_PAGE_URL_LIMIT.
// OEMBED_ENDPOINTS_MAX is what the writer keeps; an import may hold more, which expire.
export const CARD_TYPES = { link: 0, photo: 1, video: 2 } as const;
export type CardType = keyof typeof CARD_TYPES;
export const CARD_DIMENSION_MAX = 65_535;
export const CARD_EMBED_SRC_BYTES = 512;
export const CARD_EMBED_SRC_ESCAPED_BYTES = 512;
export const OEMBED_TEMPLATE_BYTES = 2048;
export const OEMBED_HOST_BYTES = 253;
export const OEMBED_ENDPOINT_TTL_MS = 24 * 60 * 60 * 1000;
export const OEMBED_ENDPOINTS_MAX = 2048;
export const OEMBED_EXPIRE_BATCH = 100;
// Every brace of a template belongs to a placeholder.
export const OEMBED_PLACEHOLDER = "={url}";

// '' is none. The escaped form makes each & four bytes longer.
function cardEmbedSrcCases(value: string): string {
  return `WHEN typeof(${value}) <> 'text' THEN 1
	WHEN length(CAST(${value} AS BLOB)) > ${CARD_EMBED_SRC_BYTES} THEN 1
	WHEN instr(CAST(${value} AS BLOB), x'00') > 0 THEN 1
	WHEN ${value} = '' THEN 0
	WHEN NOT (${value} GLOB 'http://?*' OR ${value} GLOB 'https://?*') THEN 1
	WHEN ${value} GLOB '*[^!-~]*' THEN 1
	WHEN ${value} GLOB '${CARD_URL_EXCLUDED_GLOB}' THEN 1
	WHEN length(CAST(${value} AS BLOB)) + 4 * (length(${value}) - length(replace(${value}, '&', '')))
		> ${CARD_EMBED_SRC_ESCAPED_BYTES} THEN 1`;
}

// Inside a double-quoted attribute. The stored and presented value refuses "<> (CARD_URL_EXCLUDED_GLOB,
// presentedCardUrl), so no other character needs escaping; ' is legal inside double quotes.
export function embedSrcAttribute(src: string): string {
  return src.replaceAll("&", "&amp;");
}

// HTML-3.
export function presentedEmbedSrc(value: unknown): string | null {
  const href = presentedCardUrl(value, CARD_EMBED_SRC_BYTES);
  return href !== null && embedSrcAttribute(href).length <= CARD_EMBED_SRC_ESCAPED_BYTES ? href : null;
}

// Anything else (absent, null, '', a fraction, a sign, a unit) is 0.
const DIMENSION = /^[0-9]{1,5}$/;
export function cardDimension(value: unknown): number {
  return iframeDimension(value) ?? 0;
}

// null: the attribute is omitted.
export function iframeDimension(value: unknown): number | null {
  const n = typeof value === "string" && DIMENSION.test(value) ? Number(value) : value;
  return Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= CARD_DIMENSION_MAX ? (n as number) : null;
}

// Shared by the triggers and the writer.
export function cardEmbedSrcPastSql(value: string): string {
  return `CASE ${cardEmbedSrcCases(value)}
	ELSE 0 END`;
}

export function cardDimensionSql(value: string, otherwise: "0" | "NULL"): string {
  const read = storedCountSql(value, CARD_DIMENSION_MAX);
  return otherwise === "NULL" ? read : `coalesce(${read}, 0)`;
}

// og:image:alt, JSON-escaped with its quotes; RES-3's spare budget sets it.
export const CARD_IMAGE_DESCRIPTION_JSON_BYTES = 256;

// NULL included.
function snowflakePastSql(value: string): string {
  return `CASE WHEN typeof(${value}) <> 'text' THEN 1
	WHEN length(CAST(${value} AS BLOB)) <> 18 THEN 1
	WHEN instr(CAST(${value} AS BLOB), x'00') > 0 THEN 1
	WHEN ${value} GLOB '*[^0-9]*' THEN 1
	ELSE 0 END`;
}

// Shared by the triggers and the writer.
export function cardAuthorPastSql(value: string): string {
  return `${value} IS NOT NULL AND ${snowflakePastSql(value)}`;
}

// public = 1 is the membership of status_cards_public_link (one key seek of statuses). The table's CHECKs hold the
// row's structure (pending or attached, an attached title).
export function statusCardPastBoundSql(row: string): string {
  const c = (name: string) => `${row}.${name}`;
  return `CASE ${statusCardBaseCases(row)}
	${cardCountCase(c("card_type"), false, CARD_TYPES.video)}
	${cardCountCase(c("width"), false, CARD_DIMENSION_MAX)}
	${cardCountCase(c("height"), false, CARD_DIMENSION_MAX)}
	WHEN ${cardEmbedSrcPastSql(c("embed_src"))} THEN 1
	${cardCountCase(c("iframe_width"), true, CARD_DIMENSION_MAX)}
	${cardCountCase(c("iframe_height"), true, CARD_DIMENSION_MAX)}
	WHEN ${c("image_url")} IS NOT '' AND ${cardUrlPastSql(c("image_url"), false)} THEN 1
	WHEN ${c("image_id")} IS NOT NULL AND ${snowflakePastSql(c("image_id"))} THEN 1
	WHEN ${cardTextPastSql(c("image_description"), CARD_IMAGE_DESCRIPTION_JSON_BYTES)} THEN 1
	${cardCountCase(c("link_type"), false, LINK_TYPES.article)}
	WHEN ${c("final_url")} IS NOT '' AND ${cardUrlPastSql(c("final_url"), false)} THEN 1
	${cardCountCase(c("public"), false, 1)}
	WHEN ${cardAuthorPastSql(c("unverified_author_account_id"))} THEN 1
	WHEN (${c("card_type")} = ${CARD_TYPES.video}) <> (${c("embed_src")} <> '') THEN 1
	WHEN ${c("embed_src")} = '' AND (${c("iframe_width")} IS NOT NULL OR ${c("iframe_height")} IS NOT NULL) THEN 1
	WHEN ${c("image_url")} IS '' AND ${c("image_id")} IS NOT NULL THEN 1
	WHEN ${c("public")} = 1 AND (${c("fetched_at")} IS NULL OR ${c("final_url")} = ''
		OR (SELECT ps.visibility FROM main.statuses ps WHERE ps.id = ${c("status_id")}) IS NOT 'public') THEN 1
	WHEN ${c("unverified_author_account_id")} IS NOT NULL AND ${c("fetched_at")} IS NULL THEN 1
	ELSE 0 END`;
}

// 0098_card_attribution before its triggers (domain/stored-triggers.ts); a test compares the file with it.
export function cardAttributionMigrationSql(): string {
  return `ALTER TABLE status_cards ADD COLUMN unverified_author_account_id TEXT;

DROP TRIGGER status_cards_bounds_insert;
DROP TRIGGER status_cards_bounds_update;
`;
}

// Mastodon's PreviewCard link_type (link_details_extractor.rb:139-145): an article is JSON-LD @type NewsArticle or
// og:type article, independent of the card's type.
export const LINK_TYPES = { unknown: 0, article: 1 } as const;
export type LinkType = keyof typeof LINK_TYPES;

// CARD_URL_EXCLUDED_GLOB without braces, which are judged after.
const OEMBED_TEMPLATE_EXCLUDED_GLOB = '*["<>\\^`|]*';

// Shared by the triggers, the writer and the reader; the Worker's twin adds URL checks (federation/card-oembed.ts).
export function oembedTemplatePastSql(value: string): string {
  return `CASE WHEN typeof(${value}) <> 'text' THEN 1
	WHEN length(CAST(${value} AS BLOB)) NOT BETWEEN 1 AND ${OEMBED_TEMPLATE_BYTES} THEN 1
	WHEN instr(CAST(${value} AS BLOB), x'00') > 0 THEN 1
	WHEN ${value} NOT GLOB 'https://?*' THEN 1
	WHEN ${value} GLOB '*[^!-~]*' THEN 1
	WHEN ${value} GLOB '${OEMBED_TEMPLATE_EXCLUDED_GLOB}' THEN 1
	WHEN instr(${value}, '${OEMBED_PLACEHOLDER}') = 0 THEN 1
	WHEN replace(${value}, '${OEMBED_PLACEHOLDER}', '') GLOB '*[{}]*' THEN 1
	ELSE 0 END`;
}

// oembedTemplatePastSql's rule; a lone surrogate binds as three bytes, which printable ASCII refuses either way.
const TEMPLATE_REFUSED = /[^!-~]|["<>\\^`|]/;
export function isOembedTemplate(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= OEMBED_TEMPLATE_BYTES &&
    value.startsWith("https://") &&
    value.length > "https://".length &&
    !TEMPLATE_REFUSED.test(value) &&
    value.includes(OEMBED_PLACEHOLDER) &&
    !/[{}]/.test(value.replaceAll(OEMBED_PLACEHOLDER, ""))
  );
}

export function oembedHostPastSql(value: string): string {
  return `CASE WHEN typeof(${value}) <> 'text' THEN 1
	WHEN length(CAST(${value} AS BLOB)) NOT BETWEEN 1 AND ${OEMBED_HOST_BYTES} THEN 1
	WHEN instr(CAST(${value} AS BLOB), x'00') > 0 THEN 1
	WHEN ${value} GLOB '*[^a-z0-9.-]*' THEN 1
	ELSE 0 END`;
}

export function oembedEndpointPastBoundSql(row: string): string {
  return `CASE WHEN ${oembedHostPastSql(`${row}.domain`)} THEN 1
	WHEN ${oembedTemplatePastSql(`${row}.template`)} THEN 1
	${cardCountCase(`${row}.expires_at`, false, SAFE_INTEGER_MAX)}
	ELSE 0 END`;
}

export const OEMBED_EXPIRY_INDEX = "card_oembed_endpoints_expiry";

// ---- Card images: migration 0070_card_images

// card_images: one row per image source URL a card names, pending or stored.
// - CARD_IMAGE_BODY_LIMIT: after workerd's Content-Encoding decoding, exclusive (Mastodon's preview_card.rb LIMIT under
//   vips): read as a prefix of one byte less and refused when the body is longer;
// - CARD_IMAGE_PIXELS: Mastodon's original style; CARD_DECODE_PIXELS adds one line of the longer edge that Images may
//   round up, so the RGBA output (federation/card-images.ts I15) is at most 1 MiB;
// - CARD_GIF_MATRIX_LIMIT: Mastodon's attachmentable.rb GIF limit; CARD_IMAGE_MATRIX_LIMIT: Mastodon's limit through
//   v4.1, Kopje's own for a file a remote server chose (local uploads have images.ts IMAGE_MATRIX_LIMIT);
// - CARD_IMAGE_OUTPUT_LIMIT: refused while it is read;
// - CARD_IMAGE_MAX_ATTEMPTS: the unrefunded attempts of a pending row.
export const CARD_IMAGE_BODY_LIMIT = 8 * 1024 * 1024;
export const CARD_IMAGE_PIXELS = 230_400;
export const CARD_DECODE_PIXELS = 262_144;
export const CARD_GIF_MATRIX_LIMIT = 921_600;
export const CARD_IMAGE_MATRIX_LIMIT = 16_777_216;
/** @alias */
export const CARD_IMAGE_EDGE_MAX = CARD_DIMENSION_MAX;
export const CARD_IMAGE_OUTPUT_LIMIT = 512 * 1024;
export const CARD_IMAGE_TOKEN_MIN_BYTES = 32;
export const CARD_IMAGE_TOKEN_BYTES = 64;
export const CARD_IMAGE_URL_BYTES =
  "https://".length + 253 + "/media/".length + CARD_IMAGE_TOKEN_BYTES + "/full.webp".length;
export const CARD_IMAGE_MAX_ATTEMPTS = 2;

export const CARD_IMAGE_DUE_INDEX = "card_images_due";
export const CARD_IMAGE_EXPIRY_INDEX = "card_images_expiry";
export const CARD_IMAGE_STORED_INDEX = "card_images_stored";
export const CARD_IMAGE_PENDING_INDEX = "card_images_pending";
export const CARD_IMAGE_STORED_ID_INDEX = "card_images_stored_id";
export const CARD_IMAGE_TOKEN_INDEX = "card_images_token";
export const CARD_IMAGE_LINK_INDEX = "status_cards_image";

export function cardImageTokenPastSql(value: string): string {
  return `CASE WHEN ${value} IS NULL THEN 0
	WHEN typeof(${value}) <> 'text' THEN 1
	WHEN length(CAST(${value} AS BLOB)) NOT BETWEEN ${CARD_IMAGE_TOKEN_MIN_BYTES} AND ${CARD_IMAGE_TOKEN_BYTES} THEN 1
	WHEN instr(CAST(${value} AS BLOB), x'00') > 0 THEN 1
	WHEN ${value} GLOB '*[^A-Za-z0-9_-]*' THEN 1
	ELSE 0 END`;
}

export function cardImageEdgeSql(value: string): string {
  return `CASE WHEN typeof(${value}) = 'integer' AND ${value} BETWEEN 1 AND ${CARD_IMAGE_EDGE_MAX} THEN ${value} END`;
}

export function cardImagePastBoundSql(row: string): string {
  const c = (name: string) => `${row}.${name}`;
  const edge = (name: string) =>
    `WHEN ${c(name)} IS NOT NULL AND (typeof(${c(name)}) <> 'integer' OR ${c(name)} NOT BETWEEN 1 AND ${CARD_IMAGE_EDGE_MAX}) THEN 1`;
  return `CASE WHEN ${snowflakePastSql(c("id"))} THEN 1
	WHEN ${cardUrlPastSql(c("source_url"), false)} THEN 1
	${cardCountCase(c("due_at"), true, SAFE_INTEGER_MAX)}
	${cardCountCase(c("enqueued_at"), false, SAFE_INTEGER_MAX)}
	${cardCountCase(c("claim"), false, SAFE_INTEGER_MAX)}
	${cardCountCase(c("attempts"), false, CARD_IMAGE_MAX_ATTEMPTS)}
	WHEN ${cardImageTokenPastSql(c("token"))} THEN 1
	${edge("width")}
	${edge("height")}
	WHEN ${blurhashPastBoundSql(c("blurhash"))} THEN 1
	${cardCountCase(c("stored_at"), true, SAFE_INTEGER_MAX)}
	WHEN (${c("due_at")} IS NULL) = (${c("stored_at")} IS NULL) THEN 1
	WHEN ${c("stored_at")} IS NOT NULL AND (${c("token")} IS NULL OR ${c("width")} IS NULL OR ${c("height")} IS NULL) THEN 1
	WHEN ${c("stored_at")} IS NULL AND (${c("token")} IS NOT NULL OR ${c("width")} IS NOT NULL OR ${c("height")} IS NOT NULL
		OR ${c("blurhash")} IS NOT NULL) THEN 1
	ELSE 0 END`;
}

// ---- Link trends: migration 0071_link_trends

// RES-4: trend_links holds the links the cron scores, by their card's final URL; link_trend_reviews and
// link_provider_reviews (a domain and its subdomains) at most MAX_TREND_REVIEWS each. A domain is normalizeDomain's
// form.
export const MAX_TREND_LINKS = TREND_ALLOWED_ROWS + TREND_REVIEW_POOL;
export const LINK_DOMAIN_BYTES = 253;

export const CARD_PUBLIC_LINK_INDEX = "status_cards_public_link";
export const PUBLIC_BOOSTS_INDEX = "statuses_public_boosts";
export const TREND_LINKS_LISTED_INDEX = "trend_links_listed";

// Each GLOB pattern is at most 15 bytes.
export function linkDomainPastSql(value: string): string {
  return `CASE WHEN typeof(${value}) <> 'text' THEN 1
	WHEN length(CAST(${value} AS BLOB)) NOT BETWEEN 3 AND ${LINK_DOMAIN_BYTES} THEN 1
	WHEN instr(CAST(${value} AS BLOB), x'00') > 0 THEN 1
	WHEN ${value} GLOB '*[^a-z0-9.-]*' THEN 1
	WHEN ${value} NOT GLOB '?*.?*' OR ${value} GLOB '.*' OR ${value} GLOB '*.' OR ${value} GLOB '*..*' THEN 1
	ELSE 0 END`;
}

// linkDomainPastSql's rule.
export function storedLinkDomain(value: string | null): string | null {
  return value !== null &&
    value.length >= 3 &&
    value.length <= LINK_DOMAIN_BYTES &&
    /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value)
    ? value
    : null;
}

function trendScoreCases(row: string): string {
  const c = (name: string) => `${row}.${name}`;
  return `WHEN typeof(${c("score")}) NOT IN ('integer', 'real') OR ${c("score")} NOT BETWEEN 0 AND ${TREND_SCORE_MAX} THEN 1
	WHEN typeof(${c("max_score")}) NOT IN ('integer', 'real')
		OR ${c("max_score")} NOT BETWEEN ${c("score")} AND ${TREND_SCORE_MAX} THEN 1`;
}

export function trendLinkPastBoundSql(row: string): string {
  const c = (name: string) => `${row}.${name}`;
  return `CASE WHEN ${cardUrlPastSql(c("url"), false)} THEN 1
	WHEN ${linkDomainPastSql(c("domain"))} THEN 1
	WHEN ${cardLanguagePastSql(c("language"))} THEN 1
	${trendScoreCases(row)}
	WHEN ${isoTimeSql(c("max_score_at"))} IS NULL THEN 1
	ELSE 0 END`;
}

export function linkReviewPastBoundSql(row: string, key: "url" | "domain"): string {
  const c = (name: string) => `${row}.${name}`;
  const keyPast = key === "url" ? cardUrlPastSql(c("url"), false) : linkDomainPastSql(c("domain"));
  return `CASE WHEN ${keyPast} THEN 1
	${cardCountCase(c("trendable"), false, 1)}
	WHEN ${isoTimeSql(c("reviewed_at"))} IS NULL THEN 1
	ELSE 0 END`;
}

// ---- Instance activity: migration 0072_activity_tracking (domain/instance-activity.ts)

// The writers stop a day's count at ACTIVITY_VALUE_MAX, so a 7-day window's sum stays a safe integer of at most 13
// digits. activity_logins.account_id has no foreign key.
export const ACTIVITY_KINDS = ["statuses", "registrations"] as const;
export const ACTIVITY_VALUE_MAX = 1_000_000_000_000;

// activity_logins' CHECK.
export function isActivityAccountId(id: string): boolean {
  return /^[0-9]{18}$/.test(id);
}

// ---- Actor document revisions: migration 0073_actor_document_revision (domain/remote-actors.ts upsertRemoteActor)

// ID-1: the Store issues a new one with every store of a remote actor's document; a row the upgrade or a converted dump
// carries holds 0.
/** @alias */
export const DOCUMENT_REVISION_MAX = SAFE_INTEGER_MAX;

// INTEGER affinity has already stored numeric text and an integral REAL as an integer.
export function documentRevisionPastBoundSql(row: string): string {
  const column = `${row}.document_revision`;
  return `CASE WHEN typeof(${column}) <> 'integer' THEN 1
	WHEN ${column} NOT BETWEEN 0 AND ${DOCUMENT_REVISION_MAX} THEN 1
	ELSE 0 END`;
}

// `current` plus a random increment of 1 to 2^53 - 1, modulo 2^53, so it always differs from `current` and never
// saturates (null: an insert, which takes a draw). A repeat of a value read before is possible after two or more
// intervening stores, about 2^-52 each: the accepted risk of domain/ids.ts NEW_GENERATION.
export function nextDocumentRevisionSql(current: string | null): string {
  const draw = `(random() & ${DOCUMENT_REVISION_MAX})`;
  return current === null
    ? draw
    : `(${current} + 1 + ${draw} % ${DOCUMENT_REVISION_MAX}) % ${DOCUMENT_REVISION_MAX + 1}`;
}

// ---- A remote poll's refresh: migration 0100_poll_refresh (domain/polls.ts pollDueSql)

// polls.fetched_at and refresh_at: ms on the Store's clock.
function pollTimeCheckSql(column: string): string {
  return `${column} IS NULL OR (typeof(${column}) = 'integer' AND ${column} BETWEEN 0 AND ${SAFE_INTEGER_MAX})`;
}

// NULL for a time after `now` (imported or skewed), so such a poll is due as one never fetched.
export function pollTimeReadSql(column: string, now: string): string {
  return `CASE WHEN typeof(${column}) = 'integer' AND ${column} <= ${now} THEN ${column} END`;
}

// polls.revision: the fence of a poll's refresh, issued anew by the trigger polls_revision on every write of the poll's
// values and by a refresh's reservation, as nextDocumentRevisionSql. A row the upgrade carries holds 0.
/** @alias */
export const POLL_REVISION_MAX = SAFE_INTEGER_MAX;

export function pollRevisionPastBoundSql(row: string): string {
  const column = `${row}.revision`;
  return `CASE WHEN typeof(${column}) <> 'integer' THEN 1
	WHEN ${column} NOT BETWEEN 0 AND ${POLL_REVISION_MAX} THEN 1
	ELSE 0 END`;
}

// Everything a refresh would overwrite or a reader shows, and fetched_at, which an accepted Update writes even when it
// changes no value. Not refresh_at: the reservation sets the revision itself.
export const POLL_REVISION_COLUMNS = [
  "options",
  "cut_options",
  "tallies",
  "multiple",
  "expires_at",
  "votes_count",
  "voters_count",
  "ended",
  "generation",
  "removed",
  "fetched_at",
] as const;

// 0100_poll_refresh before its triggers; a test compares the file with it. The revision has no CHECK, so adding it
// reads no row.
export function pollRefreshMigrationSql(): string {
  return `ALTER TABLE polls ADD COLUMN fetched_at INTEGER CHECK (${pollTimeCheckSql("fetched_at")});
ALTER TABLE polls ADD COLUMN refresh_at INTEGER CHECK (${pollTimeCheckSql("refresh_at")});
ALTER TABLE polls ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
`;
}

// ---- Filter text units: migration 0079_filter_text_units (domain/status-presenter.ts measureFilterText)

// filters.ts MAX_FILTER_TEXT. NULL: not measured.
export const FILTER_TEXT_UNITS_MAX = 10_000;

export function filterTextUnitsPastBoundSql(column: string): string {
  return `CASE WHEN ${column} IS NULL THEN 0
	WHEN typeof(${column}) <> 'integer' THEN 1
	WHEN ${column} NOT BETWEEN 0 AND ${FILTER_TEXT_UNITS_MAX} THEN 1
	ELSE 0 END`;
}

// ---- Account invitations: migration 0081_account_invitations (domain/account-invitations.ts, AUTH-9)

// ASCII, so its bytes, code units and code points are the same count.
export const LOCAL_USERNAME = /^[A-Za-z0-9_]{1,30}$/;
export const LOCAL_USERNAME_BYTES = 30;
// RFC 5321's path limit. Local accounts are operator-sized (admin-authority.ts), and an invitation ends when its
// account is made.
export const INVITATION_EMAIL_BYTES = 254;
export const MAX_ACCOUNT_INVITATIONS = 10;

// null: refused. Stricter than the CHECK, so a write never fails on it.
export function storedInvitationEmail(raw: string): string | null {
  const email = raw.trim();
  if (!email.isWellFormed() || email.length > INVITATION_EMAIL_BYTES) {
    return null;
  }
  return ENCODER.encode(email).length <= INVITATION_EMAIL_BYTES && /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+$/u.test(email)
    ? email
    : null;
}

// ---- Status times (statuses.published_at, edited_at)
//
// No CHECK or trigger: adding one would rewrite every status row. Writers store storedTime's output, and every read
// that copies a time out takes statusPublishedSql or statusEditedSql.

// null outside the years 0 to 9999.
export function storedTime(ms: number): string | null {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const text = date.toISOString();
  return isIsoTime(text) ? text : null;
}

// A time in SQLite's formats with a nanosecond fraction and a zone offset takes 35 bytes.
const TIME_FORMAT_BYTES = 64;

// `column` must be a column, not an expression: octet_length is answered from the record header without loading the
// value (a test reads the bytecode), so a long imported value costs no more than a short one. The calendar date prefix
// is required because strftime reads a bare number as a Julian day. strftime applies a zone offset, rounds a longer
// fraction to milliseconds (never past .999), and its '+0 seconds' carries an hour of 24 into the next day.
function storedTimeOfSql(column: string): string {
  return `CASE WHEN octet_length(${column}) > ${TIME_FORMAT_BYTES} THEN NULL
	WHEN ${isoTimeAcceptedSql(column)} THEN ${column}
	WHEN instr(CAST(${column} AS BLOB), x'00') = 0 AND ${column} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*'
	THEN ${isoTimeSql(`strftime('${ISO_TIME_FORMAT}', ${column}, '+0 seconds')`)} END`;
}

// Falls back to created_at, as a remote writer stores a time it cannot read, then to the epoch, which no window counts
// as recent. Never NULL.
export function statusPublishedSql(s: string): string {
  return `coalesce(${storedTimeOfSql(`${s}.published_at`)}, ${storedTimeOfSql(`${s}.created_at`)},
	'1970-01-01T00:00:00.000Z')`;
}

// octet_length reads no value. Falls back to the publication time, so an edited status stays edited.
export function statusEditedSql(s: string): string {
  return `CASE WHEN octet_length(${s}.edited_at) IS NULL THEN NULL
	ELSE coalesce(${storedTimeOfSql(`${s}.edited_at`)}, ${statusPublishedSql(s)}) END`;
}

// ---- Account counts (accounts.followers_count, following_count, statuses_count)
//
// No CHECK or trigger: adding one would rewrite every account. Writers store storedCount's values
// (docs/threat-model.md, "account counts"), and every read that presents, ranks or sums a count takes
// presentedCountSql.

// 16 decimal digits, presented as at most 16 JSON bytes.
export const MAX_ACCOUNT_COUNT = Number.MAX_SAFE_INTEGER;

// Also a remote poll's tallies and voters.
export function storedCount(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : null;
}

// An imported TEXT, REAL or BLOB never leaves SQLite, whatever its size.
export function presentedCountSql(column: string): string {
  return `CASE WHEN typeof(${column}) = 'integer' AND ${column} BETWEEN 0 AND ${MAX_ACCOUNT_COUNT} THEN ${column}
		ELSE 0 END`;
}

// ---- Untrusted status counts: migration 0114_untrusted_counts (platform/untrusted-count.ts, domain/status-rows.ts)

// A remote status's likes and shares totalItems, clamped as Mastodon's StatusStat::MAX_UNTRUSTED_COUNT
// (status_stat.rb). NULL: none received.
export const MAX_UNTRUSTED_COUNT = 100_000_000;

export function untrustedCountPastBoundSql(column: string): string {
  return `CASE WHEN ${column} IS NULL THEN 0
	WHEN typeof(${column}) <> 'integer' THEN 1
	WHEN ${column} < 0 THEN 1
	WHEN ${column} > ${MAX_UNTRUSTED_COUNT} THEN 1
	ELSE 0 END`;
}

// untrustedCountPastBoundSql's rule.
export function withinUntrustedCount(value: unknown): value is number | null {
  return (
    value === null ||
    (Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_UNTRUSTED_COUNT)
  );
}

// ---- Remote media: migration 0077_remote_media

// MEDIA-7: the remote media cache (mechanism: domain/remote-media.ts, the only writer of the three tables).
// REMOTE_MEDIA_MAX_ATTEMPTS counts claims since the slot was enqueued or reset; REMOTE_MEDIA_DELETE_ATTEMPTS failed
// deletions of a doomed object (its backoff stops growing at a day well before).
export const REMOTE_MEDIA_KINDS = ["avatar", "header", "attachment", "thumbnail", "emoji"] as const;
export const REMOTE_MEDIA_CATEGORIES = ["image", "video", "audio"] as const;
// media-files.ts REMOTE_SERVED_TYPES keeps the same map.
export const REMOTE_MEDIA_TYPES = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "audio/mp4": "m4a",
  "audio/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/flac": "flac",
  "audio/wav": "wav",
} as const;
export const REMOTE_MEDIA_MAX_ATTEMPTS = 4;
export const REMOTE_MEDIA_DELETE_ATTEMPTS = 64;
export const REMOTE_MEDIA_HOSTS = 4;
export const REMOTE_MEDIA_HOSTS_BYTES = 2 + REMOTE_MEDIA_HOSTS * (LINK_DOMAIN_BYTES + 3);

export const REMOTE_MEDIA_OWNER_INDEX = "remote_media_owner";
export const REMOTE_MEDIA_EMOJI_INDEX = "remote_media_emoji";
export const REMOTE_MEDIA_DUE_INDEX = "remote_media_due";
export const REMOTE_MEDIA_EXPIRY_INDEX = "remote_media_expiry";
export const REMOTE_MEDIA_ACCOUNT_INDEX = "remote_media_account";
export const REMOTE_OBJECTS_SLOT_INDEX = "remote_media_objects_slot";
export const REMOTE_OBJECTS_DUE_INDEX = "remote_media_objects_due";
export const REMOTE_OBJECTS_RETRY_INDEX = "remote_media_objects_retry";
export const REMOTE_OBJECTS_RESERVED_INDEX = "remote_media_objects_reserved";
export const REMOTE_OBJECTS_STORED_INDEX = "remote_media_objects_stored";
export const REMOTE_OBJECTS_VALIDATION_INDEX = "remote_media_objects_validation";

const sqlList = (values: readonly string[]) => `(${values.map((value) => `'${value}'`).join(", ")})`;
const REMOTE_EXTENSIONS = [...new Set(Object.values(REMOTE_MEDIA_TYPES))];

function remoteExtensionPastSql(value: string): string {
  return `CASE WHEN ${value} IS NULL THEN 0
	WHEN typeof(${value}) <> 'text' THEN 1
	WHEN ${value} NOT IN ${sqlList(REMOTE_EXTENSIONS)} THEN 1
	ELSE 0 END`;
}

function remoteTypePastSql(value: string): string {
  return `CASE WHEN ${value} IS NULL THEN 0
	WHEN typeof(${value}) <> 'text' THEN 1
	WHEN ${value} NOT IN ${sqlList(Object.keys(REMOTE_MEDIA_TYPES))} THEN 1
	ELSE 0 END`;
}

// id is not judged: a BEFORE INSERT trigger reads the rowid as -1 before it is assigned.
export function remoteMediaSlotPastBoundSql(row: string): string {
  const c = (name: string) => `${row}.${name}`;
  return `CASE WHEN typeof(${c("kind")}) <> 'text' OR ${c("kind")} NOT IN ${sqlList(REMOTE_MEDIA_KINDS)} THEN 1
	WHEN ${c("owner_id")} IS NOT NULL AND ${snowflakePastSql(c("owner_id"))} THEN 1
	WHEN ${c("account_id")} IS NOT NULL AND ${snowflakePastSql(c("account_id"))} THEN 1
	WHEN ${c("domain")} IS NOT NULL AND ${linkDomainPastSql(c("domain"))} THEN 1
	WHEN ${cardUrlPastSql(c("url"), false)} THEN 1
	WHEN ${linkDomainPastSql(c("host"))} THEN 1
	WHEN typeof(${c("category")}) <> 'text' OR ${c("category")} NOT IN ${sqlList(REMOTE_MEDIA_CATEGORIES)} THEN 1
	${cardCountCase(c("lane"), false, 1)}
	${cardCountCase(c("generation"), false, SAFE_INTEGER_MAX)}
	${cardCountCase(c("due_at"), true, SAFE_INTEGER_MAX)}
	${cardCountCase(c("enqueued_at"), false, SAFE_INTEGER_MAX)}
	${cardCountCase(c("claim"), false, SAFE_INTEGER_MAX)}
	${cardCountCase(c("attempts"), false, REMOTE_MEDIA_MAX_ATTEMPTS)}
	WHEN ${cardImageTokenPastSql(c("token"))} THEN 1
	WHEN ${remoteExtensionPastSql(c("ext"))} THEN 1
	WHEN ${remoteExtensionPastSql(c("still_ext"))} THEN 1
	${cardCountCase(c("stored_at"), true, SAFE_INTEGER_MAX)}
	${cardCountCase(c("failed_at"), true, SAFE_INTEGER_MAX)}
	${cardCountCase(c("seen_at"), true, SAFE_INTEGER_MAX)}
	WHEN (${c("owner_id")} IS NULL) <> (${c("kind")} = 'emoji') THEN 1
	WHEN (${c("account_id")} IS NULL) <> (${c("kind")} = 'emoji') THEN 1
	WHEN (${c("domain")} IS NULL) = (${c("kind")} = 'emoji') THEN 1
	WHEN (${c("token")} IS NULL) <> (${c("ext")} IS NULL) OR (${c("token")} IS NULL) <> (${c("stored_at")} IS NULL) THEN 1
	WHEN ${c("token")} IS NOT NULL AND (${c("due_at")} IS NOT NULL OR ${c("failed_at")} IS NOT NULL) THEN 1
	WHEN ${c("still_ext")} IS NOT NULL AND ${c("token")} IS NULL THEN 1
	WHEN ${c("failed_at")} IS NOT NULL AND ${c("due_at")} IS NOT NULL THEN 1
	WHEN ${stillKeyPastSql(c("still_key"))} THEN 1
	WHEN ${blurhashPastBoundSql(c("still_blurhash"))} THEN 1
	WHEN ${c("still_key")} IS NOT NULL AND ${c("still_ext")} IS NULL THEN 1
	WHEN ${c("still_blurhash")} IS NOT NULL AND ${c("still_key")} IS NULL THEN 1
	ELSE 0 END`;
}

// A remote video still's attempt nonce, the hex of a UUID the Store draws. Its key's variant is `s` and the nonce
// (media-files.ts REMOTE_VARIANT).
export const STILL_ATTEMPT = /^[0-9a-f]{32}$/;

function stillAttemptPastSql(value: string): string {
  return `CASE WHEN ${value} IS NULL THEN 0
	WHEN typeof(${value}) <> 'text' THEN 1
	WHEN length(CAST(${value} AS BLOB)) <> 32 THEN 1
	WHEN instr(CAST(${value} AS BLOB), x'00') > 0 THEN 1
	WHEN ${value} GLOB '*[^0-9a-f]*' THEN 1
	ELSE 0 END`;
}

function stillKeyPastSql(value: string): string {
  return `CASE WHEN ${value} IS NULL THEN 0
	WHEN typeof(${value}) <> 'text' THEN 1
	WHEN length(CAST(${value} AS BLOB)) <> 33 THEN 1
	WHEN instr(CAST(${value} AS BLOB), x'00') > 0 THEN 1
	WHEN substr(${value}, 1, 1) <> 's' THEN 1
	WHEN substr(${value}, 2) GLOB '*[^0-9a-f]*' THEN 1
	ELSE 0 END`;
}

// Claims of one remote still between restores; STILL_CHARGE_MAX is av-bytes.ts STILL_OUTPUT_LIMIT.
export const STILL_CLAIMS = 3;
export const STILL_CHARGE_MAX = 2 * 1024 * 1024;

// Its invariants are the table's CHECKs.
export function remoteMediaStillPastBoundSql(row: string): string {
  const c = (name: string) => `${row}.${name}`;
  return `CASE WHEN ${c("token")} IS NULL OR ${cardImageTokenPastSql(c("token"))} THEN 1
	WHEN typeof(${c("state")}) <> 'text' OR ${c("state")} NOT IN ('queued', 'stored') THEN 1
	${cardCountCase(c("claims"), false, STILL_CLAIMS)}
	${cardCountCase(c("due_at"), true, SAFE_INTEGER_MAX)}
	${cardCountCase(c("claimed_at"), true, SAFE_INTEGER_MAX)}
	WHEN ${stillAttemptPastSql(c("attempt"))} THEN 1
	WHEN ${c("outcome")} IS NOT NULL AND (typeof(${c("outcome")}) <> 'text' OR ${c("outcome")} NOT IN ('retry', 'park')) THEN 1
	${cardCountCase(c("still_charge"), false, STILL_CHARGE_MAX)}
	ELSE 0 END`;
}

export function remoteHostsPastSql(value: string): string {
  return `CASE WHEN ${value} IS NULL THEN 0
	WHEN typeof(${value}) <> 'text' THEN 1
	WHEN length(CAST(${value} AS BLOB)) > ${REMOTE_MEDIA_HOSTS_BYTES} THEN 1
	WHEN instr(CAST(${value} AS BLOB), x'00') > 0 THEN 1
	WHEN NOT json_valid(${value}) OR json_type(${value}) <> 'array' THEN 1
	WHEN json_array_length(${value}) NOT BETWEEN 1 AND ${REMOTE_MEDIA_HOSTS} THEN 1
	WHEN EXISTS (SELECT 1 FROM json_each(${value}) h WHERE h.type <> 'text' OR ${linkDomainPastSql("h.value")}) THEN 1
	ELSE 0 END`;
}

export function remoteMediaObjectPastBoundSql(row: string): string {
  const c = (name: string) => `${row}.${name}`;
  return `CASE WHEN ${c("token")} IS NULL OR ${cardImageTokenPastSql(c("token"))} THEN 1
	WHEN ${c("slot_id")} IS NOT NULL AND (typeof(${c("slot_id")}) <> 'integer' OR ${c("slot_id")} NOT BETWEEN 1 AND ${SAFE_INTEGER_MAX}) THEN 1
	WHEN typeof(${c("state")}) <> 'text' OR ${c("state")} NOT IN ('reserved', 'stored', 'doomed') THEN 1
	${cardCountCase(c("charge"), false, SAFE_INTEGER_MAX)}
	WHEN typeof(${c("kind")}) <> 'text' OR ${c("kind")} NOT IN ${sqlList(REMOTE_MEDIA_KINDS)} THEN 1
	WHEN ${remoteTypePastSql(c("content_type"))} THEN 1
	WHEN ${remoteTypePastSql(c("still_type"))} THEN 1
	WHEN ${remoteHostsPastSql(c("hosts"))} THEN 1
	${cardCountCase(c("claimed_at"), false, SAFE_INTEGER_MAX)}
	${cardCountCase(c("stored_at"), true, SAFE_INTEGER_MAX)}
	${cardCountCase(c("due_at"), true, SAFE_INTEGER_MAX)}
	${cardCountCase(c("delete_attempts"), false, REMOTE_MEDIA_DELETE_ATTEMPTS)}
	WHEN (${c("state")} = 'doomed') <> (${c("due_at")} IS NOT NULL) THEN 1
	WHEN (${c("state")} = 'doomed') = (${c("slot_id")} IS NOT NULL) THEN 1
	WHEN ${c("state")} = 'stored' AND (${c("content_type")} IS NULL OR ${c("stored_at")} IS NULL) THEN 1
	WHEN ${c("state")} = 'reserved' AND (${c("content_type")} IS NOT NULL OR ${c("stored_at")} IS NOT NULL) THEN 1
	WHEN ${c("still_type")} IS NOT NULL AND ${c("content_type")} IS NULL THEN 1
	ELSE 0 END`;
}

export function remoteMediaUsagePastBoundSql(row: string): string {
  const c = (name: string) => `${row}.${name}`;
  return `CASE WHEN typeof(${c("id")}) <> 'integer' OR ${c("id")} <> 1 THEN 1
	${cardCountCase(c("bytes"), false, SAFE_INTEGER_MAX)}
	${cardCountCase(c("doomed"), false, SAFE_INTEGER_MAX)}
	${cardCountCase(c("pending"), false, SAFE_INTEGER_MAX)}
	WHEN ${c("doomed")} > ${c("bytes")} THEN 1
	ELSE 0 END`;
}

// ---- Annual reports: migration 0093_annual_reports (domain/annual-reports.ts)

// annual_reports: Mastodon's GeneratedAnnualReport of schema 2, its four sources as typed columns. A column's affinity
// converts a value losslessly before its CHECK runs (text '2026' or REAL 2026.0 into an INTEGER column, an integer into
// a TEXT one); what keeps another type is refused by the type term.
export const ANNUAL_REPORT_ARCHETYPES = ["lurker", "booster", "pollster", "replier", "oracle"] as const;
export type AnnualReportArchetype = (typeof ANNUAL_REPORT_ARCHETYPES)[number];
// GeneratedAnnualReport's year is any integer; Kopje stores the four-digit years.
export const ANNUAL_REPORT_YEARS = { min: 1, max: 9999 } as const;

// Written `(CASE ... ELSE 0 END) = 1`, so no value makes the CHECK NULL (SQLite accepts a NULL CHECK).
function reportCheck(name: string, when: readonly string[]): string {
  return `CONSTRAINT ${name} CHECK ((CASE\n      ${when.join("\n      ")}\n      ELSE 0 END) = 1)`;
}

function reportCountWhen(column: string, min: number): string[] {
  return [`WHEN typeof(${column}) <> 'integer' THEN 0`, `WHEN ${column} BETWEEN ${min} AND ${SAFE_INTEGER_MAX} THEN 1`];
}

// 0093 before its triggers; a test compares the file with it. `name`: domain/status-bounds.ts TAG_NAME_BYTES and
// MAX_TAG_LENGTH, which this module cannot import.
export function annualReportsMigrationSql(name: { bytes: number; length: number }): string {
  const archetypes = ANNUAL_REPORT_ARCHETYPES.map((a) => `'${a}'`).join(", ");
  const columns = [
    "account_id TEXT NOT NULL REFERENCES local_accounts (account_id) ON DELETE CASCADE",
    `year INTEGER NOT NULL ${reportCheck("annual_report_year", [
      "WHEN typeof(year) <> 'integer' THEN 0",
      `WHEN year BETWEEN ${ANNUAL_REPORT_YEARS.min} AND ${ANNUAL_REPORT_YEARS.max} THEN 1`,
    ])}`,
    `archetype TEXT NOT NULL ${reportCheck("annual_report_archetype", [
      "WHEN typeof(archetype) <> 'text' THEN 0",
      "WHEN length(CAST(archetype AS BLOB)) > 8 THEN 0",
      "WHEN instr(CAST(archetype AS BLOB), x'00') > 0 THEN 0",
      `WHEN archetype IN (${archetypes}) THEN 1`,
    ])}`,
    `statuses INTEGER NOT NULL ${reportCheck("annual_report_statuses", reportCountWhen("statuses", 0))}`,
    `followers INTEGER NOT NULL ${reportCheck("annual_report_followers", reportCountWhen("followers", 0))}`,
    `top_status_id TEXT ${reportCheck("annual_report_top_status_id", [
      "WHEN top_status_id IS NULL THEN 1",
      "WHEN typeof(top_status_id) <> 'text' THEN 0",
      "WHEN length(CAST(top_status_id AS BLOB)) <> 18 THEN 0",
      "WHEN instr(CAST(top_status_id AS BLOB), x'00') > 0 THEN 0",
      "WHEN top_status_id NOT GLOB '*[^0-9]*' THEN 1",
    ])}`,
    `top_hashtag TEXT ${reportCheck("annual_report_top_hashtag", [
      "WHEN top_hashtag IS NULL THEN 1",
      "WHEN typeof(top_hashtag) <> 'text' THEN 0",
      `WHEN length(CAST(top_hashtag AS BLOB)) NOT BETWEEN 1 AND ${name.bytes} THEN 0`,
      "WHEN instr(CAST(top_hashtag AS BLOB), x'00') > 0 THEN 0",
      `WHEN length(top_hashtag) <= ${name.length} THEN 1`,
    ])}`,
    `top_hashtag_uses INTEGER ${reportCheck("annual_report_top_hashtag_uses", [
      "WHEN top_hashtag_uses IS NULL THEN 1",
      ...reportCountWhen("top_hashtag_uses", 2),
    ])}`,
    `viewed_at TEXT ${reportCheck("annual_report_viewed_at", ["WHEN viewed_at IS NULL THEN 1", ...isoTimeWhen("viewed_at")])}`,
    `created_at TEXT NOT NULL ${reportCheck("annual_report_created_at", isoTimeWhen("created_at"))}`,
    reportCheck("annual_report_top_hashtag_pair", [
      "WHEN top_hashtag IS NULL AND top_hashtag_uses IS NULL THEN 1",
      "WHEN top_hashtag IS NOT NULL AND top_hashtag_uses IS NOT NULL THEN 1",
    ]),
    "PRIMARY KEY (account_id, year)",
  ];
  return `CREATE TABLE annual_reports (
  ${columns.join(",\n  ")}
) WITHOUT ROWID;

CREATE INDEX annual_reports_pending ON annual_reports (account_id, year) WHERE viewed_at IS NULL;

DELETE FROM instance_settings
WHERE name = 'wrapstodon' AND value IS NOT 'true' AND value IS NOT 'false';
`;
}

// ---- Collections: migration 0103_collections (domain/collections.ts)

// Mastodon's Collection and CollectionItem (FEP-7aa9); each column has a CHECK of its own, as reportCheck writes them.
// Collection::MAX_ITEMS: the live (pending and accepted) items of a collection, local or remote.
export const COLLECTION_MAX_ITEMS = 25;
// Any locality (trigger collections_per_account): local creation stops at COLLECTION_LIMIT (domain/collections.ts).
export const MAX_STORED_COLLECTIONS = 50;
// Live and retired (trigger collection_items_per_collection).
export const MAX_STORED_ITEMS = 50;
// Collection's validations, and a remote one's NAME_LENGTH_HARD_LIMIT and DESCRIPTION_LENGTH_HARD_LIMIT, in code
// points.
export const COLLECTION_NAME_LENGTH = { local: 40, remote: 256 } as const;
export const COLLECTION_DESCRIPTION_LENGTH = { local: 100, remote: 2048 } as const;
// A key of Mastodon's SUPPORTED_LOCALES (the longest is 7).
export const COLLECTION_LANGUAGE_BYTES = 16;
// As identity-bounds.ts ACTOR_URI_LIMIT.
export const COLLECTION_URI_BYTES = 2048;
export const COLLECTION_URL_BYTES = 2048;
export const COLLECTION_TOTAL_ITEMS_MAX = 2_147_483_647;
export const COLLECTION_POSITION_MAX = 2_147_483_647;
export const COLLECTION_CHECK_ATTEMPTS = 5;
// Mastodon's enum (collection_item.rb:24-26).
export const COLLECTION_ITEM_STATES = { pending: 0, accepted: 1, rejected: 2, revoked: 3 } as const;
export type CollectionItemState = keyof typeof COLLECTION_ITEM_STATES;
// status_collections, held by its triggers. MAX_TAG_LINK_CANDIDATES: a 500-character text holds no more URLs, each
// counted as 23.
export const MAX_TAGGED_COLLECTIONS = 4;
export const MAX_TAGGING_STATUSES = 100;
export const MAX_TAG_LINK_CANDIDATES = 20;
export const REPORT_COLLECTION_IDS = 50;
export const REPORT_COLLECTION_IDS_BYTES = 2 + REPORT_COLLECTION_IDS * (WARNING_STATUS_ID_BYTES + 3) - 1;

function snowflakeWhen(column: string): string[] {
  return [
    `WHEN typeof(${column}) <> 'text' THEN 0`,
    `WHEN length(CAST(${column} AS BLOB)) <> 18 THEN 0`,
    `WHEN instr(CAST(${column} AS BLOB), x'00') > 0 THEN 0`,
    `WHEN ${column} NOT GLOB '*[^0-9]*' THEN 1`,
  ];
}

// An identity Kopje stores as given.
function httpsUrlWhen(column: string, bytes: number): string[] {
  return [
    `WHEN typeof(${column}) <> 'text' THEN 0`,
    `WHEN length(CAST(${column} AS BLOB)) > ${bytes} THEN 0`,
    `WHEN instr(CAST(${column} AS BLOB), x'00') > 0 THEN 0`,
    `WHEN ${column} GLOB 'https://?*' AND ${column} NOT GLOB '*[^!-~]*' THEN 1`,
  ];
}

function textWhen(column: string, min: 0 | 1, length: string): string[] {
  return [
    `WHEN typeof(${column}) <> 'text' THEN 0`,
    `WHEN length(CAST(${column} AS BLOB)) > 4 * (${length}) THEN 0`,
    `WHEN instr(CAST(${column} AS BLOB), x'00') > 0 THEN 0`,
    `WHEN length(${column}) BETWEEN ${min} AND ${length} THEN 1`,
  ];
}

function integerWhen(column: string, min: number, max: number | string): string[] {
  return [`WHEN typeof(${column}) <> 'integer' THEN 0`, `WHEN ${column} BETWEEN ${min} AND ${max} THEN 1`];
}

const collectionCheck = reportCheck;

const byLocality = (local: number, remote: number) => `CASE WHEN local = 1 THEN ${local} ELSE ${remote} END`;

// The collections migration before its triggers; a test compares the file with it. `languages`:
// domain/trend-languages.ts TREND_LANGUAGES; `tag`: domain/status-bounds.ts TAG_NAME_BYTES and MAX_TAG_LENGTH, which
// this module cannot import.
export function collectionsMigrationSql(languages: readonly string[], tag: { bytes: number; length: number }): string {
  const quoted = languages.map((language) => `'${language}'`);
  const locales = Array.from({ length: Math.ceil(quoted.length / 16) }, (_, line) =>
    quoted.slice(line * 16, line * 16 + 16).join(", "),
  ).join(",\n        ");
  const optional = (column: string, when: string[]) => [`WHEN ${column} IS NULL THEN 1`, ...when];
  const remoteOnly = (column: string, when: string[]) => [
    `WHEN local = 1 THEN ${column} IS NULL`,
    `WHEN ${column} IS NULL THEN 1`,
    ...when,
  ];
  const collections = [
    `id TEXT NOT NULL PRIMARY KEY ${collectionCheck("collection_id", snowflakeWhen("id"))}`,
    "account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE",
    `local INTEGER NOT NULL ${collectionCheck("collection_local", integerWhen("local", 0, 1))}`,
    `name TEXT NOT NULL ${collectionCheck(
      "collection_name",
      textWhen("name", 1, byLocality(COLLECTION_NAME_LENGTH.local, COLLECTION_NAME_LENGTH.remote)),
    )}`,
    `description TEXT ${collectionCheck(
      "collection_description",
      optional(
        "description",
        textWhen(
          "description",
          0,
          byLocality(COLLECTION_DESCRIPTION_LENGTH.local, COLLECTION_DESCRIPTION_LENGTH.remote),
        ),
      ),
    )}`,
    `language TEXT ${collectionCheck(
      "collection_language",
      optional("language", [
        "WHEN typeof(language) <> 'text' THEN 0",
        `WHEN length(CAST(language AS BLOB)) > ${COLLECTION_LANGUAGE_BYTES} THEN 0`,
        "WHEN instr(CAST(language AS BLOB), x'00') > 0 THEN 0",
        `WHEN language IN (${locales}) THEN 1`,
      ]),
    )}`,
    `sensitive INTEGER NOT NULL ${collectionCheck("collection_sensitive", integerWhen("sensitive", 0, 1))}`,
    `discoverable INTEGER NOT NULL ${collectionCheck("collection_discoverable", integerWhen("discoverable", 0, 1))}`,
    `tag TEXT ${collectionCheck(
      "collection_tag",
      optional("tag", [
        "WHEN typeof(tag) <> 'text' THEN 0",
        `WHEN length(CAST(tag AS BLOB)) NOT BETWEEN 1 AND ${tag.bytes} THEN 0`,
        "WHEN instr(CAST(tag AS BLOB), x'00') > 0 THEN 0",
        `WHEN length(tag) <= ${tag.length} THEN 1`,
      ]),
    )}`,
    `uri TEXT ${collectionCheck("collection_uri", [
      "WHEN local = 1 THEN uri IS NULL",
      ...httpsUrlWhen("uri", COLLECTION_URI_BYTES),
    ])}`,
    `url TEXT ${collectionCheck("collection_url", remoteOnly("url", httpsUrlWhen("url", COLLECTION_URL_BYTES)))}`,
    `total_items INTEGER ${collectionCheck(
      "collection_total_items",
      remoteOnly("total_items", integerWhen("total_items", 0, COLLECTION_TOTAL_ITEMS_MAX)),
    )}`,
    `created_at TEXT NOT NULL ${collectionCheck("collection_created_at", isoTimeWhen("created_at"))}`,
    `updated_at TEXT NOT NULL ${collectionCheck("collection_updated_at", isoTimeWhen("updated_at"))}`,
  ];
  const itemUri = (column: string) =>
    `${column} TEXT ${collectionCheck(`collection_item_${column}`, optional(column, httpsUrlWhen(column, COLLECTION_URI_BYTES)))}`;
  const items = [
    `id TEXT NOT NULL PRIMARY KEY ${collectionCheck("collection_item_id", snowflakeWhen("id"))}`,
    "collection_id TEXT NOT NULL REFERENCES collections (id) ON DELETE CASCADE",
    "account_id TEXT REFERENCES accounts (id) ON DELETE CASCADE",
    `state INTEGER NOT NULL ${collectionCheck("collection_item_state", integerWhen("state", 0, 3))}`,
    `position INTEGER NOT NULL ${collectionCheck(
      "collection_item_position",
      integerWhen("position", 1, COLLECTION_POSITION_MAX),
    )}`,
    itemUri("uri"),
    itemUri("object_uri"),
    itemUri("activity_uri"),
    itemUri("candidate_approval_uri"),
    itemUri("approval_uri"),
    itemUri("retracted_approval_uri"),
    `check_due_at INTEGER ${collectionCheck(
      "collection_item_check_due_at",
      optional("check_due_at", integerWhen("check_due_at", 0, SAFE_INTEGER_MAX)),
    )}`,
    `check_attempts INTEGER NOT NULL DEFAULT 0 ${collectionCheck(
      "collection_item_check_attempts",
      integerWhen("check_attempts", 0, COLLECTION_CHECK_ATTEMPTS),
    )}`,
    `check_token TEXT ${collectionCheck(
      "collection_item_check_token",
      optional("check_token", [
        "WHEN typeof(check_token) <> 'text' THEN 0",
        "WHEN length(CAST(check_token AS BLOB)) <> 36 THEN 0",
        "WHEN instr(CAST(check_token AS BLOB), x'00') > 0 THEN 0",
        "WHEN check_token NOT GLOB '*[^0-9a-f-]*' THEN 1",
      ]),
    )}`,
    `answer_activity_id INTEGER ${collectionCheck(
      "collection_item_answer_activity_id",
      optional("answer_activity_id", integerWhen("answer_activity_id", 1, "9223372036854775807")),
    )}`,
    `created_at TEXT NOT NULL ${collectionCheck("collection_item_created_at", isoTimeWhen("created_at"))}`,
    `updated_at TEXT NOT NULL ${collectionCheck("collection_item_updated_at", isoTimeWhen("updated_at"))}`,
    collectionCheck("collection_item_member", ["WHEN account_id IS NOT NULL OR object_uri IS NOT NULL THEN 1"]),
    collectionCheck("collection_item_queued", [
      "WHEN check_due_at IS NULL OR candidate_approval_uri IS NOT NULL THEN 1",
    ]),
    collectionCheck("collection_item_claimed", ["WHEN check_token IS NULL OR check_due_at IS NOT NULL THEN 1"]),
    collectionCheck("collection_item_watched", [
      "WHEN answer_activity_id IS NULL THEN 1",
      "WHEN check_due_at IS NOT NULL AND check_token IS NULL THEN 1",
    ]),
    collectionCheck("collection_item_approved", ["WHEN approval_uri IS NULL OR account_id IS NOT NULL THEN 1"]),
    collectionCheck("collection_item_retracted", [
      "WHEN retracted_approval_uri IS NULL THEN 1",
      "WHEN state = 0 AND approval_uri IS NULL AND candidate_approval_uri IS NULL THEN 1",
    ]),
    collectionCheck("collection_item_accepted", ["WHEN state <> 1 OR account_id IS NOT NULL THEN 1"]),
  ];
  return `CREATE TABLE collections (
  ${collections.join(",\n  ")}
);

CREATE INDEX collections_account ON collections (account_id, created_at, id);
CREATE UNIQUE INDEX collections_uri ON collections (uri) WHERE uri IS NOT NULL;

CREATE TABLE collection_items (
  ${items.join(",\n  ")}
);

CREATE UNIQUE INDEX collection_items_member ON collection_items (collection_id, account_id) WHERE account_id IS NOT NULL;
CREATE INDEX collection_items_order ON collection_items (collection_id, position, id);
CREATE INDEX collection_items_account ON collection_items (account_id, id) WHERE account_id IS NOT NULL;
CREATE UNIQUE INDEX collection_items_uri ON collection_items (uri) WHERE uri IS NOT NULL;
CREATE UNIQUE INDEX collection_items_approval ON collection_items (account_id, approval_uri) WHERE approval_uri IS NOT NULL;
CREATE INDEX collection_items_activity ON collection_items (activity_uri) WHERE activity_uri IS NOT NULL;
CREATE INDEX collection_items_retired ON collection_items (updated_at, id) WHERE state IN (2, 3);
CREATE INDEX collection_items_check ON collection_items (check_due_at, id) WHERE check_due_at IS NOT NULL;

ALTER TABLE reports ADD COLUMN collection_ids TEXT;
`;
}

export function reportCollectionIdsPastBoundSql(column: string): string {
  return `CASE WHEN ${column} IS NULL THEN 0
	WHEN typeof(${column}) <> 'text' THEN 1
	WHEN length(CAST(${column} AS BLOB)) > ${REPORT_COLLECTION_IDS_BYTES} THEN 1
	WHEN instr(CAST(${column} AS BLOB), x'00') > 0 THEN 1
	WHEN NOT json_valid(${column}) THEN 1
	WHEN json_type(${column}) <> 'array' THEN 1
	WHEN json_array_length(${column}) > ${REPORT_COLLECTION_IDS} THEN 1
	WHEN EXISTS (SELECT 1 FROM json_each(${column}) e WHERE e.type <> 'text'
		OR length(CAST(e.value AS BLOB)) <> ${WARNING_STATUS_ID_BYTES} OR instr(CAST(e.value AS BLOB), x'00') > 0
		OR e.value GLOB '*[^0-9]*') THEN 1
	ELSE 0 END`;
}

// The JS twin of reportCollectionIdsPastBoundSql; never throws on a restored report.
export function reportCollectionIdsOf(raw: string | null): string[] {
  if (raw === null || raw.length > REPORT_COLLECTION_IDS_BYTES || raw.includes("\u0000")) {
    return [];
  }
  if (ENCODER.encode(raw).length > REPORT_COLLECTION_IDS_BYTES) {
    return [];
  }
  let ids: unknown;
  try {
    ids = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(ids) || ids.length > REPORT_COLLECTION_IDS) {
    return [];
  }
  return ids.every((id): id is string => typeof id === "string" && WARNING_STATUS_ID.test(id)) ? ids : [];
}

// ---- Collection notifications: migration 0107_collection_notifications (domain/notifications.ts)

// Shared by the triggers (over NEW) and notify's insert (over its parameters).
export function notificationCollectionKeysPastBoundSql(type: string, item: string, collection: string): string {
  const malformed = (id: string) => `WHEN ${id} IS NOT NULL AND (typeof(${id}) <> 'text'
		OR length(CAST(${id} AS BLOB)) <> 18 OR instr(CAST(${id} AS BLOB), x'00') > 0 OR ${id} GLOB '*[^0-9]*') THEN 1`;
  return `CASE ${malformed(item)}
	${malformed(collection)}
	WHEN ${type} = 'added_to_collection' THEN ${item} IS NULL OR ${collection} IS NOT NULL
	WHEN ${type} = 'collection_update' THEN ${collection} IS NULL OR ${item} IS NOT NULL
	ELSE ${item} IS NOT NULL OR ${collection} IS NOT NULL END`;
}

// ---- Delivery hosts: migration 0112_delivery_hosts (domain/delivery-hosts.ts, RES-4)

// RFC 1035 §2.3.4; domain-name.ts DNS_NAME_OCTETS, restated as this module imports nothing.
export const DELIVERY_HOST_BYTES = 253;

// A longer lane is outside the drain's index deliveries_host_drain (RES-5).
export const LANE_BYTES = 8 + DELIVERY_HOST_BYTES + 1 + 1 + 5;

// For every writer and an import (trigger delivery_hosts_cap).
export const MAX_DELIVERY_HOSTS = 10_000;

// RES-4: for every writer (notifications.ts queuePushes) and an import (store-import.ts pushBacklogProblem).
export const MAX_PUSH_BACKLOG = 1000;

// GLOB reads a byte past ASCII as a character outside the class, so every stored host is ASCII and compares byte for
// byte. The CHECK delivery_hosts_host; withinDeliveryHostBound is its JS twin.
export function deliveryHostSql(column: string): string {
  return `(typeof(${column}) = 'text' AND length(CAST(${column} AS BLOB)) BETWEEN 3 AND ${DELIVERY_HOST_BYTES}
	AND instr(CAST(${column} AS BLOB), x'00') = 0 AND ${column} NOT GLOB '*[^-.0-9a-z]*' AND ${column} GLOB '?*.?*'
	AND ${column} NOT GLOB '[.-]*' AND ${column} NOT GLOB '*[.-]' AND instr(${column}, '..') = 0
	AND instr(${column}, '.-') = 0 AND instr(${column}, '-.') = 0)`;
}

// A request that names a stored host (the listing's cursor, a restart) is read by it and used as given, so every host
// the listing answers is accepted back.
export function withinDeliveryHostBound(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[-.0-9a-z]+$/.test(value) &&
    value.length >= 3 &&
    value.length <= DELIVERY_HOST_BYTES &&
    value.includes(".") &&
    !/^[.-]|[.-]$/.test(value) &&
    !value.includes("..") &&
    !value.includes(".-") &&
    !value.includes("-.")
  );
}

// The host a stored lane delivers to, as domain-name.ts hostDomain's comparison key (trailing dots dropped); NULL for
// anything else (an IP literal, upper case, a path). Each test runs inside the CASE after the ones before it hold, so
// it reads any stored value. The index deliveries_host_drain is on this exact text, so the drain's reads and the
// cursor's CHECK must use it unchanged; laneHostOf is its JS twin.
export function laneHostSql(lane: string): string {
  const rest = `substr(${lane}, 9)`;
  const colon = `instr(${rest}, ':')`;
  const port = `substr(${rest}, ${colon} + 1)`;
  const host = `CASE WHEN ${colon} = 0 THEN ${rest} ELSE substr(${rest}, 1, ${colon} - 1) END`;
  return `(CASE WHEN typeof(${lane}) = 'text' AND length(CAST(${lane} AS BLOB)) <= ${LANE_BYTES}
	AND instr(CAST(${lane} AS BLOB), x'00') = 0 AND substr(${lane}, 1, 8) = 'https://'
	AND ${rest} NOT GLOB '*[^-.0-9a-z:]*'
	AND (${colon} = 0
		OR (${port} GLOB '[1-9]*'
			AND ${port} NOT GLOB '*[^0-9]*'
			AND length(${port}) <= 5))
	THEN rtrim(${host}, '.') END)`;
}

// A lane is at most LANE_BYTES, so the trailing dots' regex reads a bounded run.
export function laneHostOf(lane: unknown): string | null {
  if (
    typeof lane !== "string" ||
    ENCODER.encode(lane).length > LANE_BYTES ||
    lane.includes("\u0000") ||
    !lane.startsWith("https://")
  ) {
    return null;
  }
  const rest = lane.slice(8);
  if (!/^[-.0-9a-z:]*$/.test(rest)) {
    return null;
  }
  const colon = rest.indexOf(":");
  if (colon >= 0 && !/^[1-9][0-9]{0,4}$/.test(rest.slice(colon + 1))) {
    return null;
  }
  return (colon < 0 ? rest : rest.slice(0, colon)).replace(/\.+$/, "");
}

// '' is the drain's entry. The CHECK delivery_hosts_drain_cursor.
export function drainCursorSql(host: string, lane: string): string {
  return `(${lane} = '' OR coalesce(${laneHostSql(lane)} = ${host}, 0))`;
}

// ---- Feature policies: migration 0115_feature_policies (domain/remote-actors.ts storeActor)

// A remote account's FEP-7aa9 canFeature as Mastodon's Account#feature_approval_policy stores it (InteractionPolicy's
// bitmap: the automatic half in the high 16 bits); 0 for every local account (whose policy is read from its settings)
// and for a remote one that states none.
export const FEATURE_POLICY_MAX = 0xffff_ffff;

export function featurePolicyPastBoundSql(row: string): string {
  const column = `${row}.feature_policy`;
  return `CASE WHEN typeof(${column}) <> 'integer' THEN 1
	WHEN ${column} NOT BETWEEN 0 AND ${FEATURE_POLICY_MAX} THEN 1
	WHEN ${column} <> 0 AND ${row}.domain IS NULL THEN 1
	ELSE 0 END`;
}

// ---- Media focus: media_attachments.focus_given (domain/media.ts, domain/statuses.ts, domain/remote-statuses.ts)

// Its range only, not its agreement with focus_x and focus_y. 0: none given, or the row predates the column, whose
// point then decides (status-rows.ts focusShownSql).
export function focusGivenPastBoundSql(column: string): string {
  return `CASE WHEN typeof(${column}) <> 'integer' THEN 1
	WHEN ${column} NOT IN (0, 1) THEN 1
	ELSE 0 END`;
}

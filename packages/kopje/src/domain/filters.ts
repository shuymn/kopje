import { selectSql } from "../db/columns";
import { FILTER_STATUSES_ID_INDEX } from "../db/indexes";
import type { Db } from "../db/sql";
import { railsBlank } from "../platform/rails-blank";
import { railsBoolean } from "../platform/rails-boolean";
import { rubyToI } from "../platform/ruby-to-i";
import { rubyStrip } from "../platform/strip";
import { resolveApiId } from "./accounts";
import { canView, type ViewerContext } from "./audience";
import { userReadOperation, userWriteOperation } from "./auth";
import { allocateLocalId } from "./ids";
import { FILTER_MATCH_COLUMNS } from "./status-rows";

// Filters (Mastodon 4.5's CustomFilter, CustomFilterKeyword and CustomFilterStatus, and the v1 layer over them). Not a
// visibility rule: as Mastodon's StatusRelationshipsPresenter, every active filter matching a status is reported in its
// `filtered`, whatever its context and action, and the client decides.

// CustomFilter::VALID_CONTEXTS, CustomFilter's action enum, TITLE_LENGTH_LIMIT and
// CustomFilterKeyword::KEYWORD_LENGTH_LIMIT.
const FILTER_CONTEXTS = ["home", "notifications", "public", "thread", "account"] as const;
const FILTER_ACTIONS = ["warn", "hide", "blur"] as const;
type FilterAction = (typeof FILTER_ACTIONS)[number];
export const MAX_FILTER_TITLE = 256;
export const MAX_FILTER_KEYWORD = 512;

// Kopje's caps, where Mastodon has none: every presentation matches each status against every keyword (RES-1, RES-3,
// RES-7).
export const MAX_FILTERS = 50;
export const MAX_FILTER_KEYWORDS = 20;
const MAX_FILTER_STATUSES = 200;

export type FilterKeyword = { id: string; keyword: string; whole_word: boolean };
export type FilterStatus = { id: string; status_id: string };

export type Filter = {
  id: string;
  title: string;
  context: string[];
  expires_at: string | null;
  filter_action: FilterAction;
  keywords?: FilterKeyword[];
  statuses?: FilterStatus[];
};

export type FilterV1 = {
  id: string;
  phrase: string;
  context: string[];
  whole_word: boolean;
  expires_at: string | null;
  irreversible: boolean;
};

export type FilterResult = { filter: Filter; keyword_matches: string[] | null; status_matches: string[] | null };

type FilterRow = { id: string; title: string; context: string; action: FilterAction; expires_at: string | null };
type KeywordRow = { id: string; filter_id: string; keyword: string; whole_word: number };
type StatusRow = { id: string; filter_id: string; status_id: string };

const FILTER_COLUMNS = "f.id, f.title, f.context, f.action, f.expires_at";
const KEYWORD_COLUMNS = "k.id, k.filter_id, k.keyword, k.whole_word";

function presentFilter(row: FilterRow): Filter {
  return {
    id: row.id,
    title: row.title,
    context: JSON.parse(row.context) as string[],
    expires_at: row.expires_at,
    filter_action: row.action,
  };
}

function presentKeyword(row: KeywordRow): FilterKeyword {
  return { id: row.id, keyword: row.keyword, whole_word: row.whole_word === 1 };
}

function presentFilterStatus(row: StatusRow): FilterStatus {
  return { id: row.id, status_id: row.status_id };
}

function presentV1(filter: FilterRow, keyword: KeywordRow): FilterV1 {
  return {
    id: keyword.id,
    phrase: keyword.keyword,
    context: JSON.parse(filter.context) as string[],
    whole_word: keyword.whole_word === 1,
    expires_at: filter.expires_at,
    irreversible: filter.action === "hide",
  };
}

function ownFilter(db: Db, ownerId: string, id: string): FilterRow | undefined {
  return db.first<FilterRow>(
    `SELECT ${FILTER_COLUMNS} FROM filters f WHERE f.id = ? AND f.account_id = ?`,
    id,
    ownerId,
  );
}

function ownKeyword(db: Db, ownerId: string, id: string): { filter: FilterRow; keyword: KeywordRow } | undefined {
  const keyword = db.first<KeywordRow>(`SELECT ${KEYWORD_COLUMNS} FROM filter_keywords k WHERE k.id = ?`, id);
  const filter = keyword === undefined ? undefined : ownFilter(db, ownerId, keyword.filter_id);
  return keyword === undefined || filter === undefined ? undefined : { filter, keyword };
}

// Sought through the filter's index from the ids, never scanned with the other accounts' rules (RES-7).
function keywordsOf(db: Db, filterIds: readonly string[]): KeywordRow[] {
  return db.all<KeywordRow>(
    `SELECT ${KEYWORD_COLUMNS} FROM json_each(?1) j
		CROSS JOIN filter_keywords k INDEXED BY filter_keywords_filter ON k.filter_id = j.value
		ORDER BY j.key, k.id`,
    JSON.stringify(filterIds),
  );
}

function statusesOf(db: Db, filterIds: readonly string[]): StatusRow[] {
  return db.all<StatusRow>(
    `SELECT fs.id, fs.filter_id, fs.status_id FROM json_each(?1) j
		CROSS JOIN filter_statuses fs INDEXED BY filter_statuses_pair ON fs.filter_id = j.value
		ORDER BY j.key, fs.id`,
    JSON.stringify(filterIds),
  );
}

function ownFilters(db: Db, ownerId: string): FilterRow[] {
  return db.all<FilterRow>(`SELECT ${FILTER_COLUMNS} FROM filters f WHERE f.account_id = ? ORDER BY f.id`, ownerId);
}

function withRules(db: Db, rows: FilterRow[]): Filter[] {
  const ids = rows.map((row) => row.id);
  const keywords = keywordsOf(db, ids);
  const statuses = statusesOf(db, ids);
  return rows.map((row) => ({
    ...presentFilter(row),
    keywords: keywords.filter((k) => k.filter_id === row.id).map(presentKeyword),
    statuses: statuses.filter((s) => s.filter_id === row.id).map(presentFilterStatus),
  }));
}

// Rails' blank? of a parameter.
function blank(text: string | undefined): boolean {
  return text === undefined || railsBlank(text);
}

// Ruby counts characters (code points), not UTF-16 units.
function characters(text: string): number {
  return [...text].length;
}

// CustomFilter's context normalization (`map(&:strip).filter_map(&:presence)`), each repeat kept once where Mastodon
// keeps them all.
function normalizeContext(context: readonly string[]): string[] {
  return [...new Set(context.map(rubyStrip).filter((c) => !railsBlank(c)))];
}

// Expireable#expires_in=: a blank interval (Rails' blank?, U+0085 among its spaces and U+FEFF not) is no expiry;
// anything else is Ruby's to_i in seconds from now. Undefined for a time beyond what a Date holds.
function expiresAt(expiresIn: string, now: string): string | null | undefined {
  if (railsBlank(expiresIn)) {
    return null;
  }
  const seconds = rubyToI(expiresIn);
  const at = new Date(Date.parse(now) + seconds * 1000);
  return Number.isNaN(at.getTime()) || at.getUTCFullYear() > 9999 ? undefined : at.toISOString();
}

const INVALID_DATE = "Invalid date supplied";

type FilterError =
  | { status: "not_found" }
  | { status: "invalid"; errors: string[] }
  | { status: "refused"; error: string };

export type FilterOutcome<T> = { status: "ok"; value: T } | FilterError;

export type FilterChanges = {
  title?: string | undefined;
  context?: string[] | undefined;
  filterAction?: string | undefined;
  expiresIn?: string | undefined;
};

export type KeywordAttributes = {
  id?: string | undefined;
  keyword?: string | undefined;
  wholeWord?: string | undefined;
  destroy?: string | undefined;
};

// Validation errors in Mastodon's order: the action enum, the nested keywords' (accepts_nested_attributes_for is
// declared there), then title and context presence, title length, the contexts.
type FilterState = { title: string; context: string[]; action: FilterAction; expiresAt: string | null };

function filterState(
  current: FilterState,
  changes: FilterChanges,
  now: string,
): { state: FilterState; errors: string[] } | { refused: string } {
  const errors: string[] = [];
  let action = current.action;
  if (changes.filterAction !== undefined) {
    if ((FILTER_ACTIONS as readonly string[]).includes(changes.filterAction)) {
      action = changes.filterAction as FilterAction;
    } else {
      errors.push("Action is not included in the list");
    }
  }
  let expires = current.expiresAt;
  if (changes.expiresIn !== undefined) {
    const at = expiresAt(changes.expiresIn, now);
    if (at === undefined) {
      return { refused: INVALID_DATE };
    }
    expires = at;
  }
  const title = changes.title ?? current.title;
  const context = changes.context === undefined ? current.context : normalizeContext(changes.context);
  return { state: { title, context, action, expiresAt: expires }, errors };
}

function stateErrors(state: FilterState): string[] {
  const errors: string[] = [];
  if (blank(state.title)) {
    errors.push("Title can't be blank");
  }
  if (state.context.length === 0) {
    errors.push("Context can't be blank");
  }
  if (characters(state.title) > MAX_FILTER_TITLE) {
    errors.push(`Title is too long (maximum is ${MAX_FILTER_TITLE} characters)`);
  }
  if (state.context.length === 0 || state.context.some((c) => !(FILTER_CONTEXTS as readonly string[]).includes(c))) {
    errors.push("Context None or invalid context supplied");
  }
  return errors;
}

function keywordErrors(keyword: string, prefix: string): string[] {
  const errors: string[] = [];
  if (blank(keyword)) {
    errors.push(`${prefix} can't be blank`);
  }
  if (characters(keyword) > MAX_FILTER_KEYWORD) {
    errors.push(`${prefix} is too long (maximum is ${MAX_FILTER_KEYWORD} characters)`);
  }
  return errors;
}

const TOO_MANY_FILTERS = "You have reached the maximum number of filters";
const TOO_MANY_KEYWORDS = "You have reached the maximum number of keywords for this filter";
const TOO_MANY_STATUSES = "You have reached the maximum number of statuses for this filter";

function filterCount(db: Db, ownerId: string): number {
  return db.first<{ n: number }>("SELECT count(*) AS n FROM filters WHERE account_id = ?", ownerId)?.n ?? 0;
}

function keywordCount(db: Db, filterId: string): number {
  return db.first<{ n: number }>("SELECT count(*) AS n FROM filter_keywords WHERE filter_id = ?", filterId)?.n ?? 0;
}

// keywords_attributes (accepts_nested_attributes_for, reject_if: :all_blank, allow_destroy): an entry without an id
// adds a keyword unless all blank or _destroy; an id the filter does not have is not found.
type KeywordPlan = {
  add: { keyword: string; wholeWord: boolean }[];
  change: { id: string; keyword: string; wholeWord: boolean }[];
  remove: string[];
};

function planKeywords(
  existing: readonly KeywordRow[],
  attributes: readonly KeywordAttributes[],
): { plan: KeywordPlan; errors: string[] } | null {
  const plan: KeywordPlan = { add: [], change: [], remove: [] };
  const errors: string[] = [];
  const byId = new Map(existing.map((k) => [k.id, k]));
  // Merged by id in input order, as Rails assigns each to the same record: a later field wins, and _destroy stays set.
  const merged = new Map<string, { keyword?: string | undefined; wholeWord?: string | undefined; destroy: boolean }>();
  for (const entry of attributes) {
    const destroy = railsBoolean(entry.destroy) === true;
    if (blank(entry.id)) {
      const allBlank = blank(entry.keyword) && blank(entry.wholeWord);
      if (destroy || allBlank) {
        continue;
      }
      const keyword = entry.keyword ?? "";
      errors.push(...keywordErrors(keyword, "Keywords keyword"));
      plan.add.push({ keyword, wholeWord: railsBoolean(entry.wholeWord) ?? true });
      continue;
    }
    const row = byId.get(entry.id ?? "");
    if (row === undefined) {
      return null;
    }
    const changes = merged.get(row.id) ?? { destroy: false };
    merged.set(row.id, {
      keyword: entry.keyword ?? changes.keyword,
      wholeWord: entry.wholeWord ?? changes.wholeWord,
      destroy: changes.destroy || destroy,
    });
  }
  for (const [id, changes] of merged) {
    const row = byId.get(id)!;
    if (changes.destroy) {
      plan.remove.push(id);
      continue;
    }
    const keyword = changes.keyword ?? row.keyword;
    errors.push(...keywordErrors(keyword, "Keywords keyword"));
    plan.change.push({ id, keyword, wholeWord: railsBoolean(changes.wholeWord) ?? row.whole_word === 1 });
  }
  const kept = existing.length - plan.remove.length + plan.add.length;
  if (plan.add.length > 0 && kept > MAX_FILTER_KEYWORDS) {
    errors.push(TOO_MANY_KEYWORDS);
  }
  return { plan, errors };
}

function applyKeywords(db: Db, filterId: string, plan: KeywordPlan, now: string): void {
  for (const id of plan.remove) {
    db.run("DELETE FROM filter_keywords WHERE id = ? AND filter_id = ?", id, filterId);
  }
  for (const change of plan.change) {
    db.run(
      "UPDATE filter_keywords SET keyword = ?, whole_word = ? WHERE id = ? AND filter_id = ?",
      change.keyword,
      change.wholeWord ? 1 : 0,
      change.id,
      filterId,
    );
  }
  for (const add of plan.add) {
    insertKeyword(db, filterId, add.keyword, add.wholeWord, now);
  }
}

function updateKeyword(db: Db, id: string, keyword: string, wholeWord: boolean): void {
  db.run("UPDATE filter_keywords SET keyword = ?, whole_word = ? WHERE id = ?", keyword, wholeWord ? 1 : 0, id);
}

function insertKeyword(db: Db, filterId: string, keyword: string, wholeWord: boolean, now: string): KeywordRow {
  const row = db.first<KeywordRow>(
    `INSERT INTO filter_keywords (id, filter_id, keyword, whole_word, created_at) VALUES (?, ?, ?, ?, ?)
		RETURNING id, filter_id, keyword, whole_word`,
    allocateLocalId(db, Date.parse(now)),
    filterId,
    keyword,
    wholeWord ? 1 : 0,
    now,
  );
  if (row === undefined) {
    throw new Error("the filter keyword was not written");
  }
  return row;
}

function insertFilter(db: Db, ownerId: string, state: FilterState, now: string): FilterRow {
  const row = db.first<FilterRow>(
    `INSERT INTO filters (id, account_id, title, context, action, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
		RETURNING id, title, context, action, expires_at`,
    allocateLocalId(db, Date.parse(now)),
    ownerId,
    state.title,
    JSON.stringify(state.context),
    state.action,
    state.expiresAt,
    now,
  );
  if (row === undefined) {
    throw new Error("the filter was not written");
  }
  return row;
}

function updateFilterRow(db: Db, id: string, state: FilterState): void {
  db.run(
    "UPDATE filters SET title = ?, context = ?, action = ?, expires_at = ? WHERE id = ?",
    state.title,
    JSON.stringify(state.context),
    state.action,
    state.expiresAt,
    id,
  );
}

function stateOf(row: FilterRow): FilterState {
  return {
    title: row.title,
    context: JSON.parse(row.context) as string[],
    action: row.action,
    expiresAt: row.expires_at,
  };
}

const NEW_FILTER: FilterState = { title: "", context: [], action: "warn", expiresAt: null };

export const listFilters = userReadOperation<object, Filter[]>((db, _input, { accountId }) =>
  withRules(db, ownFilters(db, accountId)),
);

export const getFilter = userReadOperation<{ id: string }, Filter | null>((db, { id }, { accountId }) => {
  const row = ownFilter(db, accountId, id);
  return row === undefined ? null : (withRules(db, [row])[0] ?? null);
});

export type FilterInput = FilterChanges & { keywords: KeywordAttributes[] };

export const createFilter = userWriteOperation<FilterInput, FilterOutcome<Filter>>(
  (db, input, _viewer, { accountId, now }) => {
    const next = filterState(NEW_FILTER, input, now);
    if ("refused" in next) {
      return { status: "refused", error: next.refused };
    }
    const keywords = planKeywords([], input.keywords);
    if (keywords === null) {
      return { status: "not_found" };
    }
    const errors = [...next.errors, ...keywords.errors, ...stateErrors(next.state)];
    if (filterCount(db, accountId) >= MAX_FILTERS) {
      errors.push(TOO_MANY_FILTERS);
    }
    if (errors.length > 0) {
      return { status: "invalid", errors };
    }
    const row = insertFilter(db, accountId, next.state, now);
    applyKeywords(db, row.id, keywords.plan, now);
    return { status: "ok", value: withRules(db, [row])[0]! };
  },
);

export const updateFilter = userWriteOperation<FilterInput & { id: string }, FilterOutcome<Filter>>(
  (db, input, _viewer, { accountId, now }) => {
    const row = ownFilter(db, accountId, input.id);
    if (row === undefined) {
      return { status: "not_found" };
    }
    const next = filterState(stateOf(row), input, now);
    if ("refused" in next) {
      return { status: "refused", error: next.refused };
    }
    const keywords = planKeywords(keywordsOf(db, [row.id]), input.keywords);
    if (keywords === null) {
      return { status: "not_found" };
    }
    const errors = [...next.errors, ...keywords.errors, ...stateErrors(next.state)];
    if (errors.length > 0) {
      return { status: "invalid", errors };
    }
    updateFilterRow(db, row.id, next.state);
    applyKeywords(db, row.id, keywords.plan, now);
    return { status: "ok", value: withRules(db, [ownFilter(db, accountId, row.id)!])[0]! };
  },
);

export const deleteFilter = userWriteOperation<{ id: string }, boolean>(
  (db, { id }, { accountId }) => db.run("DELETE FROM filters WHERE id = ? AND account_id = ?", id, accountId) > 0,
);

export const listFilterKeywords = userReadOperation<{ filterId: string }, FilterKeyword[] | null>(
  (db, { filterId }, { accountId }) => {
    const filter = ownFilter(db, accountId, filterId);
    return filter === undefined ? null : keywordsOf(db, [filter.id]).map(presentKeyword);
  },
);

export type KeywordChanges = { keyword?: string | undefined; wholeWord?: string | undefined };

export const createFilterKeyword = userWriteOperation<
  KeywordChanges & { filterId: string },
  FilterOutcome<FilterKeyword>
>((db, input, _viewer, { accountId, now }) => {
  const filter = ownFilter(db, accountId, input.filterId);
  if (filter === undefined) {
    return { status: "not_found" };
  }
  const keyword = input.keyword ?? "";
  const errors = keywordErrors(keyword, "Keyword");
  if (keywordCount(db, filter.id) >= MAX_FILTER_KEYWORDS) {
    errors.push(TOO_MANY_KEYWORDS);
  }
  if (errors.length > 0) {
    return { status: "invalid", errors };
  }
  const row = insertKeyword(db, filter.id, keyword, railsBoolean(input.wholeWord) ?? true, now);
  return { status: "ok", value: presentKeyword(row) };
});

export const getFilterKeyword = userReadOperation<{ id: string }, FilterKeyword | null>((db, { id }, { accountId }) => {
  const own = ownKeyword(db, accountId, id);
  return own === undefined ? null : presentKeyword(own.keyword);
});

export const updateFilterKeyword = userWriteOperation<KeywordChanges & { id: string }, FilterOutcome<FilterKeyword>>(
  (db, input, { accountId }) => {
    const own = ownKeyword(db, accountId, input.id);
    if (own === undefined) {
      return { status: "not_found" };
    }
    const keyword = input.keyword ?? own.keyword.keyword;
    const errors = keywordErrors(keyword, "Keyword");
    if (errors.length > 0) {
      return { status: "invalid", errors };
    }
    const wholeWord = railsBoolean(input.wholeWord) ?? own.keyword.whole_word === 1;
    updateKeyword(db, own.keyword.id, keyword, wholeWord);
    return { status: "ok", value: { id: own.keyword.id, keyword, whole_word: wholeWord } };
  },
);

export const deleteFilterKeyword = userWriteOperation<{ id: string }, boolean>((db, { id }, { accountId }) => {
  const own = ownKeyword(db, accountId, id);
  return own !== undefined && db.run("DELETE FROM filter_keywords WHERE id = ?", own.keyword.id) > 0;
});

// Whether or not the viewer may still see the status, as REST::FilterStatusSerializer.
export const listFilterStatuses = userReadOperation<{ filterId: string }, FilterStatus[] | null>(
  (db, { filterId }, { accountId }) => {
    const filter = ownFilter(db, accountId, filterId);
    return filter === undefined ? null : statusesOf(db, [filter.id]).map(presentFilterStatus);
  },
);

// A status the viewer may not see is refused as a missing one ("Status must exist"), so the two cannot be told apart;
// Mastodon answers "Status is invalid" for the first.
export const createFilterStatus = userWriteOperation<
  { filterId: string; statusId?: string | undefined },
  FilterOutcome<FilterStatus>
>((db, input, _viewer, { accountId, now }) => {
  const filter = ownFilter(db, accountId, input.filterId);
  if (filter === undefined) {
    return { status: "not_found" };
  }
  const statusId = blank(input.statusId) ? null : resolveApiId(db, "statuses", input.statusId ?? "");
  if (statusId === null || !canView(db, accountId, statusId)) {
    return { status: "invalid", errors: ["Status must exist"] };
  }
  const errors: string[] = [];
  if (db.first("SELECT 1 AS x FROM filter_statuses WHERE filter_id = ? AND status_id = ?", filter.id, statusId)) {
    errors.push("Status has already been taken");
  }
  const count =
    db.first<{ n: number }>("SELECT count(*) AS n FROM filter_statuses WHERE filter_id = ?", filter.id)?.n ?? 0;
  if (count >= MAX_FILTER_STATUSES) {
    errors.push(TOO_MANY_STATUSES);
  }
  if (errors.length > 0) {
    return { status: "invalid", errors };
  }
  const row = db.first<StatusRow>(
    `INSERT INTO filter_statuses (id, filter_id, status_id, created_at) VALUES (?, ?, ?, ?)
			RETURNING id, filter_id, status_id`,
    allocateLocalId(db, Date.parse(now)),
    filter.id,
    statusId,
    now,
  );
  if (row === undefined) {
    throw new Error("the filter status was not written");
  }
  return { status: "ok", value: presentFilterStatus(row) };
});

// Pinned to the owner's (account_id, id) index: stale statistics would drive a scan of every filter status (RES-7).
function ownFilterStatus(db: Db, ownerId: string, id: string): StatusRow | undefined {
  return db.first<StatusRow>(
    `SELECT fs.id, fs.filter_id, fs.status_id FROM filter_statuses fs INDEXED BY ${FILTER_STATUSES_ID_INDEX}
			CROSS JOIN filters f INDEXED BY filters_account ON f.id = fs.filter_id
		WHERE fs.id = ? AND f.account_id = ?`,
    id,
    ownerId,
  );
}

export const getFilterStatus = userReadOperation<{ id: string }, FilterStatus | null>((db, { id }, { accountId }) => {
  const row = ownFilterStatus(db, accountId, id);
  return row === undefined ? null : presentFilterStatus(row);
});

export const deleteFilterStatus = userWriteOperation<{ id: string }, boolean>((db, { id }, { accountId }) => {
  const row = ownFilterStatus(db, accountId, id);
  return row !== undefined && db.run("DELETE FROM filter_statuses WHERE id = ?", row.id) > 0;
});

function ownKeywords(db: Db, ownerId: string): { filter: FilterRow; keyword: KeywordRow }[] {
  const filters = ownFilters(db, ownerId);
  const byId = new Map(filters.map((f) => [f.id, f]));
  return keywordsOf(
    db,
    filters.map((f) => f.id),
  )
    .map((keyword) => ({ filter: byId.get(keyword.filter_id)!, keyword }))
    .toSorted((a, b) => (a.keyword.id < b.keyword.id ? -1 : a.keyword.id > b.keyword.id ? 1 : 0));
}

export const listFiltersV1 = userReadOperation<object, FilterV1[]>((db, _input, { accountId }) =>
  ownKeywords(db, accountId).map(({ filter, keyword }) => presentV1(filter, keyword)),
);

export const getFilterV1 = userReadOperation<{ id: string }, FilterV1 | null>((db, { id }, { accountId }) => {
  const own = ownKeyword(db, accountId, id);
  return own === undefined ? null : presentV1(own.filter, own.keyword);
});

export type FilterV1Changes = {
  phrase?: string | undefined;
  context?: string[] | undefined;
  irreversible?: string | undefined;
  wholeWord?: string | undefined;
  expiresIn?: string | undefined;
};

function v1FilterChanges(input: FilterV1Changes): FilterChanges {
  const irreversible = railsBoolean(input.irreversible);
  return {
    title: input.phrase,
    context: input.context,
    expiresIn: input.expiresIn,
    ...(input.irreversible === undefined ? {} : { filterAction: irreversible === true ? "hide" : "warn" }),
  };
}

export const createFilterV1 = userWriteOperation<FilterV1Changes, FilterOutcome<FilterV1>>(
  (db, input, _viewer, { accountId, now }) => {
    const next = filterState(NEW_FILTER, v1FilterChanges(input), now);
    if ("refused" in next) {
      return { status: "refused", error: next.refused };
    }
    const errors = [...next.errors, ...stateErrors(next.state)];
    if (filterCount(db, accountId) >= MAX_FILTERS) {
      errors.push(TOO_MANY_FILTERS);
    }
    if (errors.length > 0) {
      return { status: "invalid", errors };
    }
    const phrase = input.phrase ?? "";
    const keywordErrorsFound = keywordErrors(phrase, "Keyword");
    if (keywordErrorsFound.length > 0) {
      return { status: "invalid", errors: keywordErrorsFound };
    }
    const filter = insertFilter(db, accountId, next.state, now);
    const keyword = insertKeyword(db, filter.id, phrase, railsBoolean(input.wholeWord) ?? true, now);
    return { status: "ok", value: presentV1(filter, keyword) };
  },
);

const DEPRECATED_MULTIPLE_KEYWORDS =
  "These parameters cannot be changed from this application because they apply to more than one filter keyword. Use a more recent application or the web interface.";

function sameState(a: FilterState, b: FilterState): boolean {
  return (
    a.title === b.title &&
    a.action === b.action &&
    a.expiresAt === b.expiresAt &&
    JSON.stringify(a.context) === JSON.stringify(b.context)
  );
}

export const updateFilterV1 = userWriteOperation<FilterV1Changes & { id: string }, FilterOutcome<FilterV1>>(
  (db, input, _viewer, { accountId, now }) => {
    const own = ownKeyword(db, accountId, input.id);
    if (own === undefined) {
      return { status: "not_found" };
    }
    const phrase = input.phrase ?? own.keyword.keyword;
    const keywordErrorsFound = keywordErrors(phrase, "Keyword");
    if (keywordErrorsFound.length > 0) {
      return { status: "invalid", errors: keywordErrorsFound };
    }
    const current = stateOf(own.filter);
    const next = filterState(current, v1FilterChanges(input), now);
    if ("refused" in next) {
      return { status: "refused", error: next.refused };
    }
    if (!sameState(current, next.state) && keywordCount(db, own.filter.id) > 1) {
      return { status: "refused", error: DEPRECATED_MULTIPLE_KEYWORDS };
    }
    const errors = [...next.errors, ...stateErrors(next.state)];
    if (errors.length > 0) {
      return { status: "invalid", errors };
    }
    const wholeWord = railsBoolean(input.wholeWord) ?? own.keyword.whole_word === 1;
    updateKeyword(db, own.keyword.id, phrase, wholeWord);
    updateFilterRow(db, own.filter.id, next.state);
    return {
      status: "ok",
      value: presentV1(ownFilter(db, accountId, own.filter.id)!, {
        ...own.keyword,
        keyword: phrase,
        whole_word: wholeWord ? 1 : 0,
      }),
    };
  },
);

// Mastodon keeps a filter its v1 delete leaves with no keyword and no status, which no v1 request can reach again;
// Kopje deletes it, so v1 creates and deletes do not use up MAX_FILTERS.
export const deleteFilterV1 = userWriteOperation<{ id: string }, boolean>((db, { id }, { accountId }) => {
  const own = ownKeyword(db, accountId, id);
  if (own === undefined || db.run("DELETE FROM filter_keywords WHERE id = ?", own.keyword.id) === 0) {
    return false;
  }
  db.run(
    `DELETE FROM filters WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM filter_keywords WHERE filter_id = ?1)
			AND NOT EXISTS (SELECT 1 FROM filter_statuses WHERE filter_id = ?1)`,
    own.filter.id,
  );
  return true;
});

type CompiledFilter = { filter: Filter; keywords: RegExp | null; hasStatuses: boolean };

export type ActiveFilters = { readonly filters: readonly CompiledFilter[] };

// Onigmo's [[:word:]] for Unicode strings (UTS #18's \w), which Ruby's \b uses.
const WORD_CLASS = "[\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\p{Join_Control}]";
const WORD = new RegExp(WORD_CLASS, "u");

// CustomFilterKeyword#to_regex, with whole_word boundaries as lookarounds over WORD_CLASS. Ruby's /i also applies
// multi-character folds (ß with ss, İ with i̇); the iu flags do not, and Kopje leaves them.
function keywordSource(row: KeywordRow): string {
  const chars = [...row.keyword];
  const whole = row.whole_word === 1;
  const start = whole && WORD.test(chars[0] ?? "") ? `(?<!${WORD_CLASS})` : "";
  const end = whole && WORD.test(chars.at(-1) ?? "") ? `(?!${WORD_CLASS})` : "";
  return `${start}${row.keyword.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")}${end}`;
}

function compileKeywords(rows: readonly KeywordRow[]): RegExp | null {
  return rows.length === 0 ? null : new RegExp(rows.map((row) => `(?:${keywordSource(row)})`).join("|"), "giu");
}

export function activeFilters(db: Db, viewer: ViewerContext): ActiveFilters | null {
  if (viewer.accountId === null) {
    return null;
  }
  const rows = db.all<FilterRow & { has_statuses: number }>(
    `SELECT ${FILTER_COLUMNS}, EXISTS (SELECT 1 FROM filter_statuses fs WHERE fs.filter_id = f.id) AS has_statuses
		FROM filters f WHERE f.account_id = ?1 AND (f.expires_at IS NULL OR f.expires_at > ?2)
		ORDER BY f.id`,
    viewer.accountId,
    viewer.now,
  );
  if (rows.length === 0) {
    return null;
  }
  const keywords = keywordsOf(
    db,
    rows.map((row) => row.id),
  );
  return {
    filters: rows.map((row) => ({
      filter: presentFilter(row),
      keywords: compileKeywords(keywords.filter((k) => k.filter_id === row.id)),
      hasStatuses: row.has_statuses === 1,
    })),
  };
}

export function filterStatusMatches(
  db: Db,
  active: ActiveFilters,
  statusIds: readonly string[],
): Map<string, Set<string>> {
  const matches = new Map<string, Set<string>>();
  const filterIds = active.filters.flatMap((f) => (f.hasStatuses ? [f.filter.id] : []));
  if (statusIds.length === 0 || filterIds.length === 0) {
    return matches;
  }
  const rows = db.all<{ filter_id: string; status_id: string }>(
    `SELECT ${selectSql(FILTER_MATCH_COLUMNS.columns)} FROM json_each(?1) f CROSS JOIN json_each(?2) s
			CROSS JOIN filter_statuses fs INDEXED BY filter_statuses_pair ON fs.filter_id = f.value AND fs.status_id = s.value`,
    JSON.stringify(filterIds),
    JSON.stringify(statusIds),
  );
  for (const row of rows) {
    const set = matches.get(row.status_id) ?? new Set<string>();
    set.add(row.filter_id);
    matches.set(row.status_id, set);
  }
  return matches;
}

// Kopje's bound on the text matched, where Mastodon matches all of it (docs/mastodon-deviations.md).
export { FILTER_TEXT_UNITS_MAX as MAX_FILTER_TEXT } from "../platform/stored-bounds";
export const MAX_FILTER_REQUEST_TEXT = 400_000;

export function filterTextLimits(lengths: readonly number[]): number[] {
  const level = filterTextLevel(lengths);
  return lengths.map((length) => Math.min(length, level));
}

// Depends on the lengths alone, so an answer presented in chunks applies one level computed over all its candidates.
export function filterTextLevel(lengths: readonly number[]): number {
  const total = lengths.reduce((sum, length) => sum + length, 0);
  if (total <= MAX_FILTER_REQUEST_TEXT) {
    return Infinity;
  }
  const sorted = [...lengths].toSorted((a, b) => a - b);
  let remaining = MAX_FILTER_REQUEST_TEXT;
  for (let i = 0; i < sorted.length; i++) {
    const length = sorted[i] ?? 0;
    const fair = Math.floor(remaining / (sorted.length - i));
    if (length > fair) {
      return fair;
    }
    remaining -= length;
  }
  return 0;
}

// `text` may hold one code point past `cut`, read only as the boundary after a match: a match must end by `cut`.
export type FilterTarget = { text: string; cut: number; ids: readonly string[] };

// CustomFilter.apply_cached_filters: the first keyword match, as Regexp.union finds it. A filter that names statuses,
// none of them these, reports [] for status_matches when a keyword matched; one that names none reports null.
export function applyFilters(
  active: ActiveFilters,
  statusMatches: ReadonlyMap<string, ReadonlySet<string>>,
  target: FilterTarget,
): FilterResult[] {
  const results: FilterResult[] = [];
  for (const { filter, keywords, hasStatuses } of active.filters) {
    let keywordMatches: string[] | null = null;
    if (keywords !== null) {
      // A match crossing the cut starts within a keyword's length of it: search on from the next whole code point (the
      // u flag moves a lastIndex inside a surrogate pair back to its start).
      keywords.lastIndex = 0;
      for (let match = keywords.exec(target.text); match !== null; match = keywords.exec(target.text)) {
        if (match.index + match[0].length <= target.cut) {
          keywordMatches = [match[0]];
          break;
        }
        if (match.index >= target.cut) {
          break;
        }
        keywords.lastIndex = match.index + ((target.text.codePointAt(match.index) ?? 0) > 0xffff ? 2 : 1);
      }
    }
    const named = target.ids.filter((id) => statusMatches.get(id)?.has(filter.id) === true);
    const statusMatchesOut = named.length > 0 ? named : hasStatuses && keywordMatches !== null ? [] : null;
    if (keywordMatches === null && named.length === 0) {
      continue;
    }
    results.push({ filter, keyword_matches: keywordMatches, status_matches: statusMatchesOut });
  }
  return results;
}

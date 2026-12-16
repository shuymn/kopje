// A local account's filters (local_credentials.filters_json): the changes the API makes to them and which of them a
// status matches. Pure.

export const FILTER_CONTEXTS = ["home", "notifications", "public", "thread", "account"] as const;
export type FilterContext = (typeof FILTER_CONTEXTS)[number];

export const FILTER_ACTIONS = ["warn", "hide", "blur"] as const;
export type FilterAction = (typeof FILTER_ACTIONS)[number];

export const MAX_FILTERS = 100;
export const MAX_FILTER_ENTRIES = 100;

export type FilterKeyword = { id: string; keyword: string; whole_word: boolean };
export type FilterStatus = { id: string; status_id: string };

// expires_at is epoch ms, null for a filter that never runs out.
export type StoredFilter = {
  id: string;
  title: string;
  context: FilterContext[];
  filter_action: FilterAction;
  expires_at: number | null;
  keywords: FilterKeyword[];
  statuses: FilterStatus[];
};

export type FilterFields = Pick<StoredFilter, "title" | "context" | "filter_action" | "expires_at">;

// A keyword to add (`id` null), to change, or with `destroy` to take off its filter.
export type KeywordChange = { id: string | null; destroy: boolean } & Partial<
  Pick<FilterKeyword, "keyword" | "whole_word">
>;

// `remove-status` names the FilterStatus to take off by its own id, whichever filter holds it.
export type FilterChange =
  | { kind: "create"; fields: FilterFields; keywords: KeywordChange[] }
  | { kind: "update"; id: string; fields: Partial<FilterFields>; keywords: KeywordChange[] }
  | { kind: "delete"; id: string }
  | { kind: "add-status"; id: string; statusId: string }
  | { kind: "remove-status"; id: string };

export type FilterRefusal = "missing" | "limit";

function changedKeywords(
  current: readonly FilterKeyword[],
  changes: readonly KeywordChange[],
  nextId: () => string,
): FilterKeyword[] | FilterRefusal {
  let keywords = [...current];
  for (const { id, destroy, ...fields } of changes) {
    if (id === null) {
      keywords.push({ id: nextId(), keyword: "", whole_word: true, ...fields });
    } else if (!keywords.some((keyword) => keyword.id === id)) {
      return "missing";
    } else if (destroy) {
      keywords = keywords.filter((keyword) => keyword.id !== id);
    } else {
      keywords = keywords.map((keyword) => (keyword.id === id ? { ...keyword, ...fields } : keyword));
    }
  }
  return keywords.length > MAX_FILTER_ENTRIES ? "limit" : keywords;
}

export function changeFilters(
  filters: readonly StoredFilter[],
  change: FilterChange,
  nextId: () => string,
): StoredFilter[] | FilterRefusal {
  if (change.kind === "create") {
    const keywords = changedKeywords([], change.keywords, nextId);
    if (typeof keywords === "string") {
      return keywords;
    }
    return filters.length >= MAX_FILTERS
      ? "limit"
      : [...filters, { id: nextId(), ...change.fields, keywords, statuses: [] }];
  }
  const filter = filters.find((candidate) =>
    change.kind === "remove-status"
      ? candidate.statuses.some((entry) => entry.id === change.id)
      : candidate.id === change.id,
  );
  if (filter === undefined) {
    return "missing";
  }
  const replaced = (next: StoredFilter) => filters.map((candidate) => (candidate === filter ? next : candidate));
  switch (change.kind) {
    case "delete":
      return filters.filter((candidate) => candidate !== filter);
    case "update": {
      const keywords = changedKeywords(filter.keywords, change.keywords, nextId);
      return typeof keywords === "string" ? keywords : replaced({ ...filter, ...change.fields, keywords });
    }
    case "add-status":
      if (filter.statuses.some((entry) => entry.status_id === change.statusId)) {
        return [...filters];
      }
      return filter.statuses.length >= MAX_FILTER_ENTRIES
        ? "limit"
        : replaced({ ...filter, statuses: [...filter.statuses, { id: nextId(), status_id: change.statusId }] });
    case "remove-status":
      return replaced({ ...filter, statuses: filter.statuses.filter((entry) => entry.id !== change.id) });
  }
}

const ENDS_IN_WORD = /[\p{L}\p{M}\p{Nd}\p{Pc}]$/u;
const STARTS_IN_WORD = /^[\p{L}\p{M}\p{Nd}\p{Pc}]/u;

// Whether lowercase `text` holds lowercase `keyword`. A whole word is bounded as Mastodon bounds it: where the keyword
// starts or ends with a word character, no word character adjoins it. The keyword is searched for, never compiled.
function holds(text: string, keyword: string, wholeWord: boolean): boolean {
  if (keyword === "") {
    return false;
  }
  const boundedStart = wholeWord && STARTS_IN_WORD.test(keyword);
  const boundedEnd = wholeWord && ENDS_IN_WORD.test(keyword);
  for (let at = text.indexOf(keyword); at !== -1; at = text.indexOf(keyword, at + 1)) {
    const end = at + keyword.length;
    // Two code units hold the code point next to the keyword, whether or not it is a surrogate pair.
    const joinsBefore = boundedStart && ENDS_IN_WORD.test(text.slice(Math.max(0, at - 2), at));
    const joinsAfter = boundedEnd && STARTS_IN_WORD.test(text.slice(end, end + 2));
    if (!joinsBefore && !joinsAfter) {
      return true;
    }
  }
  return false;
}

export type FilterMatch = { filter: StoredFilter; keywords: string[]; statusIds: string[] };

// The filters still running at `at` that apply in `context` (in any, for null) and match the subject: by a keyword
// its text holds, or by one of its ids among the filter's statuses.
export function matchFilters(
  filters: readonly StoredFilter[],
  context: FilterContext | null,
  at: number,
  subject: { ids: readonly string[]; text: string },
): FilterMatch[] {
  const text = subject.text.toLowerCase();
  return filters.flatMap((filter) => {
    const expired = filter.expires_at !== null && filter.expires_at <= at;
    if (expired || (context !== null && !filter.context.includes(context))) {
      return [];
    }
    const keywords = filter.keywords
      .filter(({ keyword, whole_word }) => holds(text, keyword.toLowerCase(), whole_word))
      .map(({ keyword }) => keyword);
    const statusIds = subject.ids.filter((id) => filter.statuses.some((entry) => entry.status_id === id));
    return keywords.length + statusIds.length === 0 ? [] : [{ filter, keywords, statusIds }];
  });
}

import type { Context, Hono } from "hono";

import {
  FILTER_ACTIONS,
  FILTER_CONTEXTS,
  type FilterAction,
  type FilterChange,
  type FilterContext,
  type FilterFields,
  type FilterKeyword,
  type KeywordChange,
  type StoredFilter,
} from "../core/filters";
import { coreStore } from "../db/core-store";
import { accountFor, type Api, flag, formFields, invalidJson, listOf, notFoundJson, stateOf } from "./http";
import { isoOrNull } from "./screening";
import { tellFiltersChanged } from "./streaming";

// The token's account's filters: Mastodon's v2 filters with their keywords and statuses, and the v1 filters, each of
// which is one keyword of a v2 filter. Every change is told to the account's streams.

const FILTER = "/api/v2/filters/:id{[0-9]+}";
const KEYWORD = "/api/v2/filters/keywords/:id{[0-9]+}";
const STATUS = "/api/v2/filters/statuses/:id{[0-9]+}";
const LEGACY = "/api/v1/filters/:id{[0-9]+}";
const MAX_TEXT = 255;
const MAX_EXPIRY_SECONDS = 100 * 365 * 24 * 60 * 60;

type Form = Record<string, string>;
type Refused = { error: string };
type Located = { filter: StoredFilter; keyword: FilterKeyword };

const presentFilter = (filter: StoredFilter) => ({ ...filter, expires_at: isoOrNull(filter.expires_at) });

const presentLegacy = ({ filter, keyword }: Located) => ({
  id: keyword.id,
  phrase: keyword.keyword,
  context: filter.context,
  whole_word: keyword.whole_word,
  expires_at: isoOrNull(filter.expires_at),
  irreversible: filter.filter_action === "hide",
});

const filterOf = (filters: readonly StoredFilter[], id: string) => filters.find((filter) => filter.id === id);

const keywordsOf = (filters: readonly StoredFilter[]): Located[] =>
  filters.flatMap((filter) => filter.keywords.map((keyword) => ({ filter, keyword })));

const keywordOf = (filters: readonly StoredFilter[], id: string) =>
  keywordsOf(filters).find(({ keyword }) => keyword.id === id);

const statusOf = (filters: readonly StoredFilter[], id: string) =>
  filters.flatMap((filter) => filter.statuses).find((entry) => entry.id === id);

const tooLong = (text: string) => [...text].length > MAX_TEXT;

// A filter's own fields a form names, each as the API validates it. `expires_in` is in seconds; empty, it lifts the
// expiry.
function fieldsOf(form: Form): Partial<FilterFields> | Refused {
  const fields: Partial<FilterFields> = {};
  if (form.title !== undefined) {
    if (form.title.trim() === "" || tooLong(form.title)) {
      return { error: `Title can't be blank or longer than ${MAX_TEXT} characters` };
    }
    fields.title = form.title.trim();
  }
  const context = listOf(form, "context");
  if (context.length > 0) {
    if (!context.every((name) => FILTER_CONTEXTS.includes(name as FilterContext))) {
      return { error: "Context is not included in the list" };
    }
    fields.context = [...new Set(context)] as FilterContext[];
  }
  if (form.filter_action !== undefined) {
    if (!FILTER_ACTIONS.includes(form.filter_action as FilterAction)) {
      return { error: "Filter action is not included in the list" };
    }
    fields.filter_action = form.filter_action as FilterAction;
  }
  if (form.expires_in !== undefined) {
    const trimmed = form.expires_in.trim();
    const seconds = trimmed === "" ? 0 : Number(trimmed);
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_EXPIRY_SECONDS) {
      return { error: "Expires in is invalid" };
    }
    fields.expires_at = trimmed === "" ? null : Date.now() + seconds * 1000;
  }
  return fields;
}

function keywordChange(id: string | null, keyword: string | undefined, wholeWord: string | undefined): KeywordChange {
  return {
    id,
    destroy: false,
    ...(keyword === undefined ? {} : { keyword }),
    ...(wholeWord === undefined ? {} : { whole_word: flag(wholeWord) }),
  };
}

// A v2 form's `keywords_attributes`, each entry under its index.
function keywordChanges(form: Form): KeywordChange[] {
  const indexes = new Set(Object.keys(form).flatMap((key) => /^keywords_attributes\[([0-9]+)\]/.exec(key)?.[1] ?? []));
  return [...indexes].map((index) => {
    const field = (name: string) => form[`keywords_attributes[${index}][${name}]`];
    return {
      ...keywordChange(field("id") ?? null, field("keyword"), field("whole_word")),
      destroy: flag(field("_destroy")),
    };
  });
}

// A new filter (`id` null) or a change of one, once its fields and keywords stand up to validation.
function saved(
  id: string | null,
  fields: Partial<FilterFields> | Refused,
  keywords: KeywordChange[],
): FilterChange | Refused {
  if ("error" in fields) {
    return fields;
  }
  const unusable = ({ id, destroy, keyword }: KeywordChange) =>
    !destroy && (keyword === undefined ? id === null : keyword.trim() === "" || tooLong(keyword));
  if (keywords.some(unusable)) {
    return { error: `Keyword can't be blank or longer than ${MAX_TEXT} characters` };
  }
  if (id !== null) {
    return { kind: "update", id, fields, keywords };
  }
  const { title, context } = fields;
  return title === undefined || context === undefined
    ? { error: "Title and context can't be blank" }
    : { kind: "create", fields: { filter_action: "warn", expires_at: null, ...fields, title, context }, keywords };
}

// A v1 form's fields as those of the filter its keyword is in: `irreversible` is the action, and a new filter is
// titled with its phrase.
function legacyFields(form: Form, create: boolean): Partial<FilterFields> | Refused {
  const { phrase, irreversible } = form;
  return fieldsOf({
    ...form,
    ...(create && phrase !== undefined ? { title: phrase } : {}),
    ...(irreversible === undefined ? {} : { filter_action: flag(irreversible) ? "hide" : "warn" }),
  });
}

type Find = (filters: readonly StoredFilter[], form: Form) => unknown;

const shown = <T>(found: T | undefined, present: (found: T) => unknown) =>
  found === undefined ? undefined : present(found);

const nothing: Find = () => ({});

// Answers with what `find` makes of the account's filters; undefined from it answers 404.
async function read(c: Context<Api>, find: Find) {
  const account = await accountFor(c, "read:filters");
  if (account instanceof Response) {
    return account;
  }
  const found = find((await stateOf(c.env, account.id)).filters, {});
  return found === undefined ? notFoundJson(c) : c.json(found);
}

type Changed = FilterChange | Refused | undefined;
type ChangeOf = (filters: readonly StoredFilter[], form: Form, accountId: string) => Changed | Promise<Changed>;

// Applies the change `changeOf` reads from the request and the filters as they stand (undefined: 404), and answers
// with what `find` makes of the filters after it.
async function write(c: Context<Api>, changeOf: ChangeOf, find: Find) {
  const account = await accountFor(c, "write:filters");
  if (account instanceof Response) {
    return account;
  }
  const form = await formFields(c);
  const change = await changeOf((await stateOf(c.env, account.id)).filters, form, account.id);
  if (change === undefined) {
    return notFoundJson(c);
  }
  if ("error" in change) {
    return invalidJson(c, change.error);
  }
  const state = await coreStore(c.env).accountState({ kind: "filters", accountId: account.id, change });
  if (typeof state === "string") {
    return state === "missing" ? notFoundJson(c) : invalidJson(c, "You have reached the maximum number of filters");
  }
  await tellFiltersChanged(c.env, account.id);
  const found = find(state.filters, form);
  return found === undefined ? notFoundJson(c) : c.json(found);
}

// Takes a keyword off its filter, and with a v1 filter's only keyword the filter itself.
function removal(filters: readonly StoredFilter[], keywordId: string, legacy: boolean): Changed {
  const parent = keywordOf(filters, keywordId)?.filter;
  if (parent === undefined) {
    return undefined;
  }
  return legacy && parent.keywords.length === 1
    ? { kind: "delete", id: parent.id }
    : { kind: "update", id: parent.id, fields: {}, keywords: [{ id: keywordId, destroy: true }] };
}

function registerKeywordRoutes(api: Hono<Api>): void {
  api.get(`${FILTER}/keywords`, (c) => read(c, (filters) => filterOf(filters, c.req.param("id"))?.keywords));
  api.post(`${FILTER}/keywords`, (c) => {
    const id = c.req.param("id");
    const added: ChangeOf = (_filters, form) => saved(id, {}, [keywordChange(null, form.keyword, form.whole_word)]);
    return write(c, added, (filters) => filterOf(filters, id)?.keywords.at(-1));
  });
  api.get(KEYWORD, (c) => read(c, (filters) => keywordOf(filters, c.req.param("id"))?.keyword));
  api.put(KEYWORD, (c) => {
    const id = c.req.param("id");
    const changed: ChangeOf = (filters, form) => {
      const parent = keywordOf(filters, id)?.filter;
      return parent && saved(parent.id, {}, [keywordChange(id, form.keyword, form.whole_word)]);
    };
    return write(c, changed, (filters) => keywordOf(filters, id)?.keyword);
  });
  api.delete(KEYWORD, (c) => write(c, (filters) => removal(filters, c.req.param("id"), false), nothing));
}

// A filter names a status only when its account may read it.
function registerStatusRoutes(api: Hono<Api>): void {
  api.get(`${FILTER}/statuses`, (c) => read(c, (filters) => filterOf(filters, c.req.param("id"))?.statuses));
  api.post(`${FILTER}/statuses`, (c) => {
    const id = c.req.param("id");
    const added: ChangeOf = async (filters, form, accountId) => {
      const known = filterOf(filters, id) !== undefined;
      const status = known ? await coreStore(c.env).status(form.status_id ?? "", accountId) : null;
      return status === null ? undefined : { kind: "add-status", id, statusId: status.id };
    };
    return write(c, added, (filters, form) =>
      filterOf(filters, id)?.statuses.find((entry) => entry.status_id === form.status_id),
    );
  });
  api.get(STATUS, (c) => read(c, (filters) => statusOf(filters, c.req.param("id"))));
  api.delete(STATUS, (c) => write(c, () => ({ kind: "remove-status", id: c.req.param("id") }), nothing));
}

function registerLegacyRoutes(api: Hono<Api>): void {
  api.get("/api/v1/filters", (c) => read(c, (filters) => keywordsOf(filters).map(presentLegacy)));
  api.get(LEGACY, (c) => read(c, (filters) => shown(keywordOf(filters, c.req.param("id")), presentLegacy)));
  api.post("/api/v1/filters", (c) => {
    const created: ChangeOf = (_filters, form) =>
      saved(null, legacyFields(form, true), [keywordChange(null, form.phrase, form.whole_word)]);
    return write(c, created, (filters) => shown(keywordsOf(filters.slice(-1))[0], presentLegacy));
  });
  api.put(LEGACY, (c) => {
    const id = c.req.param("id");
    const changed: ChangeOf = (filters, form) => {
      const parent = keywordOf(filters, id)?.filter;
      return parent && saved(parent.id, legacyFields(form, false), [keywordChange(id, form.phrase, form.whole_word)]);
    };
    return write(c, changed, (filters) => shown(keywordOf(filters, id), presentLegacy));
  });
  api.delete(LEGACY, (c) => write(c, (filters) => removal(filters, c.req.param("id"), true), nothing));
}

export function registerFilterRoutes(api: Hono<Api>): void {
  api.get("/api/v2/filters", (c) => read(c, (filters) => filters.map(presentFilter)));
  api.get(FILTER, (c) => read(c, (filters) => shown(filterOf(filters, c.req.param("id")), presentFilter)));
  api.post("/api/v2/filters", (c) => {
    const created: ChangeOf = (_filters, form) => saved(null, fieldsOf(form), keywordChanges(form));
    return write(c, created, (filters) => shown(filters.at(-1), presentFilter));
  });
  api.put(FILTER, (c) => {
    const id = c.req.param("id");
    const changed: ChangeOf = (_filters, form) => saved(id, fieldsOf(form), keywordChanges(form));
    return write(c, changed, (filters) => shown(filterOf(filters, id), presentFilter));
  });
  api.delete(FILTER, (c) => write(c, () => ({ kind: "delete", id: c.req.param("id") }), nothing));
  registerKeywordRoutes(api);
  registerStatusRoutes(api);
  registerLegacyRoutes(api);
}

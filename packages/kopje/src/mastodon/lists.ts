import type { Context, Hono } from "hono";

import {
  type ListChange,
  type ListFields,
  type ListRefusal,
  type ListRow,
  REPLIES_POLICIES,
  type RepliesPolicy,
} from "../core/lists";
import { coreStore } from "../db/core-store";
import type { Scope } from "../security/scopes";
import { accountFor, type Api, flag, formFields, invalidJson, listOf, notFoundJson, pageBounds } from "./http";
import { ACCOUNT_LIMITS, accountsJson } from "./social";

// The token's account's lists and their members. A member is an account the owner follows, and leaves the list when
// that follow ends.

const LIST = "/api/v1/lists/:id{[0-9]+}";
const MAX_TITLE = 255;
// `limit=0` asks for every member, as Mastodon's own clients do.
const EVERY_MEMBER = 100_000;

const REFUSALS: Record<Exclude<ListRefusal, "missing">, string> = {
  unfollowed: "Account must be followed to be added to a list",
  limit: "You have reached the maximum number of lists",
};

const presentList = (row: ListRow) => ({
  id: row.id,
  title: row.title,
  replies_policy: row.replies_policy,
  exclusive: row.exclusive === 1,
});

export async function ownedLists(env: Env, accountId: string, id: string | null = null): Promise<ListRow[]> {
  const lists = await coreStore(env).lists({ kind: "read", accountId, id, memberId: null });
  return typeof lists === "string" ? [] : lists;
}

function fieldsOf(form: Record<string, string>): Partial<ListFields> | { error: string } {
  const fields: Partial<ListFields> = {};
  if (form.title !== undefined) {
    const title = form.title.trim();
    if (title === "" || [...title].length > MAX_TITLE) {
      return { error: `Title can't be blank or longer than ${MAX_TITLE} characters` };
    }
    fields.title = title;
  }
  if (form.replies_policy !== undefined) {
    if (!REPLIES_POLICIES.includes(form.replies_policy as RepliesPolicy)) {
      return { error: "Replies policy is not included in the list" };
    }
    fields.replies_policy = form.replies_policy as RepliesPolicy;
  }
  if (form.exclusive !== undefined) {
    fields.exclusive = flag(form.exclusive) ? 1 : 0;
  }
  return fields;
}

type Present = (lists: ListRow[]) => unknown;

const every: Present = (lists) => lists.map(presentList);
const first: Present = ([list]) => (list === undefined ? null : presentList(list));
const nothing: Present = () => ({});

// What the request does to the lists of the token's account, answered with what `present` makes of the lists the
// change names; null from it answers 404.
async function act(
  c: Context<Api>,
  scope: Scope,
  changeOf: (form: Record<string, string>) => ListChange | { error: string },
  present: Present,
) {
  const account = await accountFor(c, scope);
  if (account instanceof Response) {
    return account;
  }
  const change = changeOf(await formFields(c));
  if ("error" in change) {
    return invalidJson(c, change.error);
  }
  const lists = await coreStore(c.env).lists({ accountId: account.id, ...change });
  if (lists === "missing") {
    return notFoundJson(c);
  }
  if (typeof lists === "string") {
    return invalidJson(c, REFUSALS[lists]);
  }
  const shown = present(lists);
  return shown === null ? notFoundJson(c) : c.json(shown);
}

// The members are named in the body or, as some clients send a DELETE, in the query.
function changeMembers(c: Context<Api>, kind: "add" | "remove") {
  const id = c.req.param("id") ?? "";
  const named = [...(c.req.queries("account_ids[]") ?? []), ...(c.req.queries("account_ids") ?? [])];
  const changed = (form: Record<string, string>): ListChange => {
    return { kind, id, memberIds: [...listOf(form, "account_ids"), ...named] };
  };
  return act(c, "write:lists", changed, nothing);
}

export function registerListRoutes(api: Hono<Api>): void {
  api.get("/api/v1/lists", (c) => act(c, "read:lists", () => ({ kind: "read", id: null, memberId: null }), every));
  api.get(LIST, (c) => act(c, "read:lists", () => ({ kind: "read", id: c.req.param("id"), memberId: null }), first));
  api.get("/api/v1/accounts/:id{[0-9]+}/lists", (c) =>
    act(c, "read:lists", () => ({ kind: "read", id: null, memberId: c.req.param("id") }), every),
  );

  api.post("/api/v1/lists", (c) => {
    const created = (form: Record<string, string>): ListChange | { error: string } => {
      const fields = fieldsOf(form);
      if ("error" in fields || fields.title === undefined) {
        return "error" in fields ? fields : { error: "Title can't be blank" };
      }
      return { kind: "create", fields: { replies_policy: "list", exclusive: 0, ...fields, title: fields.title } };
    };
    return act(c, "write:lists", created, first);
  });
  api.put(LIST, (c) => {
    const updated = (form: Record<string, string>): ListChange | { error: string } => {
      const fields = fieldsOf(form);
      return "error" in fields ? fields : { kind: "update", id: c.req.param("id"), fields };
    };
    return act(c, "write:lists", updated, first);
  });
  api.delete(LIST, (c) => act(c, "write:lists", () => ({ kind: "delete", id: c.req.param("id") }), nothing));

  api.get(`${LIST}/accounts`, async (c) => {
    const account = await accountFor(c, "read:lists");
    if (account instanceof Response) {
      return account;
    }
    const listId = c.req.param("id");
    const bounds = pageBounds(c, ...ACCOUNT_LIMITS);
    const limit = c.req.query("limit") === "0" ? EVERY_MEMBER : bounds.limit;
    const [lists, members] = await Promise.all([
      ownedLists(c.env, account.id, listId),
      coreStore(c.env).followList({ accountId: account.id, list: { listId }, ...bounds, limit }),
    ]);
    return lists.length === 0 ? notFoundJson(c) : accountsJson(c, members);
  });
  api.post(`${LIST}/accounts`, (c) => changeMembers(c, "add"));
  api.delete(`${LIST}/accounts`, (c) => changeMembers(c, "remove"));
}

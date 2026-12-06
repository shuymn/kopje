import type { ListChanges, ListResult, MembersResult } from "../domain/lists";
import {
  type ApiContext,
  type ApiHandler,
  authorized,
  present,
  storeCall,
  userCredential,
  withParams,
} from "./context";
import { recordNotFound, validationFailed } from "./errors";
import { pageQuery, pageResponse, unlimitedResponse } from "./pagination";
import { type Params, parseBoolean } from "./params";

// Mastodon 4.5's list controllers; the Store does the work (domain/lists.ts).

// list_params; a blank exclusive is not sent.
function listChanges(p: Params): ListChanges {
  return { title: p.get("title"), repliesPolicy: p.get("replies_policy"), exclusive: parseBoolean(p.get("exclusive")) };
}

function accountIds(p: Params): string[] {
  return p.getAll("account_ids").filter((id) => id !== "");
}

function listResponse(c: ApiContext, result: ListResult): Response {
  switch (result.status) {
    case "ok":
      return c.json(result.list);
    case "not_found":
      return recordNotFound();
    case "invalid":
      return validationFailed(result.errors);
  }
}

export const lists: ApiHandler = async (c, deps) => {
  const credential = userCredential(c, deps);
  return c.json(authorized(await storeCall(c, deps, (s, b) => s.listLists(b, { credential }))));
};

export const getList: ApiHandler = async (c, deps) => {
  const input = { credential: userCredential(c, deps), id: c.req.param("id") ?? "" };
  const list = authorized(await storeCall(c, deps, (s, b) => s.getList(b, input)));
  return list === null ? recordNotFound() : c.json(list);
};

export const createList: ApiHandler = withParams(async (c, deps, p) => {
  const input = { ...listChanges(p), credential: userCredential(c, deps), now: deps.now() };
  return listResponse(c, authorized(await storeCall(c, deps, (s, b) => s.createList(b, input))));
});

export const updateList: ApiHandler = withParams(async (c, deps, p) => {
  const input = { ...listChanges(p), credential: userCredential(c, deps), id: c.req.param("id") ?? "" };
  return listResponse(c, authorized(await storeCall(c, deps, (s, b) => s.updateList(b, input))));
});

export const deleteList: ApiHandler = async (c, deps) => {
  const input = { credential: userCredential(c, deps), id: c.req.param("id") ?? "" };
  const deleted = authorized(await storeCall(c, deps, (s, b) => s.deleteList(b, input)));
  return deleted ? c.json({}) : recordNotFound();
};

// limit=0 answers every member at once (Lists::AccountsController#unlimited?); Kopje's stops at
// MAX_LIST_MEMBERS_ANSWERED members and ANSWER_BYTES (RES-3), and one cut by the bytes links next to the rest.
export const listAccounts: ApiHandler = withParams(async (c, deps, p) => {
  const unlimited = p.get("limit") === "0";
  const query = pageQuery(p);
  const page = unlimited ? null : query;
  const input = {
    credential: userCredential(c, deps),
    id: c.req.param("id") ?? "",
    page,
    from: query.maxId,
    present: present(c),
  };
  const result = authorized(await storeCall(c, deps, (s, b) => s.listAccounts(b, input)));
  if (result === null) {
    return recordNotFound();
  }
  return page === null ? unlimitedResponse(c, result) : pageResponse(c, result, page.limit);
});

function membersResponse(c: ApiContext, result: MembersResult): Response {
  switch (result.status) {
    case "ok":
      return c.json({});
    case "not_found":
      return recordNotFound();
    case "invalid":
      return validationFailed(result.errors);
  }
}

export const addListAccounts: ApiHandler = withParams(async (c, deps, p) => {
  const input = { credential: userCredential(c, deps), id: c.req.param("id") ?? "", accounts: accountIds(p) };
  return membersResponse(c, authorized(await storeCall(c, deps, (s, b) => s.addListAccounts(b, input))));
});

export const removeListAccounts: ApiHandler = withParams(async (c, deps, p) => {
  const input = { credential: userCredential(c, deps), id: c.req.param("id") ?? "", accounts: accountIds(p) };
  const removed = authorized(await storeCall(c, deps, (s, b) => s.removeListAccounts(b, input)));
  return removed ? c.json({}) : recordNotFound();
});

export const accountLists: ApiHandler = async (c, deps) => {
  const input = { credential: userCredential(c, deps), account: c.req.param("id") ?? "" };
  const result = authorized(await storeCall(c, deps, (s, b) => s.accountLists(b, input)));
  return result === null ? recordNotFound() : c.json(result);
};

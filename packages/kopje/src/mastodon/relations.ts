import type { Context, Hono } from "hono";

import type { RelationList } from "../core/model";
import { blockedDomains, type RelationAction, type RelationOutcome, type RelationRefusal } from "../core/relations";
import { coreStore } from "../db/core-store";
import { deliverRelation } from "../federation/delivery";
import { publicHostname } from "../platform/http-url";
import type { Scope } from "../security/scopes";
import { accountFor, type Api, domainOf, flag, formFields, hostOf, notFoundJson, pageBounds } from "./http";
import { presentAccount, presentRelationship } from "./presenters";
import { ACCOUNT_LIMITS, accountsJson } from "./social";
import type { MutedAccount } from "./types";

// What the token's account sets against other accounts and domains: blocks, timed mutes, endorsements, private notes
// and blocked domains, with the lists of each. A change is answered with the relationship as it then stands, and a
// block is told to the blocked account's server.

const ACCOUNT = "/api/v1/accounts/:id{[0-9]+}";
const MAX_NOTE_CHARACTERS = 2000;
const MAX_MUTE_SECONDS = 100 * 365 * 24 * 60 * 60;

type TargetKind = Extract<RelationAction, { targetId: string }>["kind"];

// Mastodon's path for an endorsement is `pin`.
const CHANGES: Record<string, { kind: TargetKind; scope: Scope }> = {
  block: { kind: "block", scope: "write:blocks" },
  unblock: { kind: "unblock", scope: "write:blocks" },
  mute: { kind: "mute", scope: "write:mutes" },
  unmute: { kind: "unmute", scope: "write:mutes" },
  pin: { kind: "endorse", scope: "write:accounts" },
  unpin: { kind: "unendorse", scope: "write:accounts" },
  note: { kind: "note", scope: "write:accounts" },
};

const LISTS: Record<string, { list: RelationList; scope: Scope }> = {
  blocks: { list: "blocks", scope: "read:blocks" },
  mutes: { list: "mutes", scope: "read:mutes" },
  endorsements: { list: "endorsements", scope: "read:accounts" },
};

const REFUSALS: Record<Exclude<RelationRefusal, "missing">, string> = {
  self: "You cannot block, mute, endorse or annotate your own account",
  unfollowed: "You must be already following the person you want to endorse",
  limit: "You have blocked the maximum number of domains",
};

const invalid = (c: Context<Api>, error: string) => c.json({ error: `Validation failed: ${error}` }, 422);

type Target = { accountId: string; targetId: string };

// A mute silences notifications unless told otherwise, and lasts `duration` seconds when that is above zero.
function actionOf(kind: TargetKind, target: Target, form: Record<string, string>): RelationAction | { error: string } {
  if (kind === "mute") {
    const raw = form.duration ?? "0";
    const seconds = raw === "" ? 0 : Number(raw);
    if (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_MUTE_SECONDS) {
      return { error: "Duration is invalid" };
    }
    const expiresAt = seconds > 0 ? Date.now() + seconds * 1000 : null;
    return { kind, ...target, notifications: form.notifications === undefined || flag(form.notifications), expiresAt };
  }
  if (kind === "note") {
    const note = form.comment ?? "";
    return [...note].length > MAX_NOTE_CHARACTERS
      ? { error: `Comment is too long (maximum is ${MAX_NOTE_CHARACTERS} characters)` }
      : { kind, ...target, note };
  }
  return { kind, ...target };
}

async function answered(c: Context<Api>, outcome: RelationOutcome | RelationRefusal) {
  if (outcome === "missing") {
    return notFoundJson(c);
  }
  if (typeof outcome === "string") {
    return invalid(c, REFUSALS[outcome]);
  }
  await deliverRelation(c.env, outcome);
  return c.json(outcome.link === null ? {} : presentRelationship(outcome.link));
}

async function change(c: Context<Api>, { kind, scope }: { kind: TargetKind; scope: Scope }) {
  const account = await accountFor(c, scope);
  if (account instanceof Response) {
    return account;
  }
  const target = { accountId: account.id, targetId: c.req.param("id") ?? "" };
  const action = actionOf(kind, target, await formFields(c));
  return "error" in action ? invalid(c, action.error) : answered(c, await coreStore(c.env).relate(action));
}

// The list's accounts; a muted one says when its mute runs out.
async function listed(c: Context<Api>, { list, scope }: { list: RelationList; scope: Scope }) {
  const account = await accountFor(c, scope);
  if (account instanceof Response) {
    return account;
  }
  const store = coreStore(c.env);
  const page = await store.followList({ accountId: account.id, list, ...pageBounds(c, ...ACCOUNT_LIMITS) });
  if (list !== "mutes") {
    return accountsJson(c, page);
  }
  const ids = page.accounts.map((muted) => muted.id);
  const expiries = new Map((await store.relationships(account.id, ids)).map((link) => [link.id, link.muteExpiresAt]));
  return accountsJson(c, page, (muted): MutedAccount => {
    const expiresAt = expiries.get(muted.id) ?? null;
    return {
      ...presentAccount(muted, hostOf(c)),
      mute_expires_at: expiresAt === null ? null : new Date(expiresAt).toISOString(),
    };
  });
}

// A domain is named in the body or, as some clients send a DELETE, in the query.
async function changeDomain(c: Context<Api>, kind: "block-domain" | "unblock-domain") {
  const account = await accountFor(c, "write:blocks");
  if (account instanceof Response) {
    return account;
  }
  const domain = publicHostname((await formFields(c)).domain ?? c.req.query("domain") ?? "");
  if (domain === null || domain === domainOf(account)) {
    return invalid(c, "Domain is not a domain name of another server");
  }
  return answered(c, await coreStore(c.env).relate({ kind, accountId: account.id, domain }));
}

export function registerRelationRoutes(api: Hono<Api>): void {
  for (const [path, changed] of Object.entries(CHANGES)) {
    api.post(`${ACCOUNT}/${path}`, (c) => change(c, changed));
  }
  for (const [path, list] of Object.entries(LISTS)) {
    api.get(`/api/v1/${path}`, (c) => listed(c, list));
  }

  api.get("/api/v1/domain_blocks", async (c) => {
    const account = await accountFor(c, "read:blocks");
    return account instanceof Response ? account : c.json(blockedDomains(account).toReversed());
  });
  api.post("/api/v1/domain_blocks", (c) => changeDomain(c, "block-domain"));
  api.delete("/api/v1/domain_blocks", (c) => changeDomain(c, "unblock-domain"));
}

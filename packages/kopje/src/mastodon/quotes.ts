import type { Context, Hono } from "hono";

import type { StatusRow, StoredAccount } from "../core/model";
import { AUTHOR_QUOTE_POLICIES, isQuotePolicy, type QuotePolicy, type QuoteRefusal } from "../core/quotes";
import { coreStore } from "../db/core-store";
import { federateState } from "../federation/fanout";
import { federateRevocation } from "../federation/quotes";
import type { DraftQuote } from "./compose";
import { accountFor, type Api, domainOf, formFields, invalidJson, notFoundJson, viewerFor } from "./http";
import { presentStatus } from "./presenters";
import { linkHtml } from "./text";
import { timeline } from "./timelines";

const STATUS = "/api/v1/statuses/:id{[0-9]+}";
const QUOTE_INLINE = /<p class="quote-inline">(?:(?!<\/p>).)*<\/p>$/s;
const UNLISTED_POLICY = "Quote approval policy is not included in the list";

const forbiddenJson = (c: Context<Api>) => c.json({ error: "This action is not allowed" }, 403);

export function quoteRefusalJson(c: Context<Api>, refused: QuoteRefusal) {
  return refused === "unquotable" ? invalidJson(c, "Quoted status cannot be quoted") : forbiddenJson(c);
}

function quotePolicyOf(form: Record<string, string>): QuotePolicy | "unlisted" | null {
  const policy = (form.quote_approval_policy ?? "").trim();
  if (policy === "") {
    return null;
  }
  return isQuotePolicy(policy) && AUTHOR_QUOTE_POLICIES.includes(policy) ? policy : "unlisted";
}

export function quoteInlineOf(contentHtml: string): string {
  return QUOTE_INLINE.exec(contentHtml)?.[0] ?? "";
}

function quoteInlineHtml(quoted: Pick<StatusRow, "url" | "uri">): string {
  return `<p class="quote-inline">RE: ${linkHtml(quoted.url ?? quoted.uri)}</p>`;
}

export type QuoteFields = DraftQuote & { quotedStatusId: string | null };

export async function quoteFields(
  c: Context<Api>,
  form: Record<string, string>,
  account: StoredAccount,
): Promise<QuoteFields | Response> {
  const policy = quotePolicyOf(form);
  if (policy === "unlisted") {
    return invalidJson(c, UNLISTED_POLICY);
  }
  const quotedStatusId = (form.quoted_status_id ?? "").trim();
  if (quotedStatusId === "") {
    return { quotedStatusId: null, policy, inlineHtml: "" };
  }
  const quoted = await coreStore(c.env).status(quotedStatusId, account.id);
  return quoted === null ? notFoundJson(c) : { quotedStatusId, policy, inlineHtml: quoteInlineHtml(quoted) };
}

export function editedQuote(c: Context<Api>, form: Record<string, string>, contentHtml: string): DraftQuote | Response {
  const policy = quotePolicyOf(form);
  return policy === "unlisted" ? invalidJson(c, UNLISTED_POLICY) : { policy, inlineHtml: quoteInlineOf(contentHtml) };
}

async function setInteractionPolicy(c: Context<Api>): Promise<Response> {
  const account = await accountFor(c, "write:statuses");
  if (account instanceof Response) {
    return account;
  }
  const id = c.req.param("id") ?? "";
  const store = coreStore(c.env);
  const current = await store.status(id, account.id);
  if (current === null) {
    return notFoundJson(c);
  }
  if (current.account_id !== account.id || current.is_local !== 1 || current.reblog !== null) {
    return forbiddenJson(c);
  }
  const policy = quotePolicyOf(await formFields(c));
  if (policy === null || policy === "unlisted") {
    return invalidJson(c, policy === null ? "Quote approval policy can't be blank" : UNLISTED_POLICY);
  }
  const updated = await store.setQuotePolicy(id, account.id, policy);
  if (typeof updated === "string") {
    return updated === "missing" ? notFoundJson(c) : forbiddenJson(c);
  }
  if (updated.quote_policy !== current.quote_policy) {
    await federateState(c.env, updated);
  }
  return c.json(presentStatus(updated, domainOf(account), account.id));
}

export function registerQuoteRoutes(api: Hono<Api>): void {
  api.on(["PUT", "PATCH"], `${STATUS}/interaction_policy`, setInteractionPolicy);

  api.get(`${STATUS}/quotes`, async (c) => {
    const viewer = await viewerFor(c, "read:statuses");
    if (viewer instanceof Response) {
      return viewer;
    }
    const viewerId = viewer?.id ?? null;
    const quoted = await coreStore(c.env).status(c.req.param("id"), viewerId);
    return quoted === null
      ? notFoundJson(c)
      : timeline(c, { kind: "quotes", statusId: (quoted.reblog ?? quoted).id }, viewerId, "public");
  });

  api.post(`${STATUS}/quotes/:quoting_status_id{[0-9]+}/revoke`, async (c) => {
    const account = await accountFor(c, "write:statuses");
    if (account instanceof Response) {
      return account;
    }
    const store = coreStore(c.env);
    const revocation = await store.revokeQuote(c.req.param("id"), c.req.param("quoting_status_id"), account.id);
    if (typeof revocation === "string") {
      return revocation === "missing" ? notFoundJson(c) : forbiddenJson(c);
    }
    if (revocation.revoked) {
      await federateRevocation(c.env, account, revocation);
    }
    return c.json(presentStatus(revocation.quoting, domainOf(account), account.id));
  });
}

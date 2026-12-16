import { Parser } from "htmlparser2";

import { type LinkCheck, unverifiedLinks, type VerifiedLink } from "../core/links";
import type { StoredAccount } from "../core/model";
import { coreStore } from "../db/core-store";
import { logWarn } from "../platform/log";
import { fetchPage, type Page } from "./link-page";

type Identity = Pick<StoredAccount, "url" | "uri">;

export function isLinkCheck(body: unknown): body is LinkCheck {
  const message = body as Partial<LinkCheck> | null;
  return message?.kind === "verify-links" && typeof message.accountId === "string";
}

function addressOf(value: string, base?: string): string | null {
  const url = URL.parse(value, base);
  return url === null ? null : `${url.origin}${url.pathname.replace(/\/$/, "")}${url.search}${url.hash}`;
}

function linksBack(page: Page, account: Identity): boolean {
  const own = [addressOf(account.url), addressOf(account.uri)];
  let found = false;
  const parser = new Parser(
    {
      onopentag: (name, attributes) => {
        if (found || (name !== "a" && name !== "link") || attributes.href === undefined) {
          return;
        }
        const rel = (attributes.rel ?? "").toLowerCase().split(/[\t\n\f\r ]+/);
        const target = addressOf(attributes.href, page.url);
        found = rel.includes("me") && target !== null && own.includes(target);
      },
    },
    { decodeEntities: true },
  );
  parser.write(page.html);
  parser.end();
  return found;
}

async function isLinkedFrom(url: string, account: Identity): Promise<boolean> {
  try {
    const page = await fetchPage(url);
    return page !== null && linksBack(page, account);
  } catch {
    return false;
  }
}

export async function verifyLinks(env: Env, message: LinkCheck): Promise<void> {
  try {
    const store = coreStore(env);
    const account = await store.account("id", message.accountId);
    if (account === null) {
      return;
    }
    const verified: VerifiedLink[] = [];
    for (const url of unverifiedLinks(account)) {
      if (await isLinkedFrom(url, account)) {
        verified.push({ url, at: new Date().toISOString() });
      }
    }
    if (verified.length > 0) {
      await store.verifyLinks(message.accountId, verified);
    }
  } catch (error) {
    logWarn("kopje.links.unverified", { message: error instanceof Error ? error.message : "unknown" });
  }
}

import type { Db } from "../../db/sql";
import type { InstanceDocument } from "../../platform/stored-bounds";
import type { Account, Present } from "../accounts";
import { instanceDomainOf } from "../actors";
import { contextOf } from "../auth";
import {
  type AboutSettings,
  aboutSettingsOf,
  contactAccount,
  documentSource,
  documentsOf,
  type InstanceDocumentSource,
} from "../instance";
import { readOperation } from "../operation";
import type { PresentOptions } from "../status-presenter";

// The public pages' reads, one Store call a page, as the anonymous viewer (VIS-4); SETUP-1.

type SiteDocuments = { privacyPolicy: boolean; termsOfService: boolean };

export type Site = { domain: string; documents: SiteDocuments };

type NotSetUp = { status: "not_set_up" };

export type PageAnswer<O> = NotSetUp | (O & { site: Site });

function siteOf(db: Db): Site | null {
  const domain = instanceDomainOf(db);
  return domain === null ? null : { domain, documents: documentsOf(db) };
}

export function pageRead<I, O extends object>(run: (db: Db, input: I, site: Site) => O) {
  return readOperation<I, PageAnswer<O>>((db, input) => {
    const site = siteOf(db);
    return site === null ? { status: "not_set_up" } : { ...run(db, input, site), site };
  });
}

export function anonymous(site: Site, now: number): PresentOptions {
  return { ...pagePresent(site), viewer: contextOf(null, now) };
}

export function pagePresent(site: Site): Present {
  return { origin: `https://${site.domain}`, viewerId: null, page: true };
}

export const webSite = pageRead<void, { status: "ok" }>(() => ({ status: "ok" }));

// VIS-30
export const webAbout = pageRead<void, { status: "ok"; about: AboutSettings; contact: Account | null }>(
  (db, _input, site) => {
    const about = aboutSettingsOf(db);
    return { status: "ok", about, contact: contactAccount(db, about, pagePresent(site)) };
  },
);

// HTML-1: the page sanitizes it at its sink.
export const webDocument = pageRead<
  { name: InstanceDocument },
  { status: "ok"; document: InstanceDocumentSource | null }
>((db, { name }) => ({ status: "ok", document: documentSource(db, name) }));

export function localUsername(handle: string, domain: string): string | null {
  const name = handle.replace(/^@/, "");
  const at = name.indexOf("@");
  if (at === -1) {
    return name;
  }
  return name.slice(at + 1).toLowerCase() === domain ? name.slice(0, at) : null;
}

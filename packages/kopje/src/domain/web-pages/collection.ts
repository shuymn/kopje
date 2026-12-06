import { type Account, presentAccountsWithin } from "../accounts";
import type { Collection } from "../collection-presenter";
import { localCollectionOf, localCollectionPath } from "../collections";
import { tagPageName } from "../tag-page-name";
import { admitMandatory, pageBudget } from "./budget";
import { pageAccountById } from "./profile";
import { pagePresent, pageRead, type Site } from "./site";
import { publicTagKeyCarried } from "./tags";

export type CollectionPage =
  | {
      status: "ok";
      // As presented to an anonymous viewer: the accepted members R45 shows, in position order, at most
      // COLLECTION_MAX_ITEMS.
      collection: Collection;
      owner: Account;
      // The normalized name of the hashtag page its tag links (tagPageName), or null.
      tag: string | null;
      accounts: Account[];
    }
  | { status: "not_found" }
  | { status: "suspended" }
  | { status: "document"; path: string };

// /collections/:id (Mastodon's CollectionsController#show as HTML), read as an anonymous viewer (VIS-4); the owner is
// answered for as its profile is (suspended: 410). An unknown id, a remote collection, or one R45 does not find is not
// found. `document`: an ActivityPub request, answered with the FeaturedCollection's path, whose own read applies R45
// (federation/routes.ts).
export const webCollectionPage = pageRead<{ id: string; document?: true }, CollectionPage>((db, input, site) => {
  if (input.document === true) {
    const path = localCollectionPath(db, input.id);
    return path === null ? { status: "not_found" } : { status: "document", path };
  }
  const present = pagePresent(site);
  const found = localCollectionOf(db, input.id, present.origin, (owner) => pageAccountById(db, owner, site));
  if ("status" in found) {
    return found;
  }
  const { collection, owner } = found;
  // Within WEB_PAGE_BYTES: members' accounts are admitted in order while they fit. A collection holds at most
  // COLLECTION_MAX_ITEMS members, so the page has no pager.
  const budget = pageBudget({
    status: "ok",
    collection: null,
    owner: null,
    tag: null,
    accounts: [],
    site,
  } satisfies Record<keyof Extract<CollectionPage, { status: "ok" }>, unknown> & { site: Site });
  const tag = collection.tag === null ? null : tagPageName(collection.tag.name, (key) => publicTagKeyCarried(db, key));
  admitMandatory(budget, collection);
  admitMandatory(budget, owner);
  admitMandatory(budget, tag);
  const ids = collection.items.flatMap((item) => (item.account_id === undefined ? [] : [item.account_id]));
  const accounts = presentAccountsWithin(db, ids, present, Math.max(0, budget.remaining), false);
  return { status: "ok", collection, owner, tag, accounts: accounts.items };
});

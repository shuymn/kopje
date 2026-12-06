import type { Db } from "../../db/sql";
import { type Account } from "../accounts";
import { accountEndorsementsWithin } from "../endorsements";
import { accountFeaturedKeysOf, type FeaturedTag, MAX_FEATURED_TAGS } from "../featured-tags";
import { admitMandatory, admitStrict, pageBudget, WEB_PAGE_BYTES } from "./budget";
import { type PageCursor, type Paging, LONGEST_PAGING, pagingOf } from "./paging";
import { localPageAccount } from "./profile";
import { localUsername, pagePresent, pageRead, type Site } from "./site";

export const ENDORSEMENTS_PAGE_SIZE = 40;

export type FeaturedInput = { handle: string; cursor: PageCursor };

export type FeaturedTagLink = { featured: FeaturedTag; key: string };

export type FeaturedPage =
  | {
      status: "ok";
      account: Account;
      tags: FeaturedTagLink[];
      // R28.
      accounts: Account[];
      paging: Paging;
    }
  | { status: "not_found" }
  | { status: "suspended" };

// VIS-4, R28.
export const webFeaturedPage = pageRead<FeaturedInput, FeaturedPage>((db, input, site) =>
  featuredPageWithin(db, input, site, WEB_PAGE_BYTES),
);

export function featuredPageWithin(db: Db, input: FeaturedInput, site: Site, answerBytes: number): FeaturedPage {
  const { handle, cursor } = input;
  const username = localUsername(handle, site.domain);
  if (username === null || username === "") {
    return { status: "not_found" };
  }
  const row = localPageAccount(db, username, site);
  if ("status" in row) {
    return row;
  }
  const { account } = row;
  const present = pagePresent(site);
  const budget = pageBudget(
    {
      status: "ok",
      account: null,
      tags: [],
      accounts: [],
      paging: LONGEST_PAGING,
      site,
    } satisfies Omit<Extract<FeaturedPage, { status: "ok" }>, "account"> & { account: null; site: Site },
    answerBytes,
  );
  admitMandatory(budget, account);
  const tags = accountFeaturedKeysOf(db, row.id, present.origin, MAX_FEATURED_TAGS);
  admitMandatory(budget, tags);
  const list = accountEndorsementsWithin(
    db,
    row.id,
    { page: { limit: ENDORSEMENTS_PAGE_SIZE, ...cursor }, present },
    (entries) => admitStrict(budget, entries),
  );
  return {
    status: "ok",
    account,
    tags,
    accounts: list.page.items,
    paging: pagingOf({ newest: list.page.newest, oldest: list.page.oldest, more: list.more }),
  };
}

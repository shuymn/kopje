import type { Db } from "../../db/sql";
import { type Account, listFollowsWithin } from "../accounts";
import { admitMandatory, admitStrict, pageBudget, WEB_PAGE_BYTES } from "./budget";
import { type PageCursor, type Paging, LONGEST_PAGING, pagingOf } from "./paging";
import { localPageAccount } from "./profile";
import { anonymous, localUsername, pagePresent, pageRead, type Site } from "./site";

// The follows a page lists at a time: Mastodon's web client asks for 40.
export const FOLLOWS_PAGE_SIZE = 40;

export type FollowDirection = "followers" | "following";

export type FollowsInput = { handle: string; direction: FollowDirection; cursor: PageCursor; now: number };

export type FollowsPage =
  | {
      status: "ok";
      account: Account;
      // R13: counts and no list.
      hidden: boolean;
      accounts: Account[];
      paging: Paging;
    }
  | { status: "not_found" }
  | { status: "suspended" };

// VIS-4, VIS-8, R13.
export const webFollowsPage = pageRead<FollowsInput, FollowsPage>((db, input, site) =>
  followsPageWithin(db, input, site, WEB_PAGE_BYTES),
);

export function followsPageWithin(db: Db, input: FollowsInput, site: Site, answerBytes: number): FollowsPage {
  const { handle, direction, cursor, now } = input;
  const username = localUsername(handle, site.domain);
  if (username === null || username === "") {
    return { status: "not_found" };
  }
  const row = localPageAccount(db, username, site);
  if ("status" in row) {
    return row;
  }
  const { account } = row;
  const budget = pageBudget(
    {
      status: "ok",
      account: null,
      hidden: true,
      accounts: [],
      paging: LONGEST_PAGING,
      site,
    } satisfies Omit<Extract<FollowsPage, { status: "ok" }>, "account"> & { account: null; site: Site },
    answerBytes,
  );
  admitMandatory(budget, account);
  const list = listFollowsWithin(
    db,
    { account: row.id, direction, page: { limit: FOLLOWS_PAGE_SIZE, ...cursor }, present: pagePresent(site) },
    anonymous(site, now).viewer,
    (entries) => admitStrict(budget, entries),
    "available",
  );
  return {
    status: "ok",
    account,
    hidden: list?.shown === false,
    accounts: list?.page.items ?? [],
    paging: pagingOf(list === null ? null : { newest: list.page.newest, oldest: list.page.oldest, more: list.more }),
  };
}

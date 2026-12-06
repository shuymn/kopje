import type { FC } from "hono/jsx";

import type { Account } from "../../domain/accounts";
import type { FollowDirection } from "../../domain/web-pages/follows";
import type { PageCursor, Paging } from "../../domain/web-pages/paging";
import type { Site } from "../../domain/web-pages/site";
import { AccountFeed } from "../components/accounts";
import { Tabs } from "../components/basics";
import { Layout } from "../components/layout";
import { InlineText, Who } from "../components/post";
import { useUi } from "../ui";
import { authorView, displayName, followsPath } from "../view/account";
import { emojiAllowance } from "../view/emoji";
import { newestFirstPager } from "../view/pager";

export type FollowsView = {
  account: Account;
  direction: FollowDirection;
  // R13.
  hidden: boolean;
  accounts: Account[];
  cursor: PageCursor;
  paging: Paging;
  site: Site;
};

export const FollowsPage: FC<FollowsView> = ({ account, direction, hidden, accounts, cursor, paging, site }) => {
  const { m } = useUi();
  const { domain } = site;
  const base = followsPath(account.username, direction);
  // No page is indexed, as Mastodon's (follower_accounts/index.html.haml, following_accounts/index.html.haml).
  const canonical = `https://${domain}${base}`;
  const allowance = emojiAllowance();
  const owner = authorView(account, domain, allowance);
  const title = (direction === "followers" ? m.profile.followersTitle : m.profile.followingTitle)(
    displayName(account),
    owner.address,
  );
  const tabs = (["following", "followers"] as const).map((tab) => ({
    href: followsPath(account.username, tab),
    text:
      tab === "following" ? m.counts.following(account.following_count) : m.counts.followers(account.followers_count),
    current: tab === direction,
  }));
  return (
    <Layout
      title={title}
      chrome={site}
      head={
        <>
          <meta name="robots" content="noindex" />
          <link rel="canonical" href={canonical} />
        </>
      }
    >
      <Who account={owner} size={46} heading="h1" />
      <Tabs label={m.a11y.followLists} items={tabs} />
      {hidden ? (
        <p class="muted">{m.profile.hidesList(<InlineText text={owner.name} />)}</p>
      ) : (
        <AccountFeed
          accounts={accounts.map((member) => authorView(member, domain, allowance))}
          emptyText={direction === "followers" ? m.profile.noFollowers : m.profile.noFollowing}
          pager={newestFirstPager(base, cursor, paging)}
        />
      )}
    </Layout>
  );
};

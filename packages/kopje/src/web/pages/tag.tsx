import type { FC } from "hono/jsx";

import type { Status } from "../../mastodon/types";
import { Layout } from "../components/layout";
import type { PageCursor, Paging, ParentLink, Site } from "../types";
import { useUi } from "../ui";
import { emojiAllowance } from "../view/emoji";
import { newestFirstPager } from "../view/pager";
import { StatusFeed } from "./status";

export type TagView = {
  tag: string;
  statuses: Status[];
  parents: Record<string, ParentLink>;
  cursor: PageCursor;
  paging: Paging;
  site: Site;
};

export function tagPath(tag: string): string {
  return `/tags/${encodeURIComponent(tag)}`;
}

// A spelling serves its normalized name's page when isHashtagName (src/mastodon/text.ts) admits it; there is no redirect.
export const TagPage: FC<TagView> = ({ tag, statuses, parents, cursor, paging, site }) => {
  const { m } = useUi();
  const { domain } = site;
  const base = tagPath(tag);
  // No page is indexed, as Mastodon's (tags/show.html.haml).
  const canonical = `https://${domain}${base}`;
  const title = m.tag.title(tag);
  const pager = newestFirstPager(base, cursor, paging);
  return (
    <Layout
      title={title}
      chrome={site}
      head={
        <>
          <meta name="robots" content="noindex" />
          <meta property="og:site_name" content={domain} />
          <meta property="og:type" content="website" />
          <meta property="og:title" content={title} />
          <meta property="og:url" content={canonical} />
          <link rel="canonical" href={canonical} />
        </>
      }
    >
      <h1>{title}</h1>
      <StatusFeed
        statuses={statuses}
        parentOf={(status) => (status.in_reply_to_id === null ? null : (parents[status.in_reply_to_id] ?? null))}
        emptyText={m.tag.noPosts}
        pager={pager}
        domain={domain}
        allowance={emojiAllowance()}
      />
    </Layout>
  );
};

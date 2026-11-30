import type { FC } from "hono/jsx";

import { useUi } from "../ui";

export type FeaturedTagView = { name: string; href: string; count: number };

// An account's featured hashtags: a row each, its name linked to the account's posts with it, and its count of posts
// as the API reports it.
export const FeaturedTags: FC<{ tags: FeaturedTagView[] }> = ({ tags }) => {
  const { m } = useUi();
  return (
    <ul class="card rows hashtags" role="list">
      {tags.map((tag) => (
        <li>
          <a class="quiet-link" href={tag.href}>
            {`#${tag.name}`}
          </a>
          <span class="count">{m.featured.posts(tag.count)}</span>
        </li>
      ))}
    </ul>
  );
};

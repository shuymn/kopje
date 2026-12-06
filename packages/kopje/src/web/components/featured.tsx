import type { FC } from "hono/jsx";

import { useUi } from "../ui";

type FeaturedTagView = { name: string; href: string; count: number };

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

import type { Child, FC } from "hono/jsx";

import { useUi } from "../ui";
import type { AuthorView } from "../view/account";
import type { PagerLinks } from "../view/pager";
import { PagedList } from "./basics";
import { Who } from "./post";

const AccountRows: FC<{ accounts: AuthorView[] }> = ({ accounts }) => (
  <ul class="card rows accounts" role="list">
    {accounts.map((account) => (
      <li>
        <Who account={account} size={46} />
      </li>
    ))}
  </ul>
);

export const AccountFeed: FC<{ accounts: AuthorView[]; emptyText: Child; pager: PagerLinks }> = ({
  accounts,
  emptyText,
  pager,
}) => {
  const { m } = useUi();
  return (
    <PagedList
      empty={accounts.length === 0}
      emptyText={emptyText}
      pager={pager}
      texts={{
        newer: m.pager.newerAccounts,
        older: m.pager.olderAccounts,
        newerShort: m.pager.newerShort,
        olderShort: m.pager.olderShort,
      }}
    >
      <AccountRows accounts={accounts} />
    </PagedList>
  );
};

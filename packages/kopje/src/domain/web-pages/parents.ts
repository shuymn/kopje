import type { Db } from "../../db/sql";
import { jsonBytes } from "../answer-budget";
import { viewableStatusIds } from "../audience";
import { type Status, type StatusLink, statusLinks } from "../status-presenter";
import { charge, linkAcct, linkUrl, type PageBudget, PARENT_ENTRY_BYTES, replyOf } from "./budget";

// Reply-to links: only a parent the anonymous viewer may see by itself is linked (VIS-12).

export type ParentLink = StatusLink;

export function parentLink(db: Db, parentId: string | null): ParentLink | null {
  return parentId === null ? null : (parentLinks(db, [parentId]).get(parentId) ?? null);
}

function parentLinks(db: Db, parentIds: readonly string[]): Map<string, ParentLink> {
  const links = new Map<string, ParentLink>();
  for (const [id, link] of statusLinks(db, viewableStatusIds(db, null, parentIds))) {
    const url = linkUrl(link.url);
    const acct = linkAcct(link.acct);
    if (url !== null && acct !== null) {
      links.set(id, { url, acct });
    }
  }
  return links;
}

export function listParents(db: Db, budget: PageBudget, statuses: readonly Status[]): Record<string, ParentLink> {
  const replies = statuses.flatMap((status) => replyOf(status) ?? []);
  const links = parentLinks(db, replies);
  const parents: Record<string, ParentLink> = {};
  let unused = replies.length * PARENT_ENTRY_BYTES;
  for (const id of replies) {
    const link = links.get(id);
    if (link === undefined || Object.hasOwn(parents, id)) {
      continue;
    }
    const bytes = jsonBytes({ [id]: link }) - 2 + 1;
    if (bytes <= PARENT_ENTRY_BYTES) {
      parents[id] = link;
      unused -= bytes;
    }
  }
  charge(budget, -unused);
  return parents;
}

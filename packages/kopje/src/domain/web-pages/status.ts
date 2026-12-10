import { ACCOUNTS_ID_INDEX, STATUSES_ID_INDEX, STATUSES_URI_INDEX } from "../../db/indexes";
import type { Db } from "../../db/sql";
import { httpUrl } from "../../platform/http-url";
import type { Account, PresentInput } from "../accounts";
import { statusReads } from "../audience";
import { contextOf } from "../auth";
import { readOperation } from "../operation";
import { presentation, presentStatus, type Status, statusStream } from "../status-presenter";
import {
  contextAncestors,
  type EditVersion,
  editVersions,
  interactorsWithin,
  resolveStatusId,
  statusQuotesWithin,
} from "../statuses";
import { statusRepliesWithin } from "../timelines";
import {
  accountList,
  admitMandatory,
  altCopyBytes,
  admitStrict,
  charge,
  LONGEST_STATUS_STUB,
  type PageBudget,
  pageBudget,
  pageItemBytes,
  type StatusStub,
  statusList,
  WEB_PAGE_BYTES,
} from "./budget";
import { LONGEST_PAGING, type PageCursor, type Paging, pagingOf } from "./paging";
import { listParents, type ParentLink, parentLink } from "./parents";
import { anonymous, localUsername, pageRead, type Site } from "./site";

export const REPLIES_PAGE_SIZE = 20;

// The API's default pages of GET /api/v1/statuses/:id/quotes, /favourited_by and /reblogged_by.
export const QUOTES_PAGE_SIZE = 20;
export const INTERACTORS_PAGE_SIZE = 40;

export type StatusTabKind = "replies" | "reblogs" | "favourites" | "quotes";

type StatusTab = { kind: StatusTabKind; cursor: PageCursor };

export type StatusInput = { handle: string; id: string; now: number; tab: StatusTab | null };

export type TabList =
  | { kind: "replies"; statuses: Status[]; stub: StatusStub | null }
  | { kind: "quotes"; statuses: Status[]; stub: StatusStub | null; parents: Record<string, ParentLink> }
  | { kind: "reblogs" | "favourites"; accounts: Account[] };

export type Thread = { ancestors: Status[]; list: TabList; paging: Paging };

export type PageHistory = { versions: EditVersion[]; leftOut: number };

export type StatusPage =
  | { status: "ok"; value: Status; parent: ParentLink | null; thread: Thread | null; history: PageHistory | null }
  | { status: "moved"; username: string; id: string }
  | { status: "not_found" };

// VIS-4: only a public or unlisted original of an available local account; anything else is the same not_found. The
// parent is linked only when the anonymous viewer may see it (VIS-12).
export const webStatusPage = pageRead<StatusInput, StatusPage>((db, input, site) =>
  statusPageWithin(db, input, site, WEB_PAGE_BYTES),
);

export function statusPageWithin(db: Db, input: StatusInput, site: Site, answerBytes: number): StatusPage {
  const { handle, id, now, tab } = input;
  const username = localUsername(handle, site.domain);
  if (username === null || username === "") {
    return { status: "not_found" };
  }
  const resolved = resolveStatusId(db, id);
  if (resolved === null) {
    return { status: "not_found" };
  }
  const row = pageStatus(db, { id: resolved, username });
  if (row === undefined) {
    return { status: "not_found" };
  }
  if (resolved !== id) {
    return { status: "moved", username: row.username, id: resolved };
  }
  const options = anonymous(site, now);
  const status = presentStatus(db, row.id, options);
  if (status === null) {
    return { status: "not_found" };
  }
  const budget = pageBudget(
    {
      status: "ok",
      value: null,
      parent: null,
      thread: tab === null ? null : emptyThread(tab.kind),
      history: LONGEST_HISTORY_FRAME,
      site,
    } satisfies Omit<Extract<StatusPage, { status: "ok" }>, "value"> & { value: null; site: Site },
    answerBytes,
  );
  admitMandatory(budget, status, altCopyBytes(status));
  const parent = parentLink(db, row.in_reply_to_id);
  admitMandatory(budget, parent);
  if (tab === null) {
    return { status: "ok", value: status, parent, thread: null, history: null };
  }
  const up = contextAncestors(db, options.viewer, row.id).toReversed();
  const near = statusStream(db, presentation(db, up, options), up);
  const ancestors: Status[] = [];
  const admitAncestors = () => {
    const share = { remaining: Math.floor(Math.max(0, budget.remaining) / 2), ceiling: budget.ceiling };
    const admitted = admitStrict(share, near, pageItemBytes);
    charge(budget, admitted.bytes);
    ancestors.push(...admitted.items);
  };
  const { list, paging } = tabList(db, row.id, tab, options, budget, admitAncestors);
  return {
    status: "ok",
    value: status,
    parent,
    thread: { ancestors: ancestors.toReversed(), list, paging },
    history: pageHistory(db, row.id, budget, options.origin),
  };
}

function tabList(
  db: Db,
  id: string,
  { kind, cursor }: StatusTab,
  options: ReturnType<typeof anonymous>,
  budget: PageBudget,
  afterHead: () => void,
): { list: TabList; paging: Paging } {
  switch (kind) {
    case "replies": {
      const list = statusList(budget, { size: pageItemBytes, afterHead });
      const read = statusRepliesWithin(
        db,
        { id, page: { limit: REPLIES_PAGE_SIZE, ...cursor }, present: options },
        options.viewer,
        list.admission,
      );
      return {
        list: { kind, statuses: read.page.items.toReversed(), stub: list.stub() },
        paging: pagingOf({ newest: read.page.newest, oldest: read.page.oldest, more: read.more }),
      };
    }
    case "quotes": {
      const list = statusList(budget, { afterHead });
      const page = { limit: QUOTES_PAGE_SIZE, ...cursor };
      const read = statusQuotesWithin(db, { id, page, present: options }, options.viewer, false, list.admission);
      return {
        list: { kind, statuses: read.items, stub: list.stub(), parents: listParents(db, budget, read.items) },
        paging: pagingOf({ newest: read.newest, oldest: read.oldest, more: read.more }),
      };
    }
    case "reblogs":
    case "favourites": {
      const read = interactorsWithin(
        db,
        {
          id,
          kind: kind === "reblogs" ? "reblogged_by" : "favourited_by",
          page: { limit: INTERACTORS_PAGE_SIZE, ...cursor },
          present: options,
        },
        options.viewer,
        accountList(budget, afterHead),
      );
      return {
        list: { kind, accounts: read.page.items },
        paging: pagingOf({ newest: read.page.newest, oldest: read.page.oldest, more: read.more }),
      };
    }
  }
}

function emptyThread(kind: StatusTabKind): Thread {
  const list: TabList =
    kind === "replies"
      ? { kind, statuses: [], stub: LONGEST_STATUS_STUB }
      : kind === "quotes"
        ? { kind, statuses: [], stub: LONGEST_STATUS_STUB, parents: {} }
        : { kind, accounts: [] };
  return { ancestors: [], list, paging: LONGEST_PAGING };
}

export const WEB_HISTORY_BYTES = 512 * 1024;

// Reserved whatever the read finds (VIS-4: the answer's shape says nothing of the status's history).
const LONGEST_HISTORY_FRAME: PageHistory = { versions: [], leftOut: Number.MAX_SAFE_INTEGER };

function pageHistory(db: Db, statusId: string, budget: PageBudget, origin: string | null): PageHistory | null {
  // No origin, so a video without its own preview image has no poster (web/view/media.ts).
  const versions = editVersions(db, statusId, null, origin);
  if (versions.count === 0) {
    return null;
  }
  const share: PageBudget = { remaining: Math.min(budget.remaining, WEB_HISTORY_BYTES), ceiling: budget.ceiling };
  const admitted = admitStrict(share, versions.newestFirst, pageItemBytes);
  charge(budget, admitted.bytes);
  return { versions: admitted.items, leftOut: versions.count - admitted.consumed };
}

// VIS-4's read of the status page.
function pageStatus(db: Db, by: { id: string; username: string } | { uri: string }) {
  const read = statusReads(null, { viewer: "?1" });
  const byId = "id" in by;
  return read.select<{ in_reply_to_id: string | null; username: string }>(
    db,
    "visible",
    {
      join: `INDEXED BY ${byId ? STATUSES_ID_INDEX : STATUSES_URI_INDEX}
				CROSS JOIN accounts au INDEXED BY ${ACCOUNTS_ID_INDEX} ON au.id = s.account_id`,
      where: `${byId ? "s.id = ?2 AND lower(au.username) = lower(?3)" : "s.uri = ?2"} AND au.domain IS NULL AND s.reblog_of_id IS NULL`,
      columns: { in_reply_to_id: "s.in_reply_to_id", username: "au.username" },
    },
    null,
    ...(byId ? [by.id, by.username] : [by.uri]),
  )[0];
}

export type EmbeddedStatus = { status: "ok"; value: Status; domain: string } | { status: "not_found" };

// Embeddable exactly when its status page shows it (VIS-4), as Mastodon embeds a status unless it is hidden?.
export const embeddedStatus = readOperation<{ url: string; present: PresentInput; now: number }, EmbeddedStatus>(
  (db, { url, present, now }) => {
    const domain = db.first<{ value: string }>("SELECT value FROM instance_settings WHERE name = 'domain'")?.value;
    const target = domain === undefined ? null : statusTarget(url, domain);
    if (domain === undefined || target === null) {
      return { status: "not_found" };
    }
    const row = targetStatus(db, target);
    const status =
      row === undefined ? null : presentStatus(db, row.id, { ...present, page: true, viewer: contextOf(null, now) });
    return status === null ? { status: "not_found" } : { status: "ok", value: status, domain };
  },
);

export function targetStatus(db: Db, target: { id: string; username: string } | { uri: string }) {
  if ("uri" in target) {
    return pageStatus(db, target);
  }
  const id = resolveStatusId(db, target.id);
  return id === null ? undefined : pageStatus(db, { id, username: target.username });
}

const STATUS_PATH = /^\/(@[^/]+)\/([^/]+)\/?$/;
const OBJECT_PATH = /^\/ap\/o\/([^/]+)\/?$/;

export function statusTarget(url: string, domain: string): { id: string; username: string } | { uri: string } | null {
  const parsed = httpUrl(url);
  if (parsed === null || parsed.host !== domain.toLowerCase()) {
    return null;
  }
  const object = OBJECT_PATH.exec(parsed.pathname);
  if (object !== null) {
    return { uri: `https://${domain}/ap/o/${object[1] ?? ""}` };
  }
  const page = STATUS_PATH.exec(parsed.pathname);
  if (page === null) {
    return null;
  }
  try {
    const username = localUsername(decodeURIComponent(page[1] ?? ""), domain);
    const id = decodeURIComponent(page[2] ?? "");
    return username === null || username === "" ? null : { id, username };
  } catch {
    return null;
  }
}

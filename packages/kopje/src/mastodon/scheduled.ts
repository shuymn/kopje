import type { Context, Hono } from "hono";

import { cardCrawl } from "../core/links";
import type { StoredAccount } from "../core/model";
import type { ScheduledOutcome, ScheduledParams, ScheduledRecord, ScheduledRefusal } from "../core/scheduled";
import { coreStore } from "../db/core-store";
import { queueCrawls } from "../federation/crawl";
import { federateStatus } from "../federation/fanout";
import {
  accountFor,
  type Api,
  domainOf,
  formFields,
  invalidJson,
  linkHeader,
  notFoundJson,
  pageBounds,
  pageOf,
} from "./http";
import { presentMedia } from "./presenters";
import { quoteRefusalJson } from "./quotes";
import { dispatchLive } from "./streaming";

// A local account's scheduled statuses: written and validated as any status is, kept with their uploads until
// scheduled_at, and published by the Cron, which tells other servers and the streams of each as of a new status.

const SCHEDULED = "/api/v1/scheduled_statuses/:id{[0-9]+}";
const LIMITS = [20, 40] as const;
const MIN_LEAD_MS = 5 * 60 * 1000;
const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const TOO_SOON = "Scheduled at must be at least 5 minutes in the future";

const REFUSALS = {
  media: "Media not found or already attached to another status",
  limit: "Scheduled statuses limit reached",
};

// null for what is no ISO 8601 time, or one sooner than five minutes from now.
function scheduledAtOf(value: string | undefined): number | null {
  const at = ISO_8601.test(value ?? "") ? Date.parse(value ?? "") : Number.NaN;
  return Number.isNaN(at) || at < Date.now() + MIN_LEAD_MS ? null : at;
}

function presentScheduled({ id, scheduled_at, status, idempotency, media }: ScheduledRecord, domain: string) {
  const { content, poll } = status;
  return {
    id,
    scheduled_at: new Date(scheduled_at).toISOString(),
    params: {
      text: content.content_raw,
      spoiler_text: content.spoiler_text,
      sensitive: content.sensitive === 1,
      visibility: status.visibility,
      language: content.language,
      in_reply_to_id: status.inReplyToId,
      quoted_status_id: status.quotedStatusId,
      quote_approval_policy: status.quotePolicy,
      media_ids: status.mediaIds,
      poll:
        poll === null
          ? null
          : {
              options: poll.options,
              expires_in: poll.expiresIn,
              multiple: poll.multiple,
              hide_totals: poll.hideTotals,
            },
      idempotency,
    },
    media_attachments: media.map((attachment) => presentMedia(attachment, domain)),
  };
}

// The one scheduled status an action made, changed or read.
function scheduledJson(c: Context<Api>, account: StoredAccount, outcome: ScheduledOutcome | ScheduledRefusal) {
  if (outcome === "missing") {
    return notFoundJson(c);
  }
  if (outcome === "media" || outcome === "limit") {
    return invalidJson(c, REFUSALS[outcome]);
  }
  if (typeof outcome === "string") {
    return quoteRefusalJson(c, outcome);
  }
  const [record] = outcome.scheduled;
  return record === undefined ? notFoundJson(c) : c.json(presentScheduled(record, domainOf(account)));
}

// POST /api/v1/statuses with scheduled_at: the status is kept instead of published.
export async function scheduleStatus(
  c: Context<Api>,
  account: StoredAccount,
  scheduledAt: string,
  params: ScheduledParams,
): Promise<Response> {
  const at = scheduledAtOf(scheduledAt);
  if (at === null) {
    return invalidJson(c, TOO_SOON);
  }
  const action = { kind: "create", accountId: account.id, scheduledAt: at, ...params } as const;
  return scheduledJson(c, account, await coreStore(c.env).scheduledStatuses(action));
}

// The Cron's work: publishes each scheduled status that is due and tells of the polls that ended.
export async function publishScheduled(env: Env): Promise<void> {
  const store = coreStore(env);
  const now = Date.now();
  const outcome = await store.scheduledStatuses({ kind: "publish", now });
  for (const created of typeof outcome === "string" ? [] : outcome.published) {
    await federateStatus(env, "Create", created);
    await queueCrawls(env, cardCrawl(created, domainOf(created.account)));
  }
  await store.saveInstance({ last_cron_at: now });
  const { domain } = (await store.instance()).config;
  if (domain !== null) {
    await dispatchLive(env, domain);
  }
}

export function registerScheduledRoutes(api: Hono<Api>): void {
  api.get("/api/v1/scheduled_statuses", async (c) => {
    const account = await accountFor(c, "read:statuses");
    if (account instanceof Response) {
      return account;
    }
    const outcome = await coreStore(c.env).scheduledStatuses({ kind: "read", accountId: account.id, id: null });
    const page = pageOf(typeof outcome === "string" ? [] : outcome.scheduled, pageBounds(c, ...LIMITS));
    const newest = page[0];
    const oldest = page.at(-1);
    if (newest !== undefined && oldest !== undefined) {
      c.header("link", linkHeader(c, newest.id, oldest.id));
    }
    return c.json(page.map((record) => presentScheduled(record, domainOf(account))));
  });

  api.get(SCHEDULED, async (c) => {
    const account = await accountFor(c, "read:statuses");
    if (account instanceof Response) {
      return account;
    }
    const read = { kind: "read", accountId: account.id, id: c.req.param("id") } as const;
    return scheduledJson(c, account, await coreStore(c.env).scheduledStatuses(read));
  });

  api.put(SCHEDULED, async (c) => {
    const account = await accountFor(c, "write:statuses");
    if (account instanceof Response) {
      return account;
    }
    const scheduledAt = scheduledAtOf((await formFields(c)).scheduled_at);
    if (scheduledAt === null) {
      return invalidJson(c, TOO_SOON);
    }
    const update = { kind: "update", accountId: account.id, id: c.req.param("id"), scheduledAt } as const;
    return scheduledJson(c, account, await coreStore(c.env).scheduledStatuses(update));
  });

  api.delete(SCHEDULED, async (c) => {
    const account = await accountFor(c, "write:statuses");
    if (account instanceof Response) {
      return account;
    }
    const remove = { kind: "delete", accountId: account.id, id: c.req.param("id") } as const;
    const outcome = await coreStore(c.env).scheduledStatuses(remove);
    return typeof outcome === "string" ? notFoundJson(c) : c.json({});
  });
}

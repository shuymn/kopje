import type { Context, Hono } from "hono";

import { cardCrawl } from "../core/links";
import type { MediaRefusal, StatusRecord, StatusRefusal } from "../core/model";
import type { QuoteRefusal } from "../core/quotes";
import { API_VISIBILITIES, type Visibility } from "../core/visibility";
import { coreStore } from "../db/core-store";
import { queueCrawls } from "../federation/crawl";
import { federateState, federateStatus } from "../federation/fanout";
import { sha256Hex } from "../security/tokens";
import { composed, draftOf } from "./compose";
import {
  type Api,
  domainOf,
  forbiddenJson,
  formFields,
  hostOf,
  invalidJson,
  notFoundJson,
  userFor,
  viewerFor,
} from "./http";
import { presentHistory, presentStatus } from "./presenters";
import { editedQuote, quoteFields, quoteRefusalJson } from "./quotes";
import { scheduleStatus } from "./scheduled";
import { screenedStatus, screenFor } from "./screening";
import type { StatusApplication } from "./types";
import { deleteStored } from "./uploads";

// The status endpoints: create, read, edit, delete, history, source and context. A status the viewer may not read
// answers as a missing one. Each change of a local status is told to the servers of its audience. A status created
// with scheduled_at is kept for the Cron to publish (mastodon/scheduled.ts).

const STATUS = "/api/v1/statuses/:id{[0-9]+}";

function refusal(c: Context<Api>, refused: StatusRefusal | MediaRefusal | QuoteRefusal) {
  if (refused === "media") {
    return invalidJson(c, "Media not found or already attached to another status");
  }
  if (refused === "missing") {
    return notFoundJson(c);
  }
  return refused === "forbidden" ? forbiddenJson(c) : quoteRefusalJson(c, refused);
}

// The status as the request's viewer may read it, with that viewer's id (null when anonymous).
async function readable(c: Context<Api>): Promise<{ record: StatusRecord; viewerId: string | null } | Response> {
  const viewer = await viewerFor(c, "read:statuses");
  if (viewer instanceof Response) {
    return viewer;
  }
  const viewerId = viewer?.id ?? null;
  const record = await coreStore(c.env).status(c.req.param("id") ?? "", viewerId);
  return record === null ? notFoundJson(c) : { record, viewerId };
}

export function registerStatusRoutes(api: Hono<Api>): void {
  api.post("/api/v1/statuses", async (c) => {
    const user = await userFor(c, "write:statuses");
    if (user instanceof Response) {
      return user;
    }
    const { account, app } = user;
    const form = await formFields(c);
    const visibility = form.visibility ?? account.default_privacy;
    if (!API_VISIBILITIES.includes(visibility as Visibility)) {
      return invalidJson(c, "Visibility is not included in the list");
    }
    const quote = await quoteFields(c, form, account);
    if (quote instanceof Response) {
      return quote;
    }
    const text = composed(form, {
      spoilerText: "",
      sensitive: account.default_sensitive === 1,
      language: account.default_language || null,
      quoting: quote.quotedStatusId !== null,
    });
    if ("error" in text) {
      return invalidJson(c, text.error);
    }
    const domain = domainOf(account);
    const application: StatusApplication | null = app === null ? null : { name: app.name, website: app.website };
    const key = c.req.header("idempotency-key");
    const draft = await draftOf(c.env, account, text, quote);
    const status = {
      ...draft,
      accountId: account.id,
      visibility: visibility as Visibility,
      inReplyToId: form.in_reply_to_id ?? null,
      quotedStatusId: quote.quotedStatusId,
      applicationJson: application === null ? null : JSON.stringify(application),
      idempotencyHash: null,
    };
    if (form.scheduled_at !== undefined) {
      return scheduleStatus(c, account, form.scheduled_at, { status, idempotency: key ?? null });
    }
    const idempotencyHash = key === undefined ? null : await sha256Hex(key);
    const created = await coreStore(c.env).createStatus({ ...status, idempotencyHash });
    if (created === null || typeof created === "string") {
      return refusal(c, created ?? "missing");
    }
    // A repeated Idempotency-Key answers with the status its first use made, which was announced then.
    if (created.created_at === draft.at) {
      await federateStatus(c.env, "Create", created);
      await queueCrawls(c.env, cardCrawl(created, domain));
    }
    return c.json(presentStatus(created, domain, account.id));
  });

  api.get(STATUS, async (c) => {
    const read = await readable(c);
    if (read instanceof Response) {
      return read;
    }
    return c.json(screenedStatus(read.record, hostOf(c), await screenFor(c.env, read.viewerId, null)));
  });

  api.put(STATUS, async (c) => {
    const user = await userFor(c, "write:statuses");
    if (user instanceof Response) {
      return user;
    }
    const { account } = user;
    const id = c.req.param("id");
    const store = coreStore(c.env);
    const current = await store.status(id, account.id);
    if (current === null) {
      return notFoundJson(c);
    }
    const form = await formFields(c);
    const quote = editedQuote(c, form, current.content_html);
    if (quote instanceof Response) {
      return quote;
    }
    // A request that sets the warning decides the sensitivity again, as Mastodon's UpdateStatusService does.
    const text = composed(form, {
      spoilerText: current.spoiler_text,
      sensitive: form.spoiler_text === undefined && current.sensitive === 1,
      language: current.language,
      quoting: current.quote_state !== null,
    });
    if ("error" in text) {
      return invalidJson(c, text.error);
    }
    const domain = domainOf(account);
    const draft = await draftOf(c.env, account, text, quote);
    const edited = await store.editStatus(id, account.id, draft);
    if (typeof edited === "string") {
      return refusal(c, edited);
    }
    // A change of language alone makes no new version, and none to tell of.
    if (edited.edited_at === draft.at) {
      await federateStatus(c.env, "Update", edited);
      await queueCrawls(c.env, cardCrawl(edited, domain));
    } else if (edited.quote_policy !== current.quote_policy) {
      await federateState(c.env, edited);
    }
    return c.json(presentStatus(edited, domain, account.id));
  });

  api.delete(STATUS, async (c) => {
    const user = await userFor(c, "write:statuses");
    if (user instanceof Response) {
      return user;
    }
    const { account } = user;
    const deleted = await coreStore(c.env).deleteStatus(c.req.param("id"), account.id);
    if (typeof deleted === "string") {
      return refusal(c, deleted);
    }
    await federateStatus(c.env, "Delete", deleted);
    await deleteStored(
      c.env,
      deleted.media.flatMap((media) => [media.storage_key, media.preview_key]),
    );
    // The text in place of the content, so a client can redraft the status.
    const { content: _content, ...status } = presentStatus(deleted, domainOf(account), account.id);
    return c.json({ ...status, text: deleted.content_raw });
  });

  api.get(`${STATUS}/history`, async (c) => {
    const read = await readable(c);
    return read instanceof Response ? read : c.json(presentHistory(read.record, hostOf(c)));
  });

  api.get(`${STATUS}/source`, async (c) => {
    const user = await userFor(c, "read:statuses");
    if (user instanceof Response) {
      return user;
    }
    const record = await coreStore(c.env).status(c.req.param("id"), user.account.id);
    return record === null
      ? notFoundJson(c)
      : c.json({ id: record.id, text: record.content_raw, spoiler_text: record.spoiler_text });
  });

  api.get(`${STATUS}/context`, async (c) => {
    const viewer = await viewerFor(c, "read:statuses");
    if (viewer instanceof Response) {
      return viewer;
    }
    const viewerId = viewer?.id ?? null;
    const [context, screen] = await Promise.all([
      coreStore(c.env).statusContext(c.req.param("id"), viewerId),
      screenFor(c.env, viewerId, "thread"),
    ]);
    if (context === null) {
      return notFoundJson(c);
    }
    const present = (records: StatusRecord[]) =>
      records.flatMap((record) => screenedStatus(record, hostOf(c), screen) ?? []);
    return c.json({ ancestors: present(context.ancestors), descendants: present(context.descendants) });
  });
}

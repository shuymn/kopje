import type { Hono } from "hono";

import { coreStore } from "../db/core-store";
import { federateVote } from "../federation/fanout";
import { accountFor, type Api, forbiddenJson, formFields, invalidJson, listOf, notFoundJson, viewerFor } from "./http";
import { REFUSALS } from "./interactions";
import { presentPoll } from "./presenters";

// A status's poll under the status's id: reading it, and the token's account's vote in it. A vote in another
// server's poll is told to that server, and one in a local poll to the poll's audience as its new tally.

const POLL = "/api/v1/polls/:id{[0-9]+}";

export function registerPollRoutes(api: Hono<Api>): void {
  api.get(POLL, async (c) => {
    const viewer = await viewerFor(c, "read:statuses");
    if (viewer instanceof Response) {
      return viewer;
    }
    const viewerId = viewer?.id ?? null;
    const record = await coreStore(c.env).status(c.req.param("id"), viewerId);
    const poll = record === null ? null : presentPoll(record.reblog ?? record, viewerId);
    return poll === null ? notFoundJson(c) : c.json(poll);
  });

  api.post(`${POLL}/votes`, async (c) => {
    const account = await accountFor(c, "write:statuses");
    if (account instanceof Response) {
      return account;
    }
    const chosen = listOf(await formFields(c), "choices");
    const choices = chosen.map((choice) => (choice.trim() === "" ? Number.NaN : Number(choice)));
    const statusId = c.req.param("id");
    const outcome = await coreStore(c.env).interactStatus({ kind: "vote", accountId: account.id, statusId, choices });
    if (outcome === "missing") {
      return notFoundJson(c);
    }
    if (outcome === "forbidden") {
      return forbiddenJson(c);
    }
    if (typeof outcome === "string") {
      return invalidJson(c, REFUSALS[outcome]);
    }
    await federateVote(c.env, account, outcome.target, choices);
    return c.json(presentPoll(outcome.target, account.id));
  });
}

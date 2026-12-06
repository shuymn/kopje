import { expect } from "vitest";

import type { InboundActivity, ReceiveResult } from "../src/domain/inbox";
import { remoteModerationRound } from "../src/domain/remote-suspension";
import type { StoreStub } from "../src/platform/store-client";
import { bearer, form, setSetting, sql, userToken } from "./api-helpers";
import { NOW } from "./app-helpers";
import { storeReceive, writtenBy } from "./inbox-store-helpers";
import { community } from "./status-helpers";

// R38.

const OWNER = "owner@example.com";
const ADMIN_SCOPES = "read write admin:read admin:write";
export const ORIGIN = "https://kopje.test";

export async function world(overrides: Record<string, unknown> = {}) {
  const h = await community(["owner", "alice", "bob", "carol", "dan"], "read write follow", {}, overrides);
  await setSetting(h.store, "admin_email", OWNER);
  const admin = await userToken(h, OWNER, ADMIN_SCOPES);
  return { h, admin, ...h.users };
}

export type World = Awaited<ReturnType<typeof world>>;

type Answer = { status: number; body: unknown };

async function answer(response: Response): Promise<Answer> {
  return { status: response.status, body: await response.json() };
}

export async function act(w: World, id: string, body: Record<string, string>, token = w.admin): Promise<Answer> {
  return answer(await w.h.request(`/api/v1/admin/accounts/${id}/action`, bearer(token, form(body))));
}

export async function unsuspend(w: World, id: string, token = w.admin): Promise<Answer> {
  return answer(await w.h.request(`/api/v1/admin/accounts/${id}/unsuspend`, bearer(token, { method: "POST" })));
}

export async function adminEntity(w: World, id: string): Promise<Record<string, unknown>> {
  const response = await w.h.request(`/api/v1/admin/accounts/${id}`, bearer(w.admin));
  expect(response.status).toBe(200);
  return response.json();
}

export async function adminIds(w: World, query: string): Promise<string[]> {
  const response = await w.h.request(`/api/v2/admin/accounts?${query}`, bearer(w.admin));
  expect(response.status).toBe(200);
  return (await response.json<{ id: string }[]>()).map((account) => account.id);
}

export const jobs = (store: StoreStub) =>
  sql<{ kind: string; subject: string; mode: string; phase: string; cursor: string }>(
    store,
    "SELECT kind, subject, mode, phase, cursor FROM remote_moderation_jobs ORDER BY id",
  );

// As runModerationJobs runs it.
export async function round(
  store: StoreStub,
  after = "0",
): Promise<{ id: string; delivers: boolean; rows: number } | null> {
  const { result: ran, rows } = await writtenBy(store, (db) => remoteModerationRound(db, NOW, after));
  return ran === null ? null : { ...ran, rows };
}

export async function toFollows(store: StoreStub): Promise<void> {
  for (let i = 0; i < 20; i++) {
    if ((await jobs(store))[0]?.phase === "follows") {
      return;
    }
    await round(store);
  }
  throw new Error("the job never reached its follows phase");
}

export const rejects = (store: StoreStub) =>
  sql<{ signer: string; follower: string; retracts: number }>(
    store,
    `SELECT account_id AS signer, json_extract(body, '$.activity.object.actor') AS follower, retracts
		FROM outbound_activities WHERE json_extract(body, '$.activity.type') = 'Reject' ORDER BY id`,
  );

export const uriOf = async (store: StoreStub, id: string) =>
  (await sql<{ uri: string }>(store, "SELECT uri FROM accounts WHERE id = ?", id))[0]!.uri;

let sequence = 0;

// As the Worker passes it with the actor's stored row (no document).
export async function receive(
  store: StoreStub,
  uri: string,
  activity: Record<string, unknown> & { type: string },
): Promise<ReceiveResult> {
  return storeReceive(store, uri, {
    id: `${new URL(uri).origin}/activities/${++sequence}`,
    ...activity,
  } as InboundActivity);
}

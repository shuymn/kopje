import { checkCollectionItems } from "../federation/collection-checks";
import { syncCollectionsRound } from "../federation/collections";
import { isDeliverMessage } from "../federation/delivery";
import {
  type InboxDeps,
  type JobsMessage,
  processInbox,
  requestInboundJobs,
  ringDeliveries,
} from "../federation/inbox";
import { verifyQuotes } from "../federation/quotes";
import { walkReplies } from "../federation/replies";
import { encodeSpoolRecord, inflate, spoolDigest, type SpoolMessage, spoolMessageOptions } from "../federation/spool";
import { type Config, envInMaintenance, readConfig } from "../platform/config";
import { errorFields } from "../platform/error-message";
import { callStore, type StoreStub } from "../platform/store-client";
import { StoreUnavailableError } from "../platform/store-errors";
import { generateRsaKeyPair } from "../security/key-wrap";
import { type DeliveryDeps, handleDoorbells } from "./deliver";

// Delay before a spooled request is offered again while maintenance lasts.
export const SPOOL_REQUEUE_DELAY_SECONDS = 1800;
// Delay before a message that failed to process is retried. Retries count against max_retries (wrangler.jsonc).
const QUEUE_RETRY_DELAY_SECONDS = 60;

// While maintenance lasts, a spooled request is sent again as a fresh message and the original acked: message.retry()
// would count against max_retries and drop it after a long enough maintenance. spooledAt keeps the original time.
export type QueueDeps = Pick<InboxDeps, "build" | "store"> &
  Partial<Omit<InboxDeps, "build" | "store">> & { delivery?: Omit<DeliveryDeps, "build" | "store"> };

function inboxDepsOf(deps: QueueDeps): InboxDeps {
  return {
    build: deps.build,
    store: deps.store,
    now: deps.now ?? (() => Date.now()),
    keygen: deps.keygen ?? generateRsaKeyPair,
    loader: deps.loader ?? { fetch: (input, init) => fetch(input, init) },
  };
}

export async function handleQueue(batch: MessageBatch, env: Env, queueDeps: QueueDeps): Promise<void> {
  const deps = inboxDepsOf(queueDeps);
  const config = readConfig(env);
  const maintenance = envInMaintenance(env);
  const doorbells = batch.messages.filter((message) => isDeliverMessage(message.body));
  if (doorbells.length > 0) {
    const delivery = queueDeps.delivery ?? { now: () => Date.now(), fetch: (input, init) => fetch(input, init) };
    await handleDoorbells(doorbells, env, { ...delivery, build: deps.build, store: deps.store });
  }
  let wantJobs = false;
  for (const message of batch.messages) {
    if (isDeliverMessage(message.body)) {
      continue;
    }
    const body = message.body;
    if (isSetupProbe(body)) {
      await consumeProbe(message, body.id, env, deps);
      continue;
    }
    if (isJobsMessage(body)) {
      // A nudge, never retried: the jobs are durable in the Store, and cron resumes them (RES-5).
      wantJobs = true;
      message.ack();
      continue;
    }
    if (!isSpoolMessage(body)) {
      console.error({ event: "kopje.queue.unknown", id: message.id });
      message.retry({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
      continue;
    }
    // A request a cutover rollback already handed to the legacy instance is never journaled or replayed again: a copy
    // of it may still be in the Queue (docs/cutover-runbook.md).
    const digest = await spoolDigest(body);
    const handedOff = await handedOffOrUnknown(digest, env, deps);
    if (handedOff === "error") {
      message.retry({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
      continue;
    }
    if (handedOff === true) {
      console.log({ event: "kopje.spool.handed-off", id: message.id });
      message.ack();
      continue;
    }
    // If the Store refuses it, it is held in the Queue as in maintenance.
    if (
      config.ok &&
      config.config.CUTOVER_ROLLBACK === "journal" &&
      (await journal(body, digest, env, deps, config.config))
    ) {
      message.ack();
      continue;
    }
    if (maintenance || handedOff === null) {
      await requeue(message, body, env.QUEUE);
      continue;
    }
    try {
      // OPS-1.
      const outcome = await processInbox(
        env,
        deps,
        {
          url: body.url,
          method: body.method,
          headers: body.headers,
          body: await inflate(body.body),
          receivedAt: body.spooledAt,
        },
        "replay",
        "report",
      );
      if ("jobsPending" in outcome && outcome.jobsPending) {
        wantJobs = true;
      }
      if (outcome.status === 503) {
        message.retry({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
      } else {
        // Done, or refused for good (401, 404, 415): a refused request is dropped, as the live inbox answers it.
        message.ack();
      }
    } catch (error) {
      if (error instanceof StoreUnavailableError) {
        await requeue(message, body, env.QUEUE);
      } else {
        console.error({ event: "kopje.spool.replay.failed", id: message.id, ...errorFields(error) });
        message.retry({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
      }
    }
  }
  // In maintenance the nudges are dropped: cron resumes the jobs afterwards.
  if (wantJobs && !maintenance) {
    await jobsRound(env, deps);
  }
}

type FamilyRound = { pending: boolean; delivers: boolean };

type FamilyProgress = { delivers: boolean; pending: boolean };

// Each its own Store call (RES-5).
export const STORE_JOB_FAMILIES: readonly {
  family: string;
  run: (store: StoreStub, build: string, input: { now: number }) => Promise<FamilyRound>;
}[] = [
  { family: "inbound", run: (store, build, input) => store.runInboundJobs(build, input) },
  { family: "domain_block_cleanups", run: (store, build, input) => store.runDomainBlockCleanups(build, input) },
  { family: "notification_requests", run: (store, build, input) => store.runNotificationRequestJobs(build, input) },
  { family: "moderation", run: (store, build, input) => store.runModerationJobs(build, input) },
  { family: "collection_removals", run: (store, build, input) => store.runCollectionJobs(build, input) },
  { family: "handshake_replays", run: (store, build, input) => store.runHandshakeReplays(build, input) },
  { family: "unlock_accepts", run: (store, build, input) => store.runUnlockAccepts(build, input) },
];

type Families = readonly {
  family: string;
  run: (env: Env, deps: InboxDeps, progress: FamilyProgress) => Promise<FamilyRound>;
}[];

const STORE_FAMILIES: Families = STORE_JOB_FAMILIES.map(({ family, run }) => ({
  family,
  run: (env, deps) => callStore(() => run(deps.store(env), deps.build(env), { now: deps.now() })),
}));

const WORKER_FAMILIES: Families = [
  { family: "collections", run: syncCollectionsRound },
  { family: "collection_checks", run: checkCollectionItems },
  {
    family: "quotes",
    run: async (env, deps, progress) => ({ pending: await verifyQuotes(env, deps, progress), delivers: false }),
  },
  {
    family: "replies",
    run: async (env, deps, progress) => ({ pending: await walkReplies(env, deps, progress), delivers: false }),
  },
];

async function runFamilies(families: Families, env: Env, deps: InboxDeps): Promise<FamilyRound & { refused: boolean }> {
  let pending = false;
  let delivers = false;
  for (const { family, run } of families) {
    const progress: FamilyProgress = { delivers: false, pending: false };
    try {
      const result = await run(env, deps, progress);
      pending = pending || result.pending;
      delivers = delivers || result.delivers;
    } catch (error) {
      delivers = delivers || progress.delivers;
      pending = pending || progress.pending;
      if (error instanceof StoreUnavailableError) {
        return { pending: false, delivers, refused: true };
      }
      console.error({ event: "kopje.jobs.family.failed", family, ...errorFields(error) });
    }
  }
  return { pending, delivers, refused: false };
}

// Every job family, each its own error boundary; their work and progress are durable in the Store, so the round is only
// nudged, and a Store refusal ends it with nothing counted (cron resumes it, RES-5).
export async function jobsRound(env: Env, deps: InboxDeps): Promise<void> {
  const store = await runFamilies(STORE_FAMILIES, env, deps);
  if (store.delivers) {
    await ringDeliveries(env.QUEUE);
  }
  if (store.refused) {
    return;
  }
  const worker = await runFamilies(WORKER_FAMILIES, env, deps);
  if (worker.delivers) {
    await ringDeliveries(env.QUEUE);
  }
  if (!worker.refused && (store.pending || worker.pending)) {
    await requestInboundJobs(env.QUEUE);
  }
}

export async function runScheduledJobs(env: Env, deps: InboxDeps): Promise<void> {
  if (envInMaintenance(env)) {
    return;
  }
  await jobsRound(env, deps);
}

// A transient Store refusal is retried, so a received probe is not reported as lost.
async function consumeProbe(message: Message, id: string, env: Env, deps: InboxDeps): Promise<void> {
  try {
    await callStore(() => deps.store(env).consumeSetupProbe(deps.build(env), { id, now: deps.now() }));
  } catch (error) {
    if (error instanceof StoreUnavailableError) {
      message.retry({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
      return;
    }
    console.error({ event: "kopje.setup.probe_failed", id: message.id, ...errorFields(error) });
  }
  message.ack();
}

function isSetupProbe(body: unknown): body is { kind: "setup-probe"; id: string } {
  const m = body as { kind?: unknown; id?: unknown } | null;
  return typeof m === "object" && m !== null && m.kind === "setup-probe" && typeof m.id === "string";
}

async function requeue(message: Message, body: SpoolMessage, queue: Queue): Promise<void> {
  try {
    await queue.send(body, { ...spoolMessageOptions, delaySeconds: SPOOL_REQUEUE_DELAY_SECONDS });
    message.ack();
  } catch (error) {
    // The copy was not sent; keep the original instead (this one does count as a retry).
    console.error({ event: "kopje.spool.requeue.failed", id: message.id, ...errorFields(error) });
    message.retry({ delaySeconds: QUEUE_RETRY_DELAY_SECONDS });
  }
}

// A refused request stays in the Queue, where it counts toward the backlog that bounds spool admission; null (the Store
// cannot tell now) holds it rather than replaying blind.
async function handedOffOrUnknown(digest: string, env: Env, deps: InboxDeps): Promise<boolean | null | "error"> {
  try {
    return await callStore(() => deps.store(env).handedOff(deps.build(env), digest));
  } catch (error) {
    if (error instanceof StoreUnavailableError) {
      return null;
    }
    console.error({ event: "kopje.spool.handoff-check.failed", ...errorFields(error) });
    return "error";
  }
}

async function journal(
  body: SpoolMessage,
  digest: string,
  env: Env,
  deps: InboxDeps,
  config: Config,
): Promise<boolean> {
  try {
    const record = await encodeSpoolRecord(body);
    const limits = { entries: config.CUTOVER_JOURNAL_MAX_ENTRIES, bytes: config.CUTOVER_JOURNAL_MAX_BYTES };
    const result = (await callStore(
      () =>
        deps
          .store(env)
          .journalSpool(deps.build(env), { digest, spooledAt: body.spooledAt, record }, limits) as Promise<unknown>,
    )) as { ok: boolean; code?: string };
    if (!result.ok) {
      console.warn({ event: "kopje.spool.journal.refused", code: result.code });
    }
    return result.ok;
  } catch (error) {
    console.error({ event: "kopje.spool.journal.failed", ...errorFields(error) });
    return false;
  }
}

function isJobsMessage(body: unknown): body is JobsMessage {
  const m = body as Partial<JobsMessage> | null;
  return typeof m === "object" && m !== null && m.kind === "inbound-jobs";
}

function isSpoolMessage(body: unknown): body is SpoolMessage {
  const m = body as Partial<SpoolMessage> | null;
  return typeof m === "object" && m !== null && m.kind === "spool" && m.body instanceof Uint8Array;
}

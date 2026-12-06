import { PUBLISH_ROUND } from "../domain/scheduled-statuses";
import { type CardImagesDeps, cardImagesRound } from "../federation/card-images";
import { ringDoorbell } from "../federation/delivery";
import { type FieldLinksDeps, fieldLinksRound } from "../federation/field-links";
import { requestInboundJobs } from "../federation/inbox";
import { type LinkCardsDeps, linkCardsRound } from "../federation/link-cards";
import { type RemoteMediaDeps, remoteMediaRound } from "../federation/remote-media";
import { reconcileMedia, sweepMedia, type SweepDeps } from "../mastodon/media";
import { envInMaintenance, readConfig } from "../platform/config";
import { DeadlinePassed } from "../platform/deadline";
import { errorFields } from "../platform/error-message";
import type { ImageCodec } from "../platform/images";
import type { MediaProcessorClient, RemoteStillMaker } from "../platform/media-transcoder";
import { callStore } from "../platform/store-client";
import type { StoreResolver } from "../platform/store-client";
import { StoreUnavailableError } from "../platform/store-errors";
import { incomingOrphans, mediaDispatchRound, mediaProbeRound } from "./media-jobs";
import { remoteStillsRound, type RemoteStillsDeps } from "./remote-stills";

// The 5-minute cron. Nothing runs while the env sets maintenance or is invalid; in the Store's own maintenance its
// writes are refused and each task waits for the next run. Each task is its own error boundary.
export type ScheduledDeps = SweepDeps & {
  now: () => number;
  doorbell?: (env: Env) => Promise<void>;
  objectId?: () => string;
};

export async function handleScheduled(env: Env, deps: ScheduledDeps): Promise<void> {
  if (envInMaintenance(env)) {
    return;
  }
  const store = () => deps.store(env);
  await cronStep(
    () => callStore(() => store().recordCronRun(deps.build(env), { now: deps.now() })),
    "kopje.scheduled.cron_marker_failed",
  );
  await cronStep(() => publishScheduled(env, deps), "kopje.scheduled.publish_round_failed");
  await cronStep(
    () => callStore(() => store().announcementRound(deps.build(env), { now: deps.now() })),
    "kopje.scheduled.announcement_round_failed",
  );
  await cronStep(
    () => callStore(() => store().trendsRound(deps.build(env), { now: deps.now() })),
    "kopje.scheduled.trends_round_failed",
  );
  await cronStep(() => endPolls(env, deps), "kopje.scheduled.poll_round_failed");
  await cronStep(() => sweepMedia(env, deps), "kopje.scheduled.media_sweep_failed", false);
  await cronStep(() => reconcileMedia(env, deps), "kopje.scheduled.media_reconcile_failed", false);
  await cronStep(
    () => callStore(() => store().sweepOAuth(deps.build(env), { now: deps.now() })),
    "kopje.scheduled.oauth_sweep_failed",
  );
  await cronStep(
    () => callStore(() => store().pruneActivity(deps.build(env))),
    "kopje.scheduled.activity_prune_failed",
  );
  await cronStep(async () => {
    const pruned = await callStore(() => store().pruneCollectionItems(deps.build(env), { now: deps.now() }));
    if (pruned.syncDue) {
      await requestInboundJobs(env.QUEUE);
    }
  }, "kopje.scheduled.collection_prune_failed");
  await cronStep(
    () => callStore(() => store().refreshDomainCount(deps.build(env))),
    "kopje.scheduled.domain_count_failed",
  );
}

// Run first and on its own, so that no other scheduled work's failure skips it and its failure skips none.
export async function scheduledFieldLinks(env: Env, deps: FieldLinksDeps): Promise<void> {
  await cronRound(env, () => fieldLinksRound(env, deps), "kopje.scheduled.field_links_failed");
}

// On its own, as the field link round is.
export async function scheduledLinkCards(env: Env, deps: LinkCardsDeps): Promise<void> {
  await cronRound(env, () => linkCardsRound(env, deps), "kopje.scheduled.link_cards_failed");
}

// On its own, as the link card round is.
export async function scheduledCardImages(env: Env, deps: CardImagesDeps): Promise<void> {
  await cronRound(env, () => cardImagesRound(env, deps), "kopje.scheduled.card_images_failed");
}

// On its own, as the card image round is.
export async function scheduledRemoteMedia(env: Env, deps: RemoteMediaDeps): Promise<void> {
  await cronRound(env, () => remoteMediaRound(env, deps), "kopje.scheduled.remote_media_failed");
}

// The media processor's rounds, each its own error boundary.
export type MediaRoundsDeps = {
  build: (env: Env) => string;
  store: StoreResolver;
  processor: (env: Env) => MediaProcessorClient | null;
  images: (env: Env) => ImageCodec;
};

export async function scheduledMedia(env: Env, deps: MediaRoundsDeps): Promise<void> {
  const config = readConfig(env);
  const processor = deps.processor(env);
  const round = {
    build: deps.build(env),
    store: deps.store(env),
    bucket: env.MEDIA,
    processor: processor?.uploads ?? null,
    budget: config.ok ? config.config.MEDIA_UPLOAD_MONTHLY_JOBS : 0,
    stills: processor?.stills ?? null,
    images: deps.images(env),
    stillsBudget: config.ok ? config.config.MEDIA_STILL_MONTHLY_JOBS : 0,
  };
  await cronRound(env, () => mediaDispatchRound(round), "kopje.scheduled.media_dispatch_failed");
  await cronRound(env, () => mediaProbeRound(round), "kopje.scheduled.media_probe_failed");
  await cronRound(env, () => incomingOrphans(round), "kopje.scheduled.media_orphans_failed");
}

// On its own, as the remote media round is.
type RemoteStillsRoundDeps = {
  build: (env: Env) => string;
  store: StoreResolver;
  stills: (env: Env) => RemoteStillMaker | null;
  images: (env: Env) => ImageCodec;
  now: () => number;
};

// Workers hand each invocation a fixed env, and readConfig memoizes it, so a change of MAINTENANCE takes effect from
// the next invocation.
export function remoteStillsDeps(env: Env, deps: RemoteStillsRoundDeps): RemoteStillsDeps | null {
  const config = readConfig(env);
  if (!config.ok) {
    return null;
  }
  return {
    build: deps.build(env),
    store: deps.store(env),
    bucket: env.MEDIA,
    stills: deps.stills(env),
    images: deps.images(env),
    budget: config.config.MEDIA_STILL_MONTHLY_JOBS,
    cap: config.config.REMOTE_MEDIA_CACHE_BYTES,
    maintenance: () => envInMaintenance(env),
    now: deps.now,
  };
}

export async function scheduledRemoteStills(env: Env, deps: RemoteStillsRoundDeps): Promise<void> {
  await cronRound(
    env,
    async () => {
      const round = remoteStillsDeps(env, deps);
      return round === null ? null : remoteStillsRound(round);
    },
    "kopje.scheduled.remote_stills_failed",
  );
}

async function cronStep(step: () => Promise<unknown>, event: string, quietRefusal = true): Promise<void> {
  try {
    await step();
  } catch (error) {
    if (!(quietRefusal && error instanceof StoreUnavailableError)) {
      console.error({ event, ...errorFields(error) });
    }
  }
}

// A Store refusal or a passed deadline ends it unlogged, and its items wait for a later tick.
async function cronRound(env: Env, round: () => Promise<unknown>, event: string): Promise<void> {
  if (envInMaintenance(env)) {
    return;
  }
  try {
    await round();
  } catch (error) {
    if (!(error instanceof StoreUnavailableError) && !(error instanceof DeadlinePassed)) {
      console.error({ event, ...errorFields(error) });
    }
  }
}

// One bounded round (RES-6): at most PUBLISH_ROUND, the earliest due first.
export async function publishScheduled(env: Env, deps: ScheduledDeps): Promise<void> {
  const objectId = deps.objectId ?? (() => crypto.randomUUID());
  const objectIds = Array.from({ length: PUBLISH_ROUND }, objectId);
  const round = await callStore(() =>
    deps.store(env).publishScheduled(deps.build(env), { now: deps.now(), objectIds }),
  );
  if (round.failed > 0) {
    console.error({ event: "kopje.scheduled.publish_failed", failed: round.failed });
  }
  if (round.published > 0) {
    await (deps.doorbell ?? ((e: Env) => ringDoorbell(e.QUEUE)))(env);
  }
}

// One bounded round of poll ends and count Updates (RES-6).
export async function endPolls(env: Env, deps: ScheduledDeps): Promise<void> {
  const round = await callStore(() => deps.store(env).pollRound(deps.build(env), { now: deps.now() }));
  if (round.ended > 0 || round.updated > 0) {
    await (deps.doorbell ?? ((e: Env) => ringDoorbell(e.QUEUE)))(env);
  }
}

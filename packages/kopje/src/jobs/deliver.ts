import { decodeKey } from "../domain/actors";
import type { Completion, Confirmation, DeliverySigner } from "../domain/deliveries";
import { CLAIM_LIMIT, INSTANCE_SIGNER } from "../domain/deliveries";
import { COMPLETION_MARGIN_MS, type PostDeps, postActivity, ringDoorbell } from "../federation/delivery";
import { instanceActorKey } from "../federation/federation";
import type { HostResolution } from "../federation/loader";
import { envInMaintenance, readConfig, userKek } from "../platform/config";
import { errorFields } from "../platform/error-message";
import { PACKAGE_VERSION } from "../platform/package-version";
import { callStore, type StoreResolver } from "../platform/store-client";
import { StoreUnavailableError } from "../platform/store-errors";
import { generateRsaKeyPair, type KeyGen } from "../security/key-wrap";
import { createKeyring, type RequestSigning, type Signer } from "../security/keyring";
import { pushRound } from "./push";

// The Worker's side of delivery (domain/deliveries.ts has the Store's): a round claims a bounded batch of due lane
// heads, POSTs them concurrently, and rings once more for the earliest work the Store reports due. The Queue only
// rings, and the cron rings every 5 minutes for anything a lost doorbell left behind; what fails for good is a gave_up
// row in the Store.

export type DeliveryDeps = {
  build: (env: Env) => string;
  store: StoreResolver;
  now: () => number;
  fetch: typeof fetch;
  resolveHost?: (url: URL) => Promise<HostResolution>;
  timeoutMs?: number;
  leaseToken?: () => string;
  keygen?: KeyGen;
};

// 'dropped' when its confirmation refused it (VIS-30).
export type RoundResult = { claimed: number; settled: (Completion["status"] | "dropped")[]; nextDueAt: number | null };

type Dropped = { status: "dropped"; nextDueAt: number | null };

const freshToken = () => crypto.randomUUID();

export async function deliveryRound(env: Env, deps: DeliveryDeps): Promise<RoundResult> {
  const build = deps.build(env);
  const store = deps.store(env);
  const claim = await callStore(() =>
    store.claimDeliveries(build, {
      now: deps.now(),
      leaseToken: (deps.leaseToken ?? freshToken)(),
      limit: CLAIM_LIMIT,
    }),
  );
  if (claim.deliveries.length === 0) {
    return { claimed: 0, settled: [], nextDueAt: claim.nextDueAt };
  }
  const config = readConfig(env);
  const kek = config.ok ? userKek(config.config) : "";
  const keyring = createKeyring(kek);
  // Each signer's key is unwrapped once for this round and dropped with it (DATA-1); only an activity recorded as the
  // instance actor's (a report's Flag) is signed by the instance key (DATA-7).
  const instanceKey = async (actorUri: string): Promise<DeliverySigner> => {
    const key = decodeKey(
      await instanceActorKey((call) => callStore(() => call(store)), build, kek, deps.keygen ?? generateRsaKeyPair),
    );
    return { actorUri, ...key };
  };
  const signers = new Map<string, Promise<Signer | null>>();
  const signerOf = (accountId: string) => {
    let signer = signers.get(accountId);
    if (signer === undefined) {
      const stored = claim.signers[accountId];
      const key =
        accountId === INSTANCE_SIGNER && claim.instanceActor !== null
          ? instanceKey(claim.instanceActor)
          : Promise.resolve(stored);
      signer = key
        .then((found) =>
          found === undefined
            ? null
            : keyring.signerFor({
                keyId: new URL(`${found.actorUri}#main-key`),
                privkey: found.privkey,
                salt: found.salt,
                pubkey: found.pubkey,
              }),
        )
        .catch(() => null);
      signers.set(accountId, signer);
    }
    return signer;
  };
  const origin = new URL(Object.values(claim.signers)[0]?.actorUri ?? claim.instanceActor ?? "https://invalid.").origin;
  const post: PostDeps = {
    fetch: deps.fetch,
    resolveHost: deps.resolveHost,
    timeoutMs: deps.timeoutMs,
    now: deps.now,
    userAgent: `Kopje/${PACKAGE_VERSION} (+${origin}/)`,
  };
  const deadline = claim.leaseUntil - COMPLETION_MARGIN_MS;
  const settled = await Promise.all(
    claim.deliveries.map(async (delivery): Promise<Completion | Dropped | null> => {
      let withheld: Dropped | "stale" | "unconfirmed" | null = null;
      // VIS-30: nothing is sent unless the Store confirms the row under its lease, after the host check; the RFC 9421
      // retry and the reference form after a 413 are confirmed again the same way.
      let referable = false;
      const confirmed = async (method: keyof RequestSigning, form?: "reference") => {
        const signer = await signerOf(delivery.signer);
        if (signer === null) {
          return null;
        }
        let confirmation: Confirmation;
        try {
          confirmation = await callStore(
            async (): Promise<Confirmation> =>
              await store.confirmDelivery(build, {
                id: delivery.id,
                leaseToken: claim.leaseToken,
                now: deps.now(),
                ...(form === undefined ? {} : { form }),
              }),
          );
        } catch (error) {
          console.error({ event: "kopje.delivery.confirm.failed", delivery: delivery.id, ...errorFields(error) });
          withheld = "unconfirmed";
          return null;
        }
        if (confirmation.status === "inline_only") {
          return null;
        }
        if (confirmation.status !== "send") {
          withheld = confirmation.status === "stale" ? "stale" : confirmation;
          return null;
        }
        referable = confirmation.referable;
        const body = confirmation.body;
        const sign = signer[method];
        return (request: Request) => sign(new Request(request, { method: request.method, body }));
      };
      const outcome = await postActivity(post, {
        inbox: delivery.inbox,
        body: "",
        signer: () => confirmed("sign"),
        retry: () => confirmed("retry"),
        reference: {
          ready: () => referable,
          signer: (scheme) => confirmed(scheme === "cavage" ? "sign" : "retry", "reference"),
        },
        deadline,
      });
      if (withheld !== null) {
        return typeof withheld === "string" ? null : withheld;
      }
      try {
        const input = { id: delivery.id, leaseToken: claim.leaseToken, now: deps.now(), outcome };
        return await callStore(async (): Promise<Completion> => {
          const completion = await store.completeDelivery(build, input);
          return completion;
        });
      } catch (error) {
        // OPS-3: the outcome is unknown to the Store. The lease expires and the row is claimed again; a receiver
        // that already has the activity ignores the repeat by its id.
        console.error({ event: "kopje.delivery.complete.failed", delivery: delivery.id, ...errorFields(error) });
        return null;
      }
    }),
  );
  const completions = settled.filter((c): c is Completion | Dropped => c !== null);
  const gaveUp = completions.filter((c) => c.status === "gave_up").length;
  if (gaveUp > 0) {
    console.warn({ event: "kopje.delivery.gave_up", count: gaveUp });
  }
  // The earliest answer is never later than the work really due.
  const due = [
    ...completions.map((c) => c.nextDueAt),
    ...(completions.length < settled.length ? [claim.nextDueAt] : []),
  ].filter((at): at is number => at !== null);
  return {
    claimed: claim.deliveries.length,
    settled: completions.map((c) => c.status),
    nextDueAt: due.length === 0 ? null : Math.min(...due),
  };
}

// One round however many doorbells arrived (RES-6), with one round of Web Push beside it; in maintenance nothing is
// claimed or counted (RES-5).
export async function handleDoorbells(messages: readonly Message[], env: Env, deps: DeliveryDeps): Promise<void> {
  if (envInMaintenance(env)) {
    ackAll(messages);
    return;
  }
  const due = (
    await Promise.all([
      nextDueOf(() => deliveryRound(env, deps), "kopje.delivery.round.failed"),
      nextDueOf(() => pushRound(env, deps), "kopje.push.round.failed"),
    ])
  ).filter((at): at is number => at !== null);
  try {
    if (due.length > 0) {
      await ringDoorbell(env.QUEUE, (Math.min(...due) - deps.now()) / 1000);
    }
  } catch (error) {
    console.error({ event: "kopje.delivery.doorbell.failed", ...errorFields(error) });
  }
  ackAll(messages);
}

// The doorbell is acked whatever happened: the cron resumes, and a retry would only repeat it.
async function nextDueOf(round: () => Promise<{ nextDueAt: number | null }>, event: string): Promise<number | null> {
  try {
    return (await round()).nextDueAt;
  } catch (error) {
    if (!(error instanceof StoreUnavailableError)) {
      console.error({ event, ...errorFields(error) });
    }
    return null;
  }
}

function ackAll(messages: readonly Message[]): void {
  for (const message of messages) {
    message.ack();
  }
}

export async function scheduledDeliveries(env: Env, deps: DeliveryDeps): Promise<void> {
  if (envInMaintenance(env)) {
    return;
  }
  try {
    await callStore(() => deps.store(env).sweepDeliveries(deps.build(env), { now: deps.now() }));
  } catch (error) {
    if (error instanceof StoreUnavailableError) {
      return;
    }
    console.error({ event: "kopje.delivery.sweep.failed", ...errorFields(error) });
  }
  await ringDoorbell(env.QUEUE);
}

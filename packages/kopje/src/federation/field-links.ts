import { FIELD_LINK_HOLD_MS, type FieldLinksClaim, type FieldLinksFence } from "../domain/field-links";
import { DeadlinePassed, inTime } from "../platform/deadline";
import { outputMaxUnits, type PageScan, SCAN_LIMITS, type ScanLimits } from "../platform/html-scan";
import { PACKAGE_VERSION } from "../platform/package-version";
import { storeRpc } from "../platform/store-client";
import { LOCAL_FIELDS, REMOTE_VERIFIED_SHOWN } from "../platform/stored-bounds";
import type { InboxDeps } from "./inbox";
import { dnsCheckHost } from "./loader";
import {
  admittedHops,
  fetchWebPage,
  probeRedirect,
  REDIRECT_PROBE_TIMEOUT_MS,
  WEB_PAGE_MAX_REDIRECTS,
  WEB_PAGE_PAIR_MAX_STORE_CALLS,
  WEB_PAGE_PAIR_MAX_SUBREQUESTS,
  WEB_PAGE_TIMEOUT_MS,
  type WebPageBudget,
  type WebPageDeps,
  type WebPageFailure,
} from "./web-page";

// The Worker's part of verifying profile links, local (domain/field-links.ts) and remote (remote-field-links.ts),
// as Mastodon 4.5.11's VerifyLinkService (verify_link_service.rb), through the web-page sink (NET-3), RES-6.
//   - An <a> or <link> rel=me whose href equals the link back ASCII case-insensitively verifies (:31); else the first
//     such href is HEADed without following and verifies when the raw Location is exactly the link back (:36, :40-48).
//   - After a <table>, the scan's first rel=me may not be Mastodon's, so nothing is HEADed there.
//   - Every hop's domain policy is a Store write, read before and after its DNS check, so nothing starts once
//     maintenance is entered.
//   - Logs carry the event, the sink's failure kind and reason, skipped contexts and counts, and the hostname only.

export const FIELD_LINK_ROUND_MS = 60_000;
const FIELD_LINK_FINISH_MS = 10_000;
export const FIELD_LINK_CHECKS_MS = FIELD_LINK_ROUND_MS - FIELD_LINK_FINISH_MS;
if (FIELD_LINK_HOLD_MS < 2 * FIELD_LINK_ROUND_MS) {
  throw new Error("FIELD_LINK_HOLD_MS must be at least twice a field link round");
}
// One value's check at its ceiling fits the checks window, so a round checks at least one value and a save's values
// are all checked within LOCAL_FIELDS claims.
if (WEB_PAGE_TIMEOUT_MS + REDIRECT_PROBE_TIMEOUT_MS >= FIELD_LINK_CHECKS_MS) {
  throw new Error("a field link check at its ceiling must fit the checks' window");
}
// The budgets below are per LOCAL_FIELDS values; a remote claim's values are at most REMOTE_VERIFIED_SHOWN.
if (REMOTE_VERIFIED_SHOWN > LOCAL_FIELDS) {
  throw new Error("REMOTE_VERIFIED_SHOWN must not pass LOCAL_FIELDS");
}
export const FIELD_LINK_SUBREQUESTS = LOCAL_FIELDS * WEB_PAGE_PAIR_MAX_SUBREQUESTS;
export const FIELD_LINK_STORE_CALLS = LOCAL_FIELDS * WEB_PAGE_PAIR_MAX_STORE_CALLS;
export const FIELD_LINK_ADMISSIONS = LOCAL_FIELDS * (WEB_PAGE_MAX_REDIRECTS + 2);
const FIELD_LINK_SCAN: Partial<ScanLimits> = Object.freeze({ links: 0, metas: 0, jsonLd: 0 });
export const FIELD_LINK_OUTPUT_MAX_UNITS = outputMaxUnits({ ...SCAN_LIMITS, ...FIELD_LINK_SCAN });

type Sink = { fetchWebPage: typeof fetchWebPage; probeRedirect: typeof probeRedirect };

export type FieldLinksDeps = InboxDeps & {
  // Tests only.
  sink?: Sink;
};

export type FieldLinksRound = {
  claimed: boolean;
  target: "local" | "remote" | null;
  expired: number;
  verified: number;
  unchecked: number;
  finished: boolean;
  givenUp: number;
};

type Outcome = "verified" | "unverified" | "unchecked";

const asciiLower = (value: string) => value.replace(/[A-Z]+/g, (upper) => upper.toLowerCase());

function logged(failure: WebPageFailure, step: "get" | "head"): void {
  console.log({
    event: "kopje.field_links.unverified",
    step,
    kind: failure.kind,
    reason: failure.reason ?? null,
    host: failure.host,
  });
}

function skippedContexts(scan: PageScan): string[] {
  const contexts: [boolean, string][] = [
    [scan.relMeAfterNoscript, "noscript"],
    [scan.relMeAfterSelect, "select"],
    [scan.relMeAfterForeign, "foreign"],
    [scan.relMeAfterLongRel, "long_rel"],
    [scan.relMeInTemplate, "template"],
    [scan.relMeWithFrameset, "frameset"],
    [scan.relMeOrderAfterTable, "table"],
  ];
  return contexts.filter(([set]) => set).map(([, name]) => name);
}

async function checkLink(
  sink: Sink,
  value: string,
  linkBack: string,
  web: WebPageDeps,
  budget: WebPageBudget,
  admissionFailed: () => boolean,
): Promise<Outcome> {
  const spent = (failure: WebPageFailure): Outcome =>
    admissionFailed() || failure.kind === "budget" || (failure.kind === "timeout" && web.now() >= budget.deadline)
      ? "unchecked"
      : "unverified";
  const page = await sink.fetchWebPage(value, web, { budget, scan: FIELD_LINK_SCAN });
  if (!page.ok) {
    logged(page, "get");
    return spent(page);
  }
  const back = asciiLower(linkBack);
  if (page.scan.relMe.some((href) => href !== null && asciiLower(href) === back)) {
    return "verified";
  }
  // The final URL's hostname only (DATA-5).
  const unverified = (): Outcome => {
    const contexts = skippedContexts(page.scan);
    if (contexts.length > 0) {
      console.log({
        event: "kopje.field_links.rel_me_skipped",
        host: new URL(page.finalUrl).hostname,
        contexts,
        dropped: page.scan.dropped.relMe,
      });
    }
    return "unverified";
  };
  const first = page.scan.relMe[0];
  // html-scan.ts relMeOrderAfterTable.
  if (first === undefined || first === null || page.scan.relMeOrderAfterTable) {
    return unverified();
  }
  const probe = await sink.probeRedirect(first, web, { budget });
  if (!probe.ok) {
    logged(probe, "head");
    const outcome = spent(probe);
    return outcome === "unverified" ? unverified() : outcome;
  }
  return probe.location === linkBack ? "verified" : unverified();
}

// A Store refusal surfaces as StoreUnavailableError; the open claim is claimed again after its hold.
export async function fieldLinksRound(env: Env, deps: FieldLinksDeps): Promise<FieldLinksRound> {
  const build = deps.build(env);
  const rpc = storeRpc(deps.store, env);
  const start = deps.now();
  const end = start + FIELD_LINK_ROUND_MS;
  const deadline = start + FIELD_LINK_CHECKS_MS;
  const round: FieldLinksRound = {
    claimed: false,
    target: null,
    expired: 0,
    verified: 0,
    unchecked: 0,
    finished: false,
    givenUp: 0,
  };
  // The RPC stub types a union of results as a union of promises: the operation's own type is restored.
  const claim: FieldLinksClaim = await inTime(
    () => rpc((s) => s.claimFieldLinks(build, { now: deps.now() }) as Promise<FieldLinksClaim>),
    deadline,
    deps.now,
  );
  round.givenUp = claim.givenUp;
  round.expired = claim.expired;
  if (claim.givenUp > 0 || claim.expired > 0) {
    console.log({ event: "kopje.field_links.given_up", accounts: claim.givenUp, expired: claim.expired });
  }
  if (claim.kind !== "claimed") {
    return round;
  }
  round.claimed = true;
  round.target = claim.target;
  const fence: FieldLinksFence =
    claim.target === "local"
      ? { target: "local", accountId: claim.accountId, token: claim.token, epoch: claim.epoch }
      : { target: "remote", accountId: claim.accountId, token: claim.token, generation: claim.generation };
  const dns = deps.loader.checkHost ?? dnsCheckHost;
  // The instance's origin, never the link back's.
  const userAgent = `Kopje/${PACKAGE_VERSION} (+${claim.origin}/)`;
  const budget: WebPageBudget = { subrequests: FIELD_LINK_SUBREQUESTS, storeCalls: FIELD_LINK_STORE_CALLS, deadline };
  const sink = deps.sink ?? { fetchWebPage, probeRedirect };
  let unchecked = 0;
  for (const [i, value] of claim.values.entries()) {
    if (deps.now() >= deadline) {
      unchecked += claim.values.length - i;
      break;
    }
    const admission = admittedHops((host) => rpc((s) => s.webHopRefused(build, { host })), dns);
    const web: WebPageDeps = { fetch: deps.loader.fetch, ...admission.web, userAgent, now: deps.now };
    const outcome = await checkLink(sink, value, claim.linkBack, web, budget, admission.failed);
    if (outcome === "unchecked") {
      unchecked++;
      continue;
    }
    let recorded: { held: boolean; recorded: boolean };
    try {
      recorded = await inTime(
        () =>
          rpc((s) => s.recordFieldLink(build, { ...fence, value, verified: outcome === "verified", now: deps.now() })),
        deadline,
        deps.now,
      );
    } catch (error) {
      if (!(error instanceof DeadlinePassed)) {
        throw error;
      }
      unchecked += claim.values.length - i;
      break;
    }
    if (!recorded.held) {
      return round;
    }
    round.verified += recorded.recorded ? 1 : 0;
  }
  round.unchecked = unchecked;
  const finished = await inTime(
    () => rpc((s) => s.finishFieldLinks(build, { ...fence, now: deps.now() })),
    end,
    deps.now,
  );
  round.finished = finished.held;
  return round;
}

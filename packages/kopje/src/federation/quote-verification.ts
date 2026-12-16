import type { QuoteCase, QuoteCheck, QuoteEvidence } from "../core/quotes";
import { coreStore } from "../db/core-store";
import { sameOrigin } from "../platform/http-url";
import { logWarn } from "../platform/log";
import { federateState } from "./fanout";
import { DocumentRefused, instanceLoader } from "./loader";
import { linkIdOf } from "./quote-notes";
import { resolveRemote } from "./remote";

type HeldCase = QuoteCase & { quoted: NonNullable<QuoteCase["quoted"]> };

const REFUSED: QuoteEvidence = { state: "unauthorized", stampUri: null };
const GONE: ReadonlySet<number> = new Set([404, 410]);

export function isQuoteCheck(body: unknown): body is QuoteCheck {
  const message = body as Partial<QuoteCheck> | null;
  return (
    message?.kind === "verify-quote" &&
    typeof message.domain === "string" &&
    typeof message.statusId === "string" &&
    (message.stampUri === null || typeof message.stampUri === "string")
  );
}

function vouches(document: unknown, stampUri: string, { quoting, quoted, quotedAuthorUri }: HeldCase): boolean {
  const stamp = (document ?? {}) as Record<string, unknown>;
  const types: unknown[] = Array.isArray(stamp.type) ? (stamp.type as unknown[]) : [stamp.type];
  return (
    types.includes("QuoteAuthorization") &&
    linkIdOf(stamp.id) === stampUri &&
    linkIdOf(stamp.attributedTo) === quotedAuthorUri &&
    linkIdOf(stamp.interactingObject) === quoting.uri &&
    linkIdOf(stamp.interactionTarget) === quoted.uri
  );
}

async function stampEvidence(env: Env, held: HeldCase, stampUri: string): Promise<QuoteEvidence | null> {
  if (!sameOrigin(stampUri, held.quotedAuthorUri)) {
    return REFUSED;
  }
  try {
    const { document } = await instanceLoader(env)(stampUri);
    return vouches(document, stampUri, held) ? { state: "accepted", stampUri } : REFUSED;
  } catch (error) {
    const gone = error instanceof DocumentRefused && GONE.has(error.status);
    return gone ? { state: "revoked", stampUri: null } : null;
  }
}

function evidenceOf(env: Env, held: HeldCase, stampUri: string | null): Promise<QuoteEvidence | null> {
  const { quoting, quoted } = held;
  if (quoted.account_id === quoting.account_id) {
    return Promise.resolve({ state: "accepted", stampUri: null });
  }
  return stampUri === null ? Promise.resolve(null) : stampEvidence(env, held, stampUri);
}

async function heldCase(env: Env, check: QuoteCheck): Promise<HeldCase | null> {
  const store = coreStore(env);
  let found = await store.quoteCase(check.statusId);
  if (found !== null && found.quoted === null && found.quoting.quote_uri !== null) {
    await resolveRemote(env, found.quoting.quote_uri, check.domain, null, "nothing");
    found = await store.quoteCase(check.statusId);
  }
  return found === null || found.quoted === null ? null : { ...found, quoted: found.quoted };
}

async function verify(env: Env, check: QuoteCheck): Promise<void> {
  const held = await heldCase(env, check);
  if (held === null) {
    return;
  }
  const { quoting, quoted } = held;
  const evidence = quoted.is_local === 1 ? null : await evidenceOf(env, held, check.stampUri);
  if (quoted.is_local === 0 && evidence === null) {
    return;
  }
  const approved = quoting.quote_state === "accepted";
  const settled = await coreStore(env).settleQuote({ statusId: quoting.id, quoteUri: quoted.uri, evidence });
  if (settled !== null && settled.is_local === 1 && settled.quote_state === "accepted" && !approved) {
    await federateState(env, settled);
  }
}

export async function verifyQuote(env: Env, check: QuoteCheck): Promise<void> {
  try {
    await verify(env, check);
  } catch (error) {
    logWarn("kopje.quote.unverified", { message: error instanceof Error ? error.message : "unknown" });
  }
}

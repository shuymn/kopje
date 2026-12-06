import { preloadedContexts } from "@fedify/fedify";
import jsonld from "jsonld/dist/jsonld.esm.js";

// Mastodon 4.7.5's compaction of an LD-signed body as jsonld.js computes it, with Fedify's preloaded contexts and no
// fetch: JsonLdHelper#compact under full_context (the signature put back as received), patch_for_forwarding! and
// check_jsonld_limits! as JavaScript copies (json_ld_helper.rb). #1717's form 4 holds Kopje's reading to it.

type Json = Record<string, unknown>;

const PUBLIC_IRI = "https://www.w3.org/ns/activitystreams#Public";

const documentLoader = (url: string) =>
  Object.hasOwn(preloadedContexts, url)
    ? Promise.resolve({ contextUrl: null, document: preloadedContexts[url], documentUrl: url })
    : Promise.reject(new Error(`not preloaded: ${url}`));

const isMap = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

// The values check_jsonld_limits! counts (each object, array and scalar), or Infinity for a key it refuses.
export function jsonValues(value: unknown): number {
  let values = 0;
  const pending = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    values++;
    if (Array.isArray(next)) {
      pending.push(...(next as unknown[]));
    } else if (isMap(next)) {
      if (["@graph", "@included", "@reverse"].some((key) => Object.hasOwn(next, key))) {
        return Infinity;
      }
      pending.push(...Object.values(next));
    }
  }
  return values;
}

// patch_for_forwarding! (Mastodon 4.7; 5.0 removed it): each member of the body as received but @context and signature,
// an object into an object and an array element by element, stopping at the first array whose length the compaction
// changed.
export function patch(received: Json, compacted: Json): void {
  for (const [key, value] of Object.entries(received)) {
    if (key === "@context" || key === "signature" || value === null || !Object.hasOwn(compacted, key)) {
      continue;
    }
    const written = compacted[key];
    if (isMap(value) && isMap(written)) {
      patch(value, written);
    } else if (Array.isArray(value)) {
      const items: unknown[] = Array.isArray(written) ? (written as unknown[]) : [written];
      if (items.length !== value.length) {
        return;
      }
      compacted[key] = (value as unknown[]).map((item, at) => {
        const given = items[at];
        if (isMap(item) && isMap(given)) {
          patch(item, given);
          return given;
        }
        return item === PUBLIC_IRI && given === "as:Public" ? item : given;
      });
    } else if (value === PUBLIC_IRI && written === "as:Public") {
      compacted[key] = value;
    }
  }
}

// A value's Ruby class as JSON.parse gives it, which safe_for_forwarding? compares (instance_of?): true and false are
// classes of their own, and a number is an Integer or a Float.
function rubyClass(value: unknown): string {
  if (value === null || value === undefined) {
    return "NilClass";
  }
  if (typeof value === "number") {
    return Number.isInteger(value) ? "Integer" : "Float";
  }
  if (typeof value === "boolean") {
    return String(value);
  }
  return Array.isArray(value) ? "Array" : typeof value;
}

const rubyEqual = (a: unknown, b: unknown): boolean =>
  Array.isArray(a)
    ? Array.isArray(b) && a.length === b.length && a.every((item, at) => rubyEqual(item, b[at]))
    : isMap(a)
      ? isMap(b) &&
        Object.keys(a).length === Object.keys(b).length &&
        Object.keys(a).every((key) => Object.hasOwn(b, key) && rubyEqual(a[key], b[key]))
      : (a ?? null) === (b ?? null);

// safe_for_forwarding? (Mastodon 4.7; 5.0 removed it): whether every member of the body as received but @context and
// signature is the patched compaction's, of the same class and equal, an object into an object and an array element by
// element (Ruby's zip, the compaction's missing elements nil, as a member the compaction lacks is nil: an own member
// only, so that `constructor` or `__proto__` reads nothing inherited). Where it is not, 4.7 drops the signature from
// what its handler reads. Its limit: numbers are compared as JavaScript reads them, so that 1 and 1.0 are one Integer
// and two integers past 2^53 that parse to the same double are equal, where Ruby tells both apart; Ruby's own
// safe_for_forwarding? decided every pair of the fixtures alike (285 of 285, each checked in
// inbox-signed-forms.test.ts).
export function safeForForwarding(received: Json, compacted: Json): boolean {
  return Object.entries(received).every(([key, value]) => {
    if (key === "@context" || key === "signature") {
      return true;
    }
    const written = Object.hasOwn(compacted, key) ? compacted[key] : undefined;
    if (rubyClass(value) !== rubyClass(written)) {
      return false;
    }
    if (isMap(value)) {
      return safeForForwarding(value, written as Json);
    }
    if (Array.isArray(value)) {
      const items = written as unknown[];
      return value.every((item, at) => {
        const given = at < items.length ? items[at] : undefined;
        return isMap(item) ? isMap(given) && safeForForwarding(item, given) : rubyEqual(item, given);
      });
    }
    return rubyEqual(value, written);
  });
}

// The compaction under `fullContext` with the signature put back as received (JsonLdHelper#compact); undefined where
// jsonld.js refuses the body.
async function compacted(received: Json, fullContext: unknown): Promise<Json | undefined> {
  const { signature, ...unsigned } = received;
  const written = await jsonld.compact(unsigned, fullContext as never, { documentLoader }).catch(() => undefined);
  return written === undefined ? undefined : { ...(written as Json), signature };
}

// The compaction, patched; undefined where jsonld.js refuses the body.
export async function compactedAndPatched(received: Json, fullContext: unknown): Promise<Json | undefined> {
  const reading = await compacted(received, fullContext);
  if (reading !== undefined) {
    patch(received, reading);
  }
  return reading;
}

// Mastodon's reading (process_activity_service.rb:23-38, 71): the compaction where check_jsonld_limits! passes the
// body before it and the compaction after it, then patched; undefined where Mastodon reads the body as received.
export async function mastodonCompaction(received: Json, fullContext: unknown): Promise<Json | undefined> {
  if (jsonValues(received) > 1_000) {
    return undefined;
  }
  const reading = await compacted(received, fullContext);
  if (reading === undefined || jsonValues(reading) > 1_000) {
    return undefined;
  }
  patch(received, reading);
  return reading;
}

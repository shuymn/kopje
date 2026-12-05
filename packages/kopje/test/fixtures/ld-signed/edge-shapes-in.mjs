// The input of readings.rb for edge-shapes.json: every edge shape's body, Fedify's preloaded copy of each context the
// bodies name, and the URLs that serve no context (`absent`, read as a fetch that fails): each string a body gives a
// nested @context that is no carried context, resolved against each carried context's URL in its https: and http:
// spellings (json-ld resolves it against the context that holds it). Run as edge-shapes.mjs says.

import { preloadedContexts } from "@fedify/fedify";

import { edgeShapes } from "./edge-shapes.mjs";
import { PROOF_SHAPE_CONTEXTS } from "./proof-shapes.mjs";

const urls = [...new Set(Object.values(PROOF_SHAPE_CONTEXTS).flat())];
const contexts = Object.fromEntries(urls.map((url) => [url, preloadedContexts[url]]));
const bodies = edgeShapes().map((shape) => shape.body);

/** @type {Set<string>} */
const nested = new Set();
/** @param {unknown} value */
function named(value) {
  if (Array.isArray(value)) {
    value.forEach(named);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, member] of Object.entries(value)) {
      for (const context of key === "@context" ? [member].flat() : []) {
        if (typeof context === "string" && !(context in contexts)) {
          nested.add(context);
        }
      }
      named(member);
    }
  }
}
named(bodies);
const bases = urls.flatMap((url) => [url, url.replace(/^https:/, "http:")]);
/** @type {Set<string>} */
const absent = new Set();
for (const reference of nested) {
  for (const base of bases) {
    const url = new URL(reference, base).href;
    if (!bases.includes(url)) {
      absent.add(url);
    }
  }
}
console.log(JSON.stringify({ contexts, absent: [...absent], bodies }));

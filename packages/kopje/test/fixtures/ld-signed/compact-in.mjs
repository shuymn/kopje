// The input of compact.rb: the entries of each file named (capture.rb's, fedify.mjs's or forms.mjs's output, each a
// JSON array of { name, sender?, received }), in order, with Fedify's preloaded copy of each context URL a body names
// (`contexts`) and the URLs a body names that Fedify does not preload (`absent`, read as a fetch that fails), which
// carried-contexts.rb serves in place of Mastodon's fetch, so that the reading runs with no network. Run as compact.rb
// says.

import { preloadedContexts } from "@fedify/fedify";

// Node's own process and fs, typed here: the fixtures are type-checked without Node's types.
/** @type {{ argv: string[] }} */
const nodeProcess = Reflect.get(globalThis, "process");
/** @type {{ readFileSync: (path: string, encoding: "utf8") => string }} */
const fs = await import(["node", "fs"].join(":"));

/** @type {{ name: string, sender?: string, received: Record<string, unknown> }[]} */
const entries = nodeProcess.argv
  .slice(2)
  .flatMap((file) => /** @type {typeof entries} */ (JSON.parse(fs.readFileSync(file, "utf8"))));

/** @type {Set<string>} */
const urls = new Set();
/** @param {unknown} value */
function named(value) {
  if (Array.isArray(value)) {
    value.forEach(named);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, member] of Object.entries(value)) {
      if (key === "@context") {
        for (const context of Array.isArray(member) ? member : [member]) {
          if (typeof context === "string") {
            urls.add(context);
          }
        }
      }
      named(member);
    }
  }
}
entries.forEach((entry) => named(entry.received));

const listed = [...urls];
const contexts = Object.fromEntries(
  listed.filter((url) => url in preloadedContexts).map((url) => [url, preloadedContexts[url]]),
);
const absent = listed.filter((url) => !(url in preloadedContexts));
console.log(JSON.stringify({ contexts, absent, entries }));

// The input of compact.rb and effects.rb: `compact-in.mjs <stage> [--signer <actor>] <file>...`, the entries of each
// file named (capture.rb's, fedify.mjs's or forms.mjs's output, each a JSON array of { name, sender?, received }), in
// order, each given its signer (the one named, or else the actor its body names, as a sender's own delivery), with
// Fedify's preloaded copy of each context URL a body names (`contexts`), the URLs of ABSENT a body names (`absent`,
// read as a fetch that fails), the stage, and expected-errors.json (`expected`), which carried-contexts.rb and
// expectations.rb read, so that the reading runs with no network. A body naming a context URL that is neither is an
// error. Run as compact.rb and effects.rb say.

import { preloadedContexts } from "@fedify/fedify";

import expected from "./expected-errors.json" with { type: "json" };

// The context URLs a body names on purpose that serve no context (forms.mjs's "an unknown context URL").
const ABSENT = ["https://unknown.example/context.jsonld"];

// Node's own process and fs, typed here: the fixtures are type-checked without Node's types.
/** @type {{ argv: string[], exitCode?: number }} */
const nodeProcess = Reflect.get(globalThis, "process");
/** @type {{ readFileSync: (path: string, encoding: "utf8") => string }} */
const fs = await import(["node", "fs"].join(":"));

const [stage = "", ...rest] = nodeProcess.argv.slice(2);
const signerAt = rest.indexOf("--signer");
const signer = signerAt === -1 ? undefined : rest[signerAt + 1];
const files = signerAt === -1 ? rest : rest.filter((_, at) => at !== signerAt && at !== signerAt + 1);

/** @typedef {{ name: string, sender?: string, signer?: string, received: Record<string, unknown> }} Entry */
/** @type {Entry[]} */
const entries = files.flatMap((file) => /** @type {Entry[]} */ (JSON.parse(fs.readFileSync(file, "utf8"))));
for (const entry of entries) {
  const actor = entry.received.actor;
  entry.signer = signer ?? (typeof actor === "string" ? actor : undefined) ?? "https://mastodon.example/users/owner";
}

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
const unknown = listed.filter((url) => !(url in preloadedContexts) && !ABSENT.includes(url));
if (stage === "" || files.length === 0 || unknown.length > 0) {
  throw new Error(
    `usage: compact-in.mjs <stage> [--signer <actor>] <file>...; contexts not carried: ${unknown.join(", ")}`,
  );
}
const contexts = Object.fromEntries(
  listed.filter((url) => url in preloadedContexts).map((url) => [url, preloadedContexts[url]]),
);
const absent = listed.filter((url) => ABSENT.includes(url));
console.log(JSON.stringify({ stage, expected, contexts, absent, entries }));

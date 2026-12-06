// The input of retractions.rb for retractions.json: every retraction entry, Fedify's preloaded copy of each context the
// entries or Mastodon's full_context name, and expected-errors.json. Run as retractions.mjs says.

import { preloadedContexts } from "@fedify/fedify";

import expected from "./expected-errors.json" with { type: "json" };
import { retractionEntries } from "./retractions.mjs";

const urls = [
  "https://www.w3.org/ns/activitystreams",
  "https://w3id.org/security/v1",
  "https://www.w3.org/ns/cid/v1",
  "https://purl.archive.org/socialweb/webfinger",
];
const contexts = Object.fromEntries(urls.map((url) => [url, preloadedContexts[url]]));
console.log(JSON.stringify({ expected, contexts, absent: [], entries: retractionEntries() }));

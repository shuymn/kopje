// The input of readings.rb for edge-shapes.json: every edge shape's body and name, Fedify's preloaded copy of each
// context the bodies name, the stage, expected-errors.json, and ABSENT (`absent`, read as a fetch that fails). Run as
// edge-shapes.mjs says.

import { preloadedContexts } from "@fedify/fedify";

import { edgeShapes } from "./edge-shapes.mjs";
import expected from "./expected-errors.json" with { type: "json" };
import { PROOF_SHAPE_CONTEXTS } from "./proof-shapes.mjs";

// The URLs json-ld asks for where a proof gives @context a string that is no context ("x", "@id",
// "https://mastodon.example/p"), resolved against the context that holds it, which serve no context.
const ABSENT = [
  "http://www.w3.org/ns/@id",
  "http://www.w3.org/ns/x",
  "https://mastodon.example/p",
  "https://w3id.org/security/data-integrity/@id",
  "https://w3id.org/security/data-integrity/x",
];

const urls = [...new Set(Object.values(PROOF_SHAPE_CONTEXTS).flat())];
const contexts = Object.fromEntries(urls.map((url) => [url, preloadedContexts[url]]));
const shapes = edgeShapes();
console.log(
  JSON.stringify({
    stage: "edge-shapes",
    expected,
    contexts,
    absent: ABSENT,
    names: shapes.map((shape) => shape.name),
    bodies: shapes.map((shape) => shape.body),
  }),
);

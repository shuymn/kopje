// The input of readings.rb for proof-shapes.json: every proof shape's body and name (its context and its proof, as
// ld-signed-proof-shapes.test.ts labels it), Fedify's preloaded copy of each context the bodies name, the stage and
// expected-errors.json. Run as proof-shapes.mjs says.

import { preloadedContexts } from "@fedify/fedify";

import expected from "./expected-errors.json" with { type: "json" };
import { PROOF_SHAPE_CONTEXTS, proofShapeBody, proofShapes } from "./proof-shapes.mjs";

const urls = [...new Set(Object.values(PROOF_SHAPE_CONTEXTS).flat())];
const contexts = Object.fromEntries(urls.map((url) => [url, preloadedContexts[url]]));
const shapes = proofShapes();
console.log(
  JSON.stringify({
    stage: "proof-shapes",
    expected,
    contexts,
    names: shapes.map((shape) => `${shape.context} ${JSON.stringify(shape.proof)}`),
    bodies: shapes.map(proofShapeBody),
  }),
);

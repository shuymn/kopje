// The input of readings.rb for sensitive-shapes.json: every sensitive shape's body and name, Fedify's preloaded copy of
// each context the bodies name, the stage and expected-errors.json. Run as sensitive-shapes.mjs says.

import { preloadedContexts } from "@fedify/fedify";

import expected from "./expected-errors.json" with { type: "json" };
import { sensitiveShapes, sensitiveShapeText } from "./sensitive-shapes.mjs";

const urls = ["https://www.w3.org/ns/activitystreams", "https://w3id.org/security/v1"];
const contexts = Object.fromEntries(urls.map((url) => [url, preloadedContexts[url]]));
const shapes = sensitiveShapes();
const head = { stage: "sensitive-shapes", expected, contexts, names: shapes.map((shape) => shape.name) };
// Each body as its text, so that a float 0 stays one.
console.log(`${JSON.stringify(head).slice(0, -1)},"bodies":[${shapes.map(sensitiveShapeText).join(",")}]}`);

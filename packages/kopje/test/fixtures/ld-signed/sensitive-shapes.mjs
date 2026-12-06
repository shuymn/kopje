// LD-signed Notes whose context defines `sensitive` otherwise than full_context (inbox-signed-forms.test.ts).
// sensitive-shapes.json holds Mastodon 5.0.0's reading of each, in this order, and sensitive-shapes-4.7.7.json 4.7.7's
// (the same command with the v4.7.7 image). To capture it, from packages/kopje:
//
//   node test/fixtures/ld-signed/sensitive-shapes-in.mjs > sensitive-shapes-in.json
//   docker run --rm --network none -v "$PWD/test/fixtures/ld-signed:/f:ro" -v "$PWD:/w" --entrypoint bundle \
//     ghcr.io/mastodon/mastodon:v5.0.0 exec ruby /f/readings.rb /w/sensitive-shapes-in.json sensitive \
//     > test/fixtures/ld-signed/sensitive-shapes.json

const AS = "https://www.w3.org/ns/activitystreams";
const SEC = "https://w3id.org/security/v1";
const BOB = "https://mastodon.example/users/bob";
const XSD = "http://www.w3.org/2001/XMLSchema#";

const DEFINITIONS = {
  "typed @id": { "@id": "as:sensitive", "@type": "@id" },
  "typed @id, a set": { "@id": "as:sensitive", "@type": "@id", "@container": "@set" },
  "a list": { "@id": "as:sensitive", "@container": "@list" },
  "typed @id, a list": { "@id": "as:sensitive", "@type": "@id", "@container": "@list" },
  "typed as a boolean": { "@id": "as:sensitive", "@type": `${XSD}boolean` },
  "typed as a string": { "@id": "as:sensitive", "@type": `${XSD}string` },
  // Mastodon's json-ld raises on a datatype given as a compact IRI over a prefix of the ActivityStreams context, and
  // Mastodon reads the body as received.
  "typed as xsd:boolean": { "@id": "as:sensitive", "@type": "xsd:boolean" },
};

/** @typedef {keyof typeof DEFINITIONS} SensitiveDefinition */
/** @typedef {{ definition: SensitiveDefinition, value: string, name: string, given: unknown }} SensitiveShape */

// Mastodon's boolean column takes a float 0 as true and an integer 0 as false. JSON.stringify writes no float 0, so
// sensitiveShapeText writes this marker as 0.0.
const FLOAT_ZERO = "float zero, written 0.0";

/** @type {[string, unknown][]} */
const VALUES = [
  ["false", false],
  ["true", true],
  ["0", 0],
  ["0.0", FLOAT_ZERO],
  ["1", 1],
  ['"false"', "false"],
  ['"x"', "x"],
  ["an IRI", `${BOB}/sensitive`],
  ["a node", { id: `${BOB}/sensitive` }],
  ["[]", []],
  ["[null]", [null]],
  ["[false]", [false]],
  ["[true]", [true]],
  ["[false, false]", [false, false]],
];

// In the order of sensitive-shapes.json.
/** @returns {SensitiveShape[]} */
export function sensitiveShapes() {
  return /** @type {SensitiveDefinition[]} */ (Object.keys(DEFINITIONS)).flatMap((definition) =>
    VALUES.map(([value, given]) => ({
      definition,
      value,
      name: `${definition}, given ${value}`,
      given,
    })),
  );
}

/** @param {SensitiveShape} shape */
export function sensitiveShapeText(shape) {
  return JSON.stringify(shapeBody(shape)).replace(JSON.stringify(FLOAT_ZERO), "0.0");
}

/** @param {SensitiveShape} shape */
export function sensitiveShapeBody(shape) {
  return /** @type {Record<string, unknown>} */ (JSON.parse(sensitiveShapeText(shape)));
}

/** @param {SensitiveShape} shape */
function shapeBody({ definition, given }) {
  return {
    "@context": [AS, SEC, { sensitive: DEFINITIONS[definition] }],
    id: `${BOB}/statuses/sensitive/activity`,
    type: "Create",
    actor: BOB,
    to: [`${AS}#Public`],
    object: {
      id: `${BOB}/statuses/sensitive`,
      type: "Note",
      attributedTo: BOB,
      content: "<p>a picture</p>",
      published: "2026-11-17T12:00:00Z",
      to: [`${AS}#Public`],
      sensitive: given,
      attachment: [{ type: "Document", mediaType: "image/png", url: "https://mastodon.example/media/5.png" }],
    },
    signature: {
      type: "RsaSignature2017",
      creator: `${BOB}#main-key`,
      created: "2026-11-17T12:00:00Z",
      signatureValue: "placeholder-signature-value",
    },
  };
}

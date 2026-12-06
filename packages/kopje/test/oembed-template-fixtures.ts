import { OEMBED_TEMPLATE_BYTES } from "../src/platform/stored-bounds";

// Shared by the SQL/JS comparison (test/card-oembed.test.ts) and migration 0069's triggers (test/migrations.test.ts),
// in the stored rule's order.
const BASE = "https://p.example/o?url={url}";

export const TEMPLATE_FIXTURES: readonly (readonly [string, boolean])[] = [
  [BASE, true],
  ["https://p.example/o?a={url}&b={url}", true],
  ["https://p.example/o?url={url}&x=1", true],
  ["https://={url}", true],
  [`https://p.example/${"={url}".repeat(300)}`, true],
  ["", false],
  [`${BASE}&${"a".repeat(OEMBED_TEMPLATE_BYTES - BASE.length - 1)}`, true],
  [`${BASE}&${"a".repeat(OEMBED_TEMPLATE_BYTES - BASE.length)}`, false],
  [`${BASE}\u0000`, false],
  [`${BASE}\u0000junk`, false],
  ["h", false],
  ["https://", false],
  ["http://p.example/o?url={url}", false],
  ["HTTPS://p.example/o?url={url}", false],
  ["ftp://p.example/o?url={url}", false],
  [`${BASE}\u007f`, false],
  [`${BASE}\u0085`, false],
  [`${BASE}é`, false],
  [`${BASE}\u{1f600}`, false],
  [`${BASE}\ud800`, false],
  [`${BASE} `, false],
  [`${BASE}\t`, false],
  // The characters that end or split an attribute or a URL, and the punctuation a URL may hold.
  ...[...'"<>\\^`|'].map((c): readonly [string, boolean] => [`${BASE}&${c}`, false]),
  ...[..."'!#$%()*+,-./:;=?@[]_~"].map((c): readonly [string, boolean] => [`${BASE}&${c}`, true]),
  ["https://x", false],
  ["https://p.example/{url}", false],
  ["https://p.example/o?url=x", false],
  ["https://p.example/o?url={uri}", false],
  ["https://p.example/o?url{url}", false],
  ["https://p.example/o?url={ url}", false],
  ["https://p.example/o?url={url}}", false],
  ["https://p.example/o?url={{url}", false],
  ["https://p.example/o?url={url}&{", false],
  ["https://p.example/o?url={url}&}", false],
];

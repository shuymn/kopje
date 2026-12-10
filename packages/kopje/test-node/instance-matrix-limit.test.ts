import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

// test/instance.test.ts pins the value; this, that both instance answers read it from IMAGE_MATRIX_LIMIT.

const SOURCE = readFileSync(new URL("../src/mastodon/instance.ts", import.meta.url), "utf8");

describe("image_matrix_limit", () => {
  it("is read from IMAGE_MATRIX_LIMIT, with no number restated", () => {
    expect(SOURCE).toMatch(/^import \{ IMAGE_MATRIX_LIMIT \} from "\.\.\/platform\/images";$/m);
    expect(SOURCE.match(/\bimage_matrix_limit\b.*$/gm)).toEqual(["image_matrix_limit: IMAGE_MATRIX_LIMIT,"]);
  });
});

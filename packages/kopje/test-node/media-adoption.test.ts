import { describe, expect, it } from "vitest";

import { ADOPTED_MEDIA, ADOPTION_BLANK, ADOPTION_URL_BYTES, adoptedMedia } from "../src/platform/media-adoption.js";
import { RAILS_BLANK } from "../src/platform/rails-blank.js";
import { MAX_STATUS_MEDIA, MEDIA_URL_LIMIT } from "../src/platform/stored-bounds.js";
import { ADOPTION_INPUTS } from "../test/media-adoption-fixtures.js";

describe("the attachments the inbox adopts", () => {
  it("repeats the limits it is given elsewhere", () => {
    expect([ADOPTION_URL_BYTES, ADOPTED_MEDIA]).toEqual([MEDIA_URL_LIMIT, MAX_STATUS_MEDIA]);
    expect([ADOPTION_BLANK.source, ADOPTION_BLANK.flags]).toEqual([RAILS_BLANK.source, RAILS_BLANK.flags]);
  });

  it("skips cards, non-HTTP URLs and URLs past either bound, stops at four, and keeps the raw index", () => {
    expect(ADOPTION_INPUTS.map((attachment) => adoptedMedia(attachment))).toEqual([
      [
        { index: 3, url: "https://m.example/blank" },
        { index: 4, url: "https://m.example/false" },
        { index: 11, url: "https://m.example/link" },
        { index: 12, url: "https://m.example/b" },
      ],
      [{ index: 0, url: "https://m.example/single" }],
      [],
      [],
      [],
    ]);
  });
});

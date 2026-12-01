import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { tagPageName } from "../src/domain/tag-page-name";

// tagPageName (src/domain/tag-page-name.ts) serves a name only as its own fixed point: the name a page is served as
// serves that same page, whatever the probe answers, so a page's canonical path answers. The witnesses come first, each
// admitted, so the property cannot hold by refusing them: the Hangul name whose single pass is no fixed point (#1257),
// a name that is no hashtag name once normalized (`_́_`), the spellings Mastodon's find_normalized! serves, and a
// trailing .html. In workerd, as the module reaches status-text.ts, which Node's resolution does not load.
const WITNESSES = [
  "ᄀ́ᅡ",
  "_́_",
  "a-b",
  "#cats",
  "Café",
  "ＣＡＦＥ",
  "cats.html",
  "ﬃ",
  `a${"-".repeat(999)}`,
  `\u{1D400}${"-".repeat(998)}`,
];

const always = () => true;

describe("tagPageName", () => {
  it("admits each witness", () => {
    for (const segment of WITNESSES) {
      expect([segment, tagPageName(segment, always)]).toEqual([segment, expect.any(String)]);
    }
  });

  it("gives back the name it serves, for every segment and probe answer", () => {
    for (const segment of WITNESSES) {
      const tag = tagPageName(segment, always)!;
      expect([segment, tagPageName(tag, always)]).toEqual([segment, tag]);
    }
    const segments = fc.oneof(
      fc.string({ unit: "binary", maxLength: 40 }),
      fc.string({ unit: "binary", maxLength: 40 }).map((s) => `${s}.html`),
      fc.constantFrom(...WITNESSES),
    );
    fc.assert(
      fc.property(segments, fc.func(fc.boolean()), (segment, answer) => {
        // The probe answers by the key alone, as one request's probe does.
        const carried = (key: string) => answer(key);
        const tag = tagPageName(segment, carried);
        return tag === null || tagPageName(tag, carried) === tag;
      }),
      { numRuns: 5_000 },
    );
  }, 60_000);

  it("calls the probe only for a normalized name that is no hashtag name", () => {
    const asked: string[] = [];
    const carried = (key: string) => {
      asked.push(key);
      return false;
    };
    expect(tagPageName("Café", carried)).toBe("cafe");
    expect(tagPageName("cats.rss", carried)).toBeNull();
    expect(tagPageName("-", carried)).toBeNull();
    expect(asked).toEqual([]);
    expect(tagPageName("_́_", carried)).toBeNull();
    expect(asked).toEqual(["__"]);
  });
});

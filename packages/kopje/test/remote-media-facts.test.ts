import { describe, expect, it } from "vitest";

import { documentFacts } from "../src/domain/status-presenter";
import {
  DOCUMENT_DIMENSION_MAX,
  DOCUMENT_DURATION_MAX,
  documentDuration,
  isDocumentDimension,
} from "../src/platform/document-dimension";

// A remote Document's width, height and duration as Kopje's receiver reads them (#1896; platform/document-dimension.ts),
// and the round trip of a served Kopje Note's Documents.

describe("a Document's facts as Kopje reads them (#1896)", () => {
  it("reads a Document's duration as the fixed-length XSD subset", () => {
    const longest = "P999999999DT999999999H999999999M999999999.999999999S";
    expect(longest).toHaveLength(52);
    const read: [string, number][] = [
      ["PT0S", 0],
      ["PT0.0S", 0],
      ["PT8.0S", 8],
      ["PT29.964S", 29.964],
      ["PT1.14S", 1.14],
      ["PT1H0.1S", 3600.1],
      ["P1D", 86_400],
      ["P1DT2H", 93_600],
      ["PT2M5.5S", 125.5],
      ["PT1500.5S", 1500.5],
      ["PT123456789S", 123_456_789],
      // One conversion to binary64: the nanosecond is past the double's precision here.
      ["P999999999DT0.000000001S", 86_399_999_913_600],
      [longest, 90_060_999_909_940],
    ];
    for (const [text, seconds] of read) {
      expect([text, documentDuration(text)]).toEqual([text, seconds]);
    }
    expect(documentDuration(longest)).toBe(DOCUMENT_DURATION_MAX);
    // One decimal string, never the sum of its parts (1 + 0.14 is 1.1400000000000001).
    expect(documentDuration("PT1.14S")).toBe(1.14);
    expect(documentDuration("PT29.964S")).toBe(29.964);

    const refused: unknown[] = [
      "PT1234567890S",
      "PT1.1234567891S",
      "P1234567890D",
      "PT1.0e-05S",
      "8",
      "PT1.5M",
      "PT1,5S",
      "-PT1S",
      "+PT1S",
      "PT.5S",
      "PT1.S",
      "P",
      "PT",
      "P1DT",
      "PT1",
      "P1W",
      "P1Y",
      "P1M",
      "P1Y2M",
      "pt1s",
      " PT1S",
      "PT1S ",
      "PT1H2H",
      "PT1S2M",
      "",
      `${longest}0`,
      8,
      null,
      undefined,
      ["PT1S"],
      { seconds: 1 },
    ];
    for (const value of refused) {
      expect([value, documentDuration(value)]).toEqual([value, null]);
    }

    // RES-2: a long input is refused at once, before the pattern runs.
    const long = `PT${"1".repeat(2 ** 20)}S`;
    const started = performance.now();
    expect(documentDuration(long)).toBeNull();
    expect(performance.now() - started).toBeLessThan(50);
  });

  it("reads back every duration and dimension documentFacts writes", () => {
    const written = (original: Record<string, unknown>) => documentFacts(JSON.stringify({ original }), null, 0);
    // The shortest duration Kopje writes (one sample at 48 kHz) is "PT0.0S", to the millisecond.
    const durations: [number, number][] = [
      [1 / 48_000, 0],
      [0.5, 0.5],
      [8, 8],
      [29.963854166666668, 29.964],
      [1200, 1200],
    ];
    for (const [stored, read] of durations) {
      const facts = written({ duration: stored });
      expect([stored, documentDuration(facts.duration)]).toEqual([stored, read]);
    }
    expect(written({ duration: 1 / 48_000 }).duration).toBe("PT0.0S");

    // Each edge on its own, as documentFacts writes it.
    for (const edge of [1, 65_536, DOCUMENT_DIMENSION_MAX]) {
      for (const key of ["width", "height"] as const) {
        const facts = written({ [key]: edge });
        expect(facts).toEqual({ [key]: edge });
        expect(isDocumentDimension(facts[key])).toBe(true);
      }
    }
  });
});

import { describe, expect, it } from "vitest";

import { humanSize } from "../src/platform/human-size.js";

// humanSize against ActiveSupport 8.1.3.1's English number_to_human_size: "Rails :N" is the line of
// activesupport/test/number_helper_test.rb's test_number_number_to_human_size it repeats, the others values a Ruby port
// of the converters gave.

describe("humanSize", () => {
  it("writes ActiveSupport's English number_to_human_size", () => {
    const vectors: [number, string][] = [
      [0, "0 Bytes"], // Rails :258
      [1, "1 Byte"], // Rails :259
      [10, "10 Bytes"], // Rails :282
      [123, "123 Bytes"], // Rails :262
      [1023, "1023 Bytes"],
      [1024, "1 KB"],
      [1234, "1.21 KB"], // Rails :263
      [1536, "1.5 KB"],
      [12_345, "12.1 KB"], // Rails :264
      [454_656, "444 KB"], // Rails :271
      [1_002_345, "979 KB"],
      [1_022_976, "999 KB"],
      [1_023_487, "999 KB"],
      // 999.5 KB rounds half up on its decimal string to four digits; toPrecision(3) would give "1.00e+3".
      [1_023_488, "1000 KB"],
      // The unit is chosen before rounding.
      [1_048_524, "1020 KB"],
      [1_048_575, "1020 KB"],
      [1_048_576, "1 MB"],
      [1_234_567, "1.18 MB"], // Rails :265
      [1_072_693_248, "1020 MB"], // Rails :272
      [1_073_741_823, "1020 MB"],
      [1_073_741_824, "1 GB"],
      [1_234_567_890, "1.15 GB"], // Rails :266
      // The largest instance_media_attachments total, MEASURE_ROWS * MEDIA_CHARGE_MAX (test/admin-measures-media.test.ts).
      [880_803_820_000, "820 GB"],
      [1_234_567_890_123, "1.12 TB"], // Rails :267
    ];
    for (const [bytes, text] of vectors) {
      expect(humanSize(bytes), String(bytes)).toBe(text);
    }
  });
});

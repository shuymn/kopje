import { describe, expect, it } from "vitest";

import { FOCUS_BLANK, focusOf, parseFocus } from "../src/domain/media-focus.js";
import { RAILS_BLANK, railsBlank, WHITE_SPACE } from "../src/platform/rails-blank.js";

describe("the focus readers the inbox and the cutover share", () => {
  it("repeat railsBlank's expression, blank exactly where it is", () => {
    expect([FOCUS_BLANK.source, FOCUS_BLANK.flags]).toEqual([RAILS_BLANK.source, RAILS_BLANK.flags]);
    for (const c of [...WHITE_SPACE, 0xfeff, 0x85, 0x41]) {
      const value = String.fromCodePoint(c, c);
      expect(parseFocus(value) === undefined, c.toString(16)).toBe(railsBlank(value));
    }
    expect(parseFocus("﻿")).toEqual({ x: 0, y: 0 });
  });

  it("read a focalPoint as the inbox stores one", () => {
    const cases: [unknown, { x: number; y: number } | null][] = [
      [[0.5, -0.25], { x: 0.5, y: -0.25 }],
      [[2, -3], { x: 1, y: -1 }],
      ["0.5,0.25", { x: 0.5, y: 0.25 }],
      [["NaN", null], { x: 0, y: 0 }],
      [[0.5], { x: 0.5, y: 0 }],
      [[0.5, 0.25, 0.75], { x: 0.5, y: 0.25 }],
      [{}, null],
      [0.5, null],
      [true, null],
      [[], null],
      ["  ", null],
      [undefined, null],
      [null, null],
      [[{}, 0.5], null],
      [[true, 0.5], null],
    ];
    expect(cases.map(([value]) => focusOf(value))).toEqual(cases.map(([, focus]) => focus));
  });
});

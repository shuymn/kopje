import { ADOPTION_URL_LENGTH } from "../src/platform/media-adoption.js";
import { MEDIA_URL_LIMIT } from "../src/platform/stored-bounds.js";

const image = (url: unknown, extra: Record<string, unknown> = {}) => ({ type: "Document", url, ...extra });

export const ADOPTION_INPUTS: unknown[] = [
  [
    image("https://m.example/card", { href: "https://link.example/" }),
    image("https://m.example/array", { href: ["x"] }),
    image("https://m.example/object", { href: { a: 1 } }),
    image("https://m.example/blank", { href: " \u0085" }),
    image("https://m.example/false", { href: false }),
    image("ftp://m.example/x"),
    image("https://m.example/".padEnd(MEDIA_URL_LIMIT + 1, "a")),
    image("https://m.example/é".padEnd(MEDIA_URL_LIMIT, "a")),
    [image("https://m.example/inner")],
    "https://m.example/string",
    null,
    image([{ href: "https://m.example/link" }, "https://m.example/second"]),
    image("HTTPS://M.example:443/a/../b"),
    image("https://m.example/3"),
    image("https://m.example/4"),
    image("https://m.example/5"),
  ],
  image("https://m.example/single"),
  [image("https://m.example/".padEnd(ADOPTION_URL_LENGTH + 1, "a"))],
  [image(" ".repeat(ADOPTION_URL_LENGTH + 1) + "https://m.example/a.png")],
  undefined,
];

export const FOCUS_READINGS: [unknown, { x: number; y: number } | null][] = [
  [[0.5, -0.25], { x: 0.5, y: -0.25 }],
  [[2, -3], { x: 1, y: -1 }],
  ["0.5,0.25", { x: 0.5, y: 0.25 }],
  [["NaN", null], { x: 0, y: 0 }],
  [{}, null],
  [0.5, null],
  [true, null],
  [[], null],
  ["  ", null],
];

import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

import { isRouteUsername } from "../src/platform/identity-bounds.js";

// ID-5: isRouteUsername holds exactly for the segments Fedify's actor route serves under the id it builds, as the URL
// parser leaves them, within 255 bytes.

const ACTOR = "/ap/users/{identifier}";
const ALPHABET = ["a", "Z", "0", "_", ".", "-", "~", "+", ":", "%", "@", "é", "!", "*"];

function* strings(length: number): Generator<string> {
  if (length === 0) {
    yield "";
    return;
  }
  for (const head of strings(length - 1)) {
    for (const c of ALPHABET) {
      yield head + c;
    }
  }
}

// The router Fedify's federation dispatches with (@fedify/uri-template, which @fedify/fedify 2.4.6 imports), loaded from
// where @fedify/fedify resolves it, with the option its fetch passes.
type Router = {
  add(template: string, name: string): void;
  route(path: string, options: { allowUnencodedColon: boolean }): { values: Record<string, string> } | null;
  build(name: string, values: Record<string, string>): string | null;
};
const fromFedify = createRequire(createRequire(import.meta.url).resolve("@fedify/fedify"));
const { Router: RouterClass } = fromFedify("@fedify/uri-template") as { Router: new () => Router };
const router = new RouterClass();
router.add(ACTOR, "actor");

const answer = <T>(run: () => T): T | null => {
  try {
    return run();
  } catch {
    return null;
  }
};
const routed = (s: string) =>
  answer(() => router.route(`/ap/users/${s}`, { allowUnencodedColon: true }))?.values.identifier === s;
const built = (s: string) => answer(() => router.build("actor", { identifier: s })) === `/ap/users/${s}`;
const parsed = (s: string) => new URL(`/ap/users/${s}`, "https://kopje.test").pathname === `/ap/users/${s}`;
const bytes = (s: string) => new TextEncoder().encode(s).length;

describe("a route username (#1811)", () => {
  it("is exactly a segment Fedify routes and builds unchanged, the URL parser keeps, of 1 to 255 bytes", () => {
    const inputs = [1, 2, 3, 4].flatMap((length) => [...strings(length)]);
    expect(inputs).toHaveLength(41_370);
    inputs.push("b".repeat(254), "b".repeat(255), "b".repeat(256), `${"b".repeat(254)}~`, `${"b".repeat(255)}~`);
    for (let code = 0; code < 128; code++) {
      const c = String.fromCharCode(code);
      inputs.push(c, `a${c}`, `${c}a`, `a${c}b`);
    }
    for (let code = 128; code < 0x3100; code++) {
      inputs.push(`a${String.fromCharCode(code)}b`);
    }
    inputs.push("ß", "\u{1F600}");
    const disagree = inputs.filter(
      (s) => isRouteUsername(s) !== (routed(s) && built(s) && parsed(s) && bytes(s) >= 1 && bytes(s) <= 255),
    );
    expect(disagree).toEqual([]);
    expect(inputs.filter(isRouteUsername).length).toBeGreaterThan(0);
  });

  it("leaves out the dot segments, which the URL parser removes before any route", () => {
    for (const s of [".", ".."]) {
      expect([s, isRouteUsername(s), routed(s), built(s), parsed(s)]).toEqual([s, false, true, true, false]);
    }
  });

  it("stops at 255 where Fedify itself would route and build a longer segment", () => {
    const s = "b".repeat(256);
    expect([isRouteUsername(s), routed(s), built(s), parsed(s)]).toEqual([false, true, true, true]);
  });
});

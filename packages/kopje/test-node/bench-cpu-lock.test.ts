import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { benchToken, takeLock } from "../bench/migration-cpu/state.mjs";

// What the lock path showed at each write and at the link that published it (state.mjs publishExclusive).
const seen = vi.hoisted(() => ({
  dir: "",
  // A token another command's first run writes just before this one creates its own.
  raceToken: "",
  writes: [] as boolean[],
  links: [] as { lock: boolean; content: string }[],
}));

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const lockOf = () => join(seen.dir, "lock");
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      if (seen.raceToken !== "" && String(args[0]).endsWith("/token") && args[1] === "wx") {
        fs.writeFileSync(String(args[0]), seen.raceToken);
        seen.raceToken = "";
      }
      return fs.openSync(...args);
    },
    writeSync: (...args: Parameters<typeof fs.writeSync>) => {
      if (seen.dir !== "") {
        seen.writes.push(fs.existsSync(lockOf()));
      }
      return fs.writeSync(...args);
    },
    linkSync: (from: string, to: string) => {
      if (seen.dir !== "") {
        seen.links.push({ lock: fs.existsSync(lockOf()), content: fs.readFileSync(from, "utf8") });
      }
      fs.linkSync(from, to);
    },
  };
});

it("publishes the lock whole: no write while it is visible, and it appears with its holder already in it", () => {
  const dir = mkdtempSync(join(tmpdir(), "bench-cpu-lock-"));
  try {
    seen.dir = dir;
    takeLock(dir, 10, () => false);
    seen.dir = "";
    expect(seen.writes.length).toBeGreaterThan(0);
    expect(seen.writes.every((visible) => !visible)).toBe(true);
    expect(seen.links).toEqual([{ lock: false, content: JSON.stringify({ pid: 10 }) }]);
    expect(readFileSync(join(dir, "lock"), "utf8")).toBe(JSON.stringify({ pid: 10 }));
    expect(existsSync(join(dir, "lock"))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("takes the token another command's first run made meanwhile", () => {
  const dir = mkdtempSync(join(tmpdir(), "bench-cpu-token-"));
  try {
    seen.raceToken = "the-other-commands-token";
    expect(benchToken(dir)).toBe("the-other-commands-token");
    expect(benchToken(dir)).toBe("the-other-commands-token");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

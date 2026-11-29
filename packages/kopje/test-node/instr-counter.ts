import type { DatabaseSync } from "node:sqlite";

// SQLite's instr() on `db`, overridden by a function of the same behavior that counts its calls: a domain coverage
// walk calls it at every label it steps (src/domain/audience.ts ruledSql), so the calls measure the walks. Workerd's
// rows-read counter does not count a walk that finds no block, and node:sqlite exposes no SQLITE_STMTSTATUS_VM_STEP.
// Two BLOBs are searched by bytes, as SQLite's instr() does (the walk steps a key by its bytes).
// `uncounted` runs `fn` with the counter paused. With `walks`, only the calls that seek a dot or a slash count: each
// step of a walk (main's `instr(d, '.')`, the byte step's `instr(CAST(d AS BLOB), x'2E')`) and each actor host the
// walk is keyed by, through its cut at the path's slash (twice a host in main's character cut, once in the byte-aligned
// uriHostSql); the cut's calls that seek its scheme or port do not count, which the byte-aligned cut makes more of.
export function countingInstr(db: DatabaseSync, { walks = false }: { walks?: boolean } = {}) {
  let calls = 0;
  let counting = true;
  const counted = (needle: unknown) =>
    !walks ||
    needle === "." ||
    needle === "/" ||
    (needle instanceof Uint8Array && needle.length === 1 && (needle[0] === 0x2e || needle[0] === 0x2f));
  db.function("instr", { deterministic: true }, (haystack, needle) => {
    if (counting && counted(needle)) {
      calls++;
    }
    if (haystack instanceof Uint8Array && needle instanceof Uint8Array) {
      return Buffer.from(haystack).indexOf(needle) + 1;
    }
    return typeof haystack === "string" && typeof needle === "string" ? haystack.indexOf(needle) + 1 : null;
  });
  return {
    calls: () => calls,
    reset: () => {
      calls = 0;
    },
    uncounted: <T>(fn: () => T): T => {
      counting = false;
      try {
        return fn();
      } finally {
        counting = true;
      }
    },
  };
}

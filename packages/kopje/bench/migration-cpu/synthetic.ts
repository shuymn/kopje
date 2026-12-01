// The qualification-only migration a build may append after every shipped one (#1761, D8), and Q8's second workload
// (A5): one disposable catalog entry that the harness (`run.mjs measure --synthetic q8`) and the local Migration bench
// (`KOPJE_BENCH_SYNTHETIC=q8 pnpm --filter kopje bench:migration`) both run, so that their steps pair by
// (path, phase, name). It is never shipped and never written to a result record.

// A migration as the kernel takes it (src/platform/store-kernel.ts), which this file does not import: `run.mjs` loads
// it under Node too.
type Migration = { name: string; sql: string };

const SYNTHETIC_NAME = "9999_bench_synthetic";

// Q8's workload: an index over every status and an update of every account.
export const Q8_SQL =
  "CREATE INDEX bench_q8_statuses ON statuses (account_id, created_at, id);\n" +
  "UPDATE accounts SET statuses_count = statuses_count + 0;\n";

export function syntheticMigration(sql: string): Migration {
  return { name: SYNTHETIC_NAME, sql };
}

// The catalog a synthetic choice names: the shipped one, or it and the synthetic entry.
export function syntheticCatalog<M extends Migration>(base: readonly M[], choice: string): readonly (M | Migration)[] {
  if (choice === "") {
    return base;
  }
  if (choice !== "q8") {
    throw new Error(`no synthetic workload named ${choice} (q8)`);
  }
  return [...base, syntheticMigration(Q8_SQL)];
}

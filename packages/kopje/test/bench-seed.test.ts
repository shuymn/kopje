import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";

import { MIGRATIONS } from "../src/db/migrations";
import { planSeed, runSeedStatement, schemaProbe, summarizeSeed, WITHDRAWN_QUOTES } from "./bench/seed";
import { seedDigest } from "./bench/seed-digest";
import snapshots from "./fixtures/bench-seed-snapshot.json";
import { freshStore, testKernel, upgradeAll } from "./helpers";
import { alarmRecorder } from "./upgrade-observe";

// The migration bench's seed (test/bench/seed.ts) at scale 0.001 leaves what the bench's inline seed left before it was
// moved there: the same summary and, table by table, the same rows (test/bench/seed-digest.ts), from a Store migrated
// to 0088 (whose pending files take the seed's pins and held uploads) and from one migrated to the files of
// kopje-v0.9.0 (through 0125).

for (const from of ["0089_pin_cap", "0126_directory_unmoved"] as const) {
  it(`seeds the snapshot's rows into a Store before ${from}`, async () => {
    const at = MIGRATIONS.findIndex((m) => m.name === from);
    const last = MIGRATIONS.length - 1;
    const snapshot = await runInDurableObject(freshStore(), async (_instance, state) => {
      await state.storage.deleteAlarm();
      const shifted = alarmRecorder(state).state;
      expect(await upgradeAll(testKernel(shifted, MIGRATIONS.slice(0, at)))).toMatchObject({ ok: true });
      const sql = state.storage.sql;
      const plan = planSeed({
        at,
        last,
        scale: 0.001,
        withdrawnQuotes: WITHDRAWN_QUOTES,
        sharedHandles: 0,
        has: schemaProbe(sql),
      });
      let rowsWritten = 0;
      for (const statement of plan.statements) {
        rowsWritten += runSeedStatement(state.storage, statement);
      }
      // Every statement is tagged with a table the seed writes, and wrote rows.
      expect(rowsWritten).toBeGreaterThan(0);
      const seeded = summarizeSeed(sql, plan);
      const tables = await seedDigest(sql);
      await state.storage.deleteAlarm();
      return { seeded, tables, tags: [...new Set(plan.statements.map((s) => s.table))] };
    });
    expect({ seeded: snapshot.seeded, tables: snapshot.tables }).toEqual(snapshots[from]);
    // A statement's tag names a table of the snapshot (the work table bench_tag_names is dropped by the seed itself).
    expect(snapshot.tags.filter((t) => !(t in snapshot.tables))).toEqual(["bench_tag_names"]);
  });
}

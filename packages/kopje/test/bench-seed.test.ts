import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";

import { MIGRATIONS } from "../src/db/migrations";
import { planSeed, runSeedPlan, schemaProbe, summarizeSeed, WITHDRAWN_QUOTES } from "./bench/seed";
import { seedDigest } from "./bench/seed-digest";
import snapshots from "./fixtures/bench-seed-snapshot.json";
import { freshStore, testKernel, upgradeAll } from "./helpers";
import { alarmRecorder } from "./upgrade-observe";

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
      expect(runSeedPlan(state.storage, plan)).toBeGreaterThan(0);
      const seeded = summarizeSeed(sql, plan);
      const tables = await seedDigest(sql);
      await state.storage.deleteAlarm();
      return { seeded, tables, tags: [...new Set(plan.statements.map((s) => s.table))] };
    });
    expect({ seeded: snapshot.seeded, tables: snapshot.tables }).toEqual(snapshots[from]);
    expect(snapshot.tags.filter((t) => !(t in snapshot.tables))).toEqual(["bench_tag_names"]);
  });
}

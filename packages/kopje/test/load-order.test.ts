import { expect, it, vi } from "vitest";

// Bounds computed at module load from another module's export, in the order the Worker loads its modules; the module
// registry is reset first since the suites share it (isolate: false). import/no-cycle refuses value import cycles.
it("loads the moderation and announcement bounds as numbers after the Worker entry", async () => {
  vi.resetModules();
  await import("../src/worker");
  const { SEVER_ROWS } = await import("../src/domain/remote-suspension");
  const { ANNOUNCEMENT_ROW_CAPS } = await import("../src/domain/announcements");
  expect(Number.isInteger(SEVER_ROWS), `SEVER_ROWS is ${SEVER_ROWS}`).toBe(true);
  expect(Number.isInteger(ANNOUNCEMENT_ROW_CAPS.presentation), `${ANNOUNCEMENT_ROW_CAPS.presentation}`).toBe(true);
});

// status-presenter.ts and trends.ts build SQL at load from status-rows.ts's maps, so must not load before them.
it("loads the status presenter and trends when status-rows.ts is loaded first", async () => {
  vi.resetModules();
  const { STATUS_COLUMN_MAP } = await import("../src/domain/status-rows");
  const { presentation } = await import("../src/domain/status-presenter");
  const { TREND_TAGS_LIMIT } = await import("../src/domain/trends");
  expect(STATUS_COLUMN_MAP.id).toBe("s.id");
  expect(typeof presentation).toBe("function");
  expect(TREND_TAGS_LIMIT).toBe(10);
});

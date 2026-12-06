import { expect } from "vitest";

import {
  ARCHETYPE_SQL,
  DISTRIBUTABLE_YEAR_SQL,
  FOLLOWERS_IN_YEAR_SQL,
  FOLLOWERS_SQL,
  INSERT_REPORT_SQL,
  REPORT_EXISTS_SQL,
  REPORT_FOLLOWERS,
  REPORT_HASHTAG_USES,
  REPORT_TAG_CANDIDATES,
  REPORT_YEAR_STATUSES,
  TAG_USES_SQL,
  TOP_HASHTAG_SQL,
  TOP_STATUS_SQL,
  WRAPSTODON_SQL,
  YEAR_STATUSES_SQL,
} from "../src/domain/annual-reports";
import type { MeasuredStatement } from "./read-helpers";

// The statements `state` and `generate` run for a campaign year (src/domain/annual-reports.ts), each with the rows it
// reads at most.

const S = REPORT_YEAR_STATUSES;
const T = REPORT_HASHTAG_USES;
const F = REPORT_FOLLOWERS;
const K = REPORT_TAG_CANDIDATES;
const Y = S + 1;

export type StatementBound = { name: string; matches: (query: string) => boolean; max: number; min: number };

const exactly = (text: string) => (query: string) => query === text;

export const STATEMENT_BOUNDS: readonly StatementBound[] = [
  { name: "authorize", matches: (q) => q.startsWith("SELECT t.scopes, t.account_id"), max: 3, min: 1 },
  { name: "A1", matches: exactly(REPORT_EXISTS_SQL), max: 1, min: 0 },
  { name: "S1", matches: exactly(WRAPSTODON_SQL), max: 1, min: 0 },
  { name: "C1", matches: exactly(YEAR_STATUSES_SQL), max: S + 1, min: S },
  { name: "C2", matches: exactly(FOLLOWERS_SQL), max: F + 1, min: F },
  { name: "C3", matches: exactly(TAG_USES_SQL), max: Y + (T + 1) + S, min: S + T },
  { name: "C4", matches: exactly(DISTRIBUTABLE_YEAR_SQL), max: Y, min: S },
  { name: "G1", matches: exactly(ARCHETYPE_SQL), max: Y + S, min: S },
  { name: "G2", matches: exactly(TOP_STATUS_SQL), max: Y + 1, min: S },
  { name: "G3", matches: exactly(TOP_HASHTAG_SQL), max: Y + (T + 1) + S + (T + 1) + K, min: S + T },
  { name: "G4", matches: exactly(FOLLOWERS_IN_YEAR_SQL), max: F + 1, min: F },
  { name: "G5", matches: exactly(INSERT_REPORT_SQL), max: 1, min: 0 },
];

export const STATE_STATEMENTS = ["authorize", "A1", "S1", "C1", "C2", "C3", "C4"];
export const GENERATE_STATEMENTS = ["authorize", "S1", "A1", "C1", "C2", "C3", "G1", "G2", "G3", "G4", "G5"];

function ceiling(names: readonly string[]): number {
  return names.reduce((sum, name) => sum + (STATEMENT_BOUNDS.find((b) => b.name === name)?.max ?? Infinity), 0);
}

type NamedStatement = MeasuredStatement & { name: string; bound: StatementBound };

export function expectStatements(
  statements: readonly MeasuredStatement[],
  expected: readonly string[],
  slowest: boolean,
): Record<string, NamedStatement> {
  const named = statements.map((statement): NamedStatement => {
    const bound = STATEMENT_BOUNDS.find((candidate) => candidate.matches(statement.query));
    if (bound === undefined) {
      throw new Error(`a statement no bound names: ${statement.query.slice(0, 120)}`);
    }
    return { ...statement, name: bound.name, bound };
  });
  expect(named.map((s) => s.name)).toEqual(expected);
  for (const s of named) {
    expect(s.rows, `${s.name} reads at most ${s.bound.max}`).toBeLessThanOrEqual(s.bound.max);
    if (slowest) {
      expect(s.rows, `${s.name} reads at least ${s.bound.min}`).toBeGreaterThanOrEqual(s.bound.min);
    }
  }
  expect(named.reduce((sum, s) => sum + s.rows, 0)).toBeLessThanOrEqual(ceiling(expected));
  return Object.fromEntries(named.map((s) => [s.name, s]));
}

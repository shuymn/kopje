import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { createKopjeDatabase } from "../cli/lib/cutover/kopje-db.js";
import { textLiteral } from "../src/platform/dump-literals.js";

// ID-5: the read-only query docs/cutover.md ("Local usernames") gives operators for local accounts outside the route
// username class or with an actor id not canonical for their username, as written there.
function auditQuery(): string {
  const doc = readFileSync(fileURLToPath(new URL("../docs/cutover.md", import.meta.url)), "utf8");
  const queries = [...doc.matchAll(/^kopje-admin sql "(SELECT id, reason, count\(\*\) OVER \(\) AS total [^"]*)"$/gm)];
  expect(queries).toHaveLength(1);
  return queries[0]?.[1] ?? "";
}

const DOMAIN = "kopje.test";
const key = (n: string) => String(100000000000000000n + BigInt(n));

describe("the local username audit query", () => {
  it("lists each local account outside the definition with its reason and the total, and no route username", () => {
    const db = createKopjeDatabase();
    db.prepare("INSERT INTO instance_settings (name, value) VALUES ('domain', ?)").run(DOMAIN);
    const insert = (id: string, username: string, uri: string, domain?: string) =>
      db
        .prepare(`INSERT INTO accounts (id, uri, username, domain) VALUES (?, ?, ${username}, ?)`)
        .run(key(id), uri, domain ?? null);
    const rows: [string, string, string | null][] = [
      ["1", "X'616263'", "not-text"],
      ["2", "CAST(X'610062' AS TEXT)", "nul"],
      ["3", textLiteral("b".repeat(256)), "longer-than-255"],
      ["4", textLiteral(""), "empty"],
      ["5", textLiteral("."), "dot-segment"],
      ["6", textLiteral(".."), "dot-segment"],
      ["7", textLiteral("a+b"), "outside-unreserved"],
      ["8", textLiteral("é"), "outside-unreserved"],
      ["9", textLiteral("a b"), "outside-unreserved"],
      ["10", textLiteral("alice"), null],
      ["11", textLiteral("-a"), null],
      ["12", textLiteral("a~b"), null],
      ["13", textLiteral("b".repeat(255)), null],
      ["14", textLiteral("..."), null],
    ];
    for (const [id, literal] of rows) {
      insert(id, literal, `https://${DOMAIN}/ap/users/x${id}`);
    }
    // Their actor ids canonical, except one spelled otherwise.
    db.prepare(
      "UPDATE accounts SET uri = 'https://' || ? || '/ap/users/' || username WHERE id BETWEEN '100000000000000010' AND '100000000000000014'",
    ).run(DOMAIN);
    insert("15", textLiteral("a-b"), `https://${DOMAIN}/ap/users/a%2Db`);
    insert("16", textLiteral("a+b"), "https://remote.example/users/a+b", "remote.example");
    const listed = db.prepare(auditQuery()).all() as { id: string; reason: string; total: number }[];
    const expected = [
      ...rows.filter(([, , reason]) => reason !== null).map(([id, , reason]) => ({ id: key(id), reason, total: 10 })),
      { id: key("15"), reason: "actor-uri-mismatch", total: 10 },
    ].toSorted((a, b) => (a.id < b.id ? -1 : 1));
    expect(listed.map((row) => ({ ...row }))).toEqual(expected);
    db.close();
  });

  it("lists the first 100 of 101 accounts outside the definition, with the total of all 101", () => {
    const db = createKopjeDatabase();
    db.prepare("INSERT INTO instance_settings (name, value) VALUES ('domain', ?)").run(DOMAIN);
    const insert = db.prepare("INSERT INTO accounts (id, uri, username) VALUES (?, ?, ?)");
    for (let i = 100; i >= 0; i--) {
      insert.run(key(String(i)), `https://${DOMAIN}/ap/users/u+${i}`, `u+${i}`);
    }
    const listed = db.prepare(auditQuery()).all();
    db.close();
    expect(listed.map((row) => ({ ...row }))).toEqual(
      Array.from({ length: 100 }, (_, i) => ({ id: key(String(i)), reason: "outside-unreserved", total: 101 })),
    );
  });
});

import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { mayNameCollection, resolvedCollection } from "../src/domain/collections";
import { isUrlQuery } from "../src/domain/remote-statuses";
import { rubyStrip } from "../src/platform/strip";
import { sha256Hex } from "../src/security/tokens";
import { sql } from "./api-helpers";
import { NOW } from "./app-helpers";
import { ALICE, setup, type Setup } from "./inbox-status-helpers";

// #1815: a raw input (a search query, a status's link, a Note's tag id, a Flag's object) names a collection only when,
// as URL parsing reads it (urlPreprocessed), it does not begin with an http or https scheme without `//`
// (collections.ts lookedUpUrl): Mastodon's Addressable gives `https:host/…`, `https:/host/…` and `https:\\host\…` no
// host, so they name nothing there (docs/mastodon-deviations.md, Search and Collections, for the spellings that differ).
// Search takes a URL query as Mastodon's SearchService#url_query? does, on the query rubyStrip leaves.

const C = "500000000000000001";
const LOCAL = "https://kopje.test";

// [raw text, isUrlQuery(raw), isUrlQuery(rubyStrip(raw)), mayNameCollection(raw)]
const SPELLINGS: [string, boolean, boolean, boolean][] = [
  [`${LOCAL}/collections/${C}`, true, true, true],
  [`HTTPS://kopje.test/collections/${C}`, true, true, true],
  [`http://kopje.test/collections/${C}`, true, true, true],
  [`https:///kopje.test/collections/${C}`, true, true, true],
  [`https:kopje.test/collections/${C}`, false, false, false],
  [`https:kopje.test/ap/users/alice/collections/${C}`, false, false, false],
  [`HTTPS:kopje.test/collections/${C}`, false, false, false],
  [`https:/kopje.test/collections/${C}`, false, false, false],
  [`https:\\\\kopje.test\\collections\\${C}`, false, false, false],
  // What URL parsing strips before it reads a scheme: kept naming C where the rest begins `https://`.
  [` ${LOCAL}/collections/${C}`, false, true, true],
  [`\u0001${LOCAL}/collections/${C}`, false, false, true],
  [`https:/\t/kopje.test/collections/${C}`, false, false, true],
  [`${LOCAL}/collections/${C}\n`, true, true, true],
  [` https:kopje.test/collections/${C}`, false, false, false],
  [`https:\tkopje.test/collections/${C}`, false, false, false],
];

describe("a collection URL's spelling (#1815)", () => {
  it("is a URL query and may name a collection exactly as its row says", () => {
    const seen = SPELLINGS.map(([raw]) => [raw, isUrlQuery(raw), isUrlQuery(rubyStrip(raw)), mayNameCollection(raw)]);
    expect(seen).toEqual(SPELLINGS);
  });

  async function world(): Promise<Setup> {
    const t = await setup();
    await sql(
      t.store,
      `INSERT INTO collections (id, account_id, local, name, sensitive, discoverable, created_at, updated_at)
			VALUES (?, ?, 1, 'c', 0, 1, ?3, ?3)`,
      C,
      ALICE,
      new Date(NOW).toISOString(),
    );
    return t;
  }

  async function resolved(t: Setup, url: string) {
    const credential = { tokenHash: await sha256Hex(t.tokens.dave), scope: "read", now: NOW } as never;
    const answer = await runInDurableObject(t.store, (_instance, state) =>
      resolvedCollection.run(state.storage.sql, { credential, url, present: { origin: LOCAL } }),
    );
    expect(answer.status).toBe("ok");
    const { named, collection } = (answer as { value: { named: boolean; collection: { id: string } | null } }).value;
    return { named, collection: collection?.id ?? null };
  }

  it("is resolved by the Store as the collection it names only when written with //", async () => {
    const t = await world();
    const answers = [];
    for (const url of [
      `${LOCAL}/collections/${C}`,
      `${LOCAL}/ap/users/alice/collections/${C}`,
      `https:kopje.test/collections/${C}`,
      `https:kopje.test/ap/users/alice/collections/${C}`,
      `HTTPS:kopje.test/collections/${C}`,
      `https:/kopje.test/collections/${C}`,
      `https:\\\\kopje.test\\collections\\${C}`,
    ]) {
      answers.push(await resolved(t, url));
    }
    expect(answers).toEqual([
      { named: true, collection: C },
      { named: true, collection: C },
      ...Array.from({ length: 5 }, () => ({ named: false, collection: null })),
    ]);
  });
});

import { describe, expect, it } from "vitest";

import { documentFacts } from "../src/domain/status-presenter";
import {
  DOCUMENT_DIMENSION_MAX,
  DOCUMENT_DURATION_MAX,
  documentDuration,
  isDocumentDimension,
} from "../src/platform/document-dimension";
import { sql } from "./api-helpers";
import { AP, mastodonActor } from "./inbox-helpers";
import { ALICE, create, followed, mastodonNote, setup, type Setup, statusRow } from "./inbox-status-helpers";

// A remote Document's width, height and duration as Kopje's receiver reads them (#1896; platform/document-dimension.ts),
// and the round trip of a served Kopje Note's Documents.

describe("a Document's facts as Kopje reads them (#1896)", () => {
  it("reads a Document's duration as the fixed-length XSD subset", () => {
    const longest = "P999999999DT999999999H999999999M999999999.999999999S";
    expect(longest).toHaveLength(52);
    const read: [string, number][] = [
      ["PT0S", 0],
      ["PT0.0S", 0],
      ["PT8.0S", 8],
      ["PT29.964S", 29.964],
      ["PT1.14S", 1.14],
      ["PT1H0.1S", 3600.1],
      ["P1D", 86_400],
      ["P1DT2H", 93_600],
      ["PT2M5.5S", 125.5],
      ["PT1500.5S", 1500.5],
      ["PT123456789S", 123_456_789],
      // One conversion to binary64: the nanosecond is past the double's precision here.
      ["P999999999DT0.000000001S", 86_399_999_913_600],
      [longest, 90_060_999_909_940],
    ];
    for (const [text, seconds] of read) {
      expect([text, documentDuration(text)]).toEqual([text, seconds]);
    }
    expect(documentDuration(longest)).toBe(DOCUMENT_DURATION_MAX);
    // One decimal string, never the sum of its parts (1 + 0.14 is 1.1400000000000001).
    expect(documentDuration("PT1.14S")).toBe(1.14);
    expect(documentDuration("PT29.964S")).toBe(29.964);

    const refused: unknown[] = [
      "PT1234567890S",
      "PT1.1234567891S",
      "P1234567890D",
      "PT1.0e-05S",
      "8",
      "PT1.5M",
      "PT1,5S",
      "-PT1S",
      "+PT1S",
      "PT.5S",
      "PT1.S",
      "P",
      "PT",
      "P1DT",
      "PT1",
      "P1W",
      "P1Y",
      "P1M",
      "P1Y2M",
      "pt1s",
      " PT1S",
      "PT1S ",
      "PT1H2H",
      "PT1S2M",
      "",
      `${longest}0`,
      8,
      null,
      undefined,
      ["PT1S"],
      { seconds: 1 },
    ];
    for (const value of refused) {
      expect([value, documentDuration(value)]).toEqual([value, null]);
    }

    // RES-2: a long input is refused at once, before the pattern runs.
    const long = `PT${"1".repeat(2 ** 20)}S`;
    const started = performance.now();
    expect(documentDuration(long)).toBeNull();
    expect(performance.now() - started).toBeLessThan(50);
  });

  it("reads back every duration and dimension documentFacts writes", () => {
    const written = (original: Record<string, unknown>) => documentFacts(JSON.stringify({ original }), null, 0);
    // The shortest duration Kopje writes (one sample at 48 kHz) is "PT0.0S", to the millisecond.
    const durations: [number, number][] = [
      [1 / 48_000, 0],
      [0.5, 0.5],
      [8, 8],
      [29.963854166666668, 29.964],
      [1200, 1200],
    ];
    for (const [stored, read] of durations) {
      const facts = written({ duration: stored });
      expect([stored, documentDuration(facts.duration)]).toEqual([stored, read]);
    }
    expect(written({ duration: 1 / 48_000 }).duration).toBe("PT0.0S");

    // Each edge on its own, as documentFacts writes it.
    for (const edge of [1, 65_536, DOCUMENT_DIMENSION_MAX]) {
      for (const key of ["width", "height"] as const) {
        const facts = written({ [key]: edge });
        expect(facts).toEqual({ [key]: edge });
        expect(isDocumentDimension(facts[key])).toBe(true);
      }
    }
  });
});

// P6, C6: a Kopje Note's Documents, served by the object endpoint, keep every width, height and duration through the
// signed inbox to the stored row, whatever the type; the REST answer shows the duration and the edges only as a pair. One attachment a Note, as the post route
// takes a video or audio file alone, seeded as test/media.test.ts does: posted as an image, then given its facts.
describe("a served Kopje Note's media facts, received again (#1896)", () => {
  type Served = { attachment: Record<string, unknown>[]; "@context": unknown };
  let next = 0;

  async function served(
    t: Setup,
    row: { type: string; contentType: string | null; meta: Record<string, unknown>; focus?: [number, number] },
  ): Promise<Served> {
    const id = `1896000000000${String(++next).padStart(5, "0")}`;
    await sql(
      t.store,
      "INSERT INTO media_attachments (id, account_id, type, url) VALUES (?, ?, 'image', 'https://kopje.test/m/' || ?)",
      id,
      ALICE,
      id,
    );
    const posted = await t.request("/api/v1/statuses", {
      method: "POST",
      headers: { authorization: `Bearer ${t.tokens.alice}`, "content-type": "application/json" },
      body: JSON.stringify({ status: "facts", media_ids: [id] }),
    });
    expect(posted.status).toBe(200);
    const { uri } = await posted.json<{ uri: string }>();
    const [x, y] = row.focus ?? [0, 0];
    await sql(
      t.store,
      `UPDATE media_attachments SET type = ?, content_type = ?, meta = ?, focus_x = ?, focus_y = ?, focus_given = ?
				WHERE id = ?`,
      row.type,
      row.contentType,
      JSON.stringify({ original: row.meta }),
      x,
      y,
      row.focus === undefined ? 0 : 1,
      id,
    );
    const response = await t.request(new URL(uri).pathname, { headers: { accept: AP } });
    expect(response.status).toBe(200);
    return response.json<Served>();
  }

  it("keeps the facts a served Kopje Note's Documents carry, through the signed inbox to SQL and REST", async () => {
    const t = await setup();
    const bob = await mastodonActor(t.web, "bob");
    await followed(t, bob);
    const size = (width: number, height: number) => ({
      width,
      height,
      size: `${width}x${height}`,
      aspect: width / height,
    });
    const cases: {
      row: Parameters<typeof served>[1];
      document: Record<string, unknown>;
      stored: { type: string; meta: unknown };
      shown: unknown;
    }[] = [
      {
        row: {
          type: "video",
          contentType: "video/mp4",
          meta: { width: 70_000, height: 1080, duration: 29.963854166666668 },
          focus: [0.5, -0.25],
        },
        document: {
          mediaType: "video/mp4",
          width: 70_000,
          height: 1080,
          duration: "PT29.964S",
          focalPoint: [0.5, -0.25],
        },
        stored: { type: "video", meta: { original: { width: 70_000, height: 1080, duration: 29.964 } } },
        shown: { original: { ...size(70_000, 1080), duration: 29.964 }, focus: { x: 0.5, y: -0.25 } },
      },
      {
        row: { type: "video", contentType: "video/mp4", meta: { width: 640, height: 640.5 } },
        document: { mediaType: "video/mp4", width: 640 },
        stored: { type: "video", meta: { original: { width: 640 } } },
        // Stored, but a lone edge is shown as none (status-presenter.ts presentedOriginal).
        shown: null,
      },
      {
        row: { type: "audio", contentType: "audio/mpeg", meta: { duration: 0.0001 } },
        document: { mediaType: "audio/mpeg", duration: "PT0.0S" },
        stored: { type: "audio", meta: { original: { duration: 0 } } },
        shown: { original: { duration: 0 } },
      },
      {
        row: { type: "image", contentType: "image/webp", meta: { width: 65_536, height: 1, duration: 8 } },
        document: { mediaType: "image/webp", width: 65_536, height: 1, duration: "PT8.0S" },
        stored: { type: "image", meta: { original: { width: 65_536, height: 1, duration: 8 } } },
        shown: { original: { ...size(65_536, 1), duration: 8 } },
      },
      {
        row: { type: "video", contentType: null, meta: { duration: 8 } },
        document: { mediaType: null, duration: "PT8.0S" },
        stored: { type: "unknown", meta: { original: { duration: 8 } } },
        shown: { original: { duration: 8 } },
      },
    ];
    for (const { row, document, stored, shown } of cases) {
      const note = await served(t, row);
      const [attachment] = note.attachment;
      const { type, url, name, ...facts } = attachment!;
      expect([type, url, name, facts]).toEqual([
        "Document",
        expect.stringMatching(/^https:\/\/kopje\.test\/m\//),
        null,
        document,
      ]);

      const received = mastodonNote(bob, { attachment: note.attachment });
      expect(await t.post(bob, create(bob, received, note["@context"]))).toBe(202);
      const status = (await statusRow(t.store, received.id))!;
      const rows = await sql<{ type: string; meta: string | null }>(
        t.store,
        "SELECT type, meta FROM media_attachments WHERE status_id = ?",
        status.id,
      );
      expect(rows.map((m) => ({ type: m.type, meta: m.meta === null ? null : JSON.parse(m.meta) }))).toEqual([stored]);
      const answer = await t.api<{ media_attachments: { meta: unknown }[] }>(`/api/v1/statuses/${status.id}`);
      expect(answer.body.media_attachments.map((m) => m.meta)).toEqual([shown]);
    }
  });
});

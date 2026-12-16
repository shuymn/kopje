import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { run } from "../cli/lib/main.js";

type Call = { url: string; method: string; headers: Record<string, string>; body: string | undefined };

async function cli(argv: string[], env: Record<string, string | undefined>, answer = new Response("[]")) {
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const code = await run({
    argv,
    env,
    stdout: { write: (chunk: string) => out.push(chunk) },
    stderr: { write: (chunk: string) => err.push(chunk) },
    fetchImpl: (input: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: input instanceof Request ? input.url : input.toString(),
        method: init?.method ?? "GET",
        headers: init?.headers as Record<string, string>,
        body: init?.body as string | undefined,
      });
      return Promise.resolve(answer);
    },
  });
  return { code, calls, out: out.join(""), err: err.join("") };
}

const ENV = {
  KOPJE_ORIGIN: "https://kopje.test",
  CF_ACCESS_CLIENT_ID: "cli.access",
  CF_ACCESS_CLIENT_SECRET: "secret",
};

describe("kopje-admin", () => {
  it("prints its usage and needs KOPJE_ORIGIN to call the instance", async () => {
    expect((await cli(["--help"], {})).out).toMatch(/^Usage: kopje-admin/);
    const missing = await cli(["health"], {});
    expect(missing).toMatchObject({ code: 1, calls: [], err: "kopje-admin: KOPJE_ORIGIN is required\n" });
    expect((await cli(["invitation", "add", "only@kopje.test"], ENV)).code).toBe(1);
  });

  it("calls /admin with the Access service token headers", async () => {
    const health = await cli(["health"], ENV, new Response('{"ok":true}'));
    expect(health).toMatchObject({ code: 0, out: '{"ok":true}\n' });
    expect(health.calls[0]).toMatchObject({
      url: "https://kopje.test/admin/health",
      method: "GET",
      headers: { "cf-access-client-id": "cli.access", "cf-access-client-secret": "secret" },
    });

    expect((await cli(["invitation", "list"], ENV)).calls[0]?.url).toBe("https://kopje.test/admin/invitations");
    const added = await cli(["invitation", "add", "bob@kopje.test", "bob"], ENV, new Response("{}", { status: 201 }));
    expect(added.calls[0]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ email: "bob@kopje.test", username: "bob" }),
      headers: { "content-type": "application/json" },
    });
    const removed = await cli(["invitation", "remove", "bob+x@kopje.test"], ENV, new Response(null, { status: 204 }));
    expect(removed).toMatchObject({ code: 0, out: "" });
    expect(removed.calls[0]).toMatchObject({
      method: "DELETE",
      url: "https://kopje.test/admin/invitations/bob%2Bx%40kopje.test",
    });

    const refused = await cli(["invitation", "list"], ENV, new Response('{"error":"Forbidden"}', { status: 403 }));
    expect(refused).toMatchObject({ code: 1, err: 'kopje-admin: 403 {"error":"Forbidden"}\n' });
  });

  it("exports the backup to stdout or a file and imports one from a file", async () => {
    const dump = '{"kind":"header","domain":"kopje.test"}\n{"kind":"trailer","counts":{"instance":1}}\n';
    const dir = mkdtempSync(join(tmpdir(), "kopje-admin-"));
    const path = join(dir, "backup.ndjson");
    try {
      const printed = await cli(["export"], ENV, new Response(dump));
      expect(printed).toMatchObject({ code: 0, out: dump, err: "" });
      expect(printed.calls[0]).toMatchObject({
        url: "https://kopje.test/admin/export",
        method: "GET",
        headers: { accept: "application/x-ndjson", "cf-access-client-id": "cli.access" },
      });

      const refused = await cli(["export", "--out", path], ENV, new Response("Forbidden", { status: 403 }));
      expect(refused).toMatchObject({ code: 1, out: "", err: "kopje-admin: 403 Forbidden\n" });
      expect(existsSync(path)).toBe(false);
      const written = await cli(["export", "--out", path], ENV, new Response(dump));
      expect(written).toMatchObject({ code: 0, out: "" });
      expect(readFileSync(path, "utf8")).toBe(dump);

      const answer = '{"ok":true,"counts":{"instance":1}}';
      const imported = await cli(["import", path], ENV, new Response(answer));
      expect(imported).toMatchObject({ code: 0, out: `${answer}\n` });
      expect(imported.calls[0]).toMatchObject({
        url: "https://kopje.test/admin/import",
        method: "POST",
        body: dump,
        headers: { "content-type": "application/x-ndjson", "cf-access-client-secret": "secret" },
      });
      const occupied = await cli(["import", path], ENV, new Response('{"error":"occupied"}', { status: 409 }));
      expect(occupied).toMatchObject({ code: 1, err: 'kopje-admin: 409 {"error":"occupied"}\n' });

      for (const argv of [["export", "--out"], ["export", path], ["import"], ["import", path, "again"]]) {
        expect(await cli(argv, ENV), argv.join(" ")).toMatchObject({ code: 1, calls: [] });
      }
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});

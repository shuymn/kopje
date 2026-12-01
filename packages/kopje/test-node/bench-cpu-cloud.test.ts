import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type Configs, ready, wranglerCloud } from "../bench/migration-cpu/cloud.mjs";

// The release screen's Cloudflare side (bench/migration-cpu/cloud.mjs) over a fake wrangler: a Worker is deployed over
// or deleted only when every version of its current deployment carries this state directory's BENCH_OWNER, and
// nothing proceeds when that cannot be read. No wrangler runs here.

const OWNER = "a".repeat(32);
const base = mkdtempSync(join(tmpdir(), "bench-cpu-cloud-"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

type Answer = { code: number | null; output: string };
const absent: Answer = { code: 1, output: "✘ [ERROR] This Worker does not exist on your account. [code: 10007]" };
const deployment = (...ids: string[]): Answer => ({
  code: 0,
  output: JSON.stringify({ versions: ids.map((id) => ({ version_id: id, percentage: 100 })) }),
});
const version = (owner: string | null): Answer => ({
  code: 0,
  output: JSON.stringify({
    resources: { bindings: owner === null ? [] : [{ type: "plain_text", name: "BENCH_OWNER", text: owner }] },
  }),
});

// A wrangler that answers `deployments status` with `status` (then `absent` once deleted), `versions view <id>` from
// `versions`, and records every command.
function fakeWrangler(status: Answer, versions: Record<string, Answer> = {}) {
  const seen: string[] = [];
  const configs: Record<string, unknown>[] = [];
  let deleted = false;
  const run = (_cwd: string, args: string[]) => {
    seen.push(args.slice(0, 2).join(" "));
    const [command, sub] = args;
    if (command === "deployments" && sub === "status") {
      return Promise.resolve(deleted ? absent : status);
    }
    if (command === "versions" && sub === "view") {
      // An unknown version fails, though its output still names this owner: the exit code alone decides.
      return Promise.resolve(versions[args[2]!] ?? { ...version(OWNER), code: 1 });
    }
    if (command === "delete") {
      deleted = true;
      return Promise.resolve({ code: 0, output: "Successfully deleted" });
    }
    if (command === "deploy") {
      configs.push(JSON.parse(readFileSync(args[2]!, "utf8")) as Record<string, unknown>);
      return Promise.resolve({
        code: 0,
        output: "https://w.example.workers.dev\nCurrent Version ID: 00000000-0000-0000-0000-000000000000",
      });
    }
    return Promise.resolve({ code: 1, output: "unexpected" });
  };
  return { run, seen, configs };
}

function cloudOver(fake: ReturnType<typeof fakeWrangler>, over: Partial<Parameters<typeof wranglerCloud>[0]> = {}) {
  const state = mkdtempSync(join(base, "state-"));
  return wranglerCloud({
    state,
    token: "t".repeat(64),
    tmp: join(base, "tmp"),
    owner: OWNER,
    run: fake.run,
    readiness: () => Promise.resolve(true),
    sleep: () => Promise.resolve(),
    ...over,
  });
}

const CONFIGS: Configs = { harness: { name: "h" }, tail: { name: "h-tail" } };

describe("deleting a Worker", () => {
  it("deletes one whose every version carries the owner, and confirms it is gone", async () => {
    const fake = fakeWrangler(deployment("v1", "v2"), { v1: version(OWNER), v2: version(OWNER) });
    expect(await cloudOver(fake).remove("h", OWNER)).toBe(true);
    expect(fake.seen).toContain("delete h");
  });

  it("answers an absent Worker as gone without deleting", async () => {
    const fake = fakeWrangler(absent);
    expect(await cloudOver(fake).remove("h", OWNER)).toBe(true);
    expect(fake.seen.some((c) => c.startsWith("delete"))).toBe(false);
  });

  const unknown: [string, ReturnType<typeof fakeWrangler>, RegExp][] = [
    [
      "a status that fails otherwise",
      fakeWrangler({ code: 1, output: '{"error":"rate limited"}' }),
      /deployments status exited with 1/,
    ],
    ["a deployment with no version", fakeWrangler({ code: 0, output: "{}" }), /no version was read/],
    ["an empty version list", fakeWrangler(deployment()), /no version was read/],
    ["a version that cannot be read", fakeWrangler(deployment("v1")), /could not be read/],
    [
      "one version of another owner",
      fakeWrangler(deployment("v1", "v2"), { v1: version(OWNER), v2: version("b".repeat(32)) }),
      /v2 does not carry/,
    ],
    ["a version without the owner", fakeWrangler(deployment("v1"), { v1: version(null) }), /does not carry/],
  ];
  for (const [name, fake, why] of unknown) {
    it(`deletes nothing on ${name}`, async () => {
      await expect(cloudOver(fake).remove("h", OWNER)).rejects.toThrow(why);
      expect(fake.seen.some((c) => c.startsWith("delete"))).toBe(false);
    });
  }
});

describe("deploying", () => {
  it("deploys over nothing, or over Workers this state directory owns", async () => {
    for (const fake of [fakeWrangler(absent), fakeWrangler(deployment("v1"), { v1: version(OWNER) })]) {
      expect(await cloudOver(fake).deploy(CONFIGS)).toEqual({
        versionId: "00000000-0000-0000-0000-000000000000",
      });
      expect(fake.seen.filter((c) => c.startsWith("deploy --config"))).toHaveLength(2);
    }
  });

  it("answers once each Worker reports its role and this deploy's id, which each config carries", async () => {
    const fake = fakeWrangler(absent);
    // A responder that is not yet this deploy (404, an older deploy id) twice, then the deploy itself.
    let tries = 0;
    const asked: { role: string; deploy: string }[] = [];
    const cloud = cloudOver(fake, {
      deployId: () => "d".repeat(32),
      readiness: (_url, _token, expected) => {
        asked.push(expected);
        tries += 1;
        return Promise.resolve(tries > 2);
      },
    });
    expect(await cloud.deploy(CONFIGS)).toEqual({ versionId: "00000000-0000-0000-0000-000000000000" });
    expect(fake.configs.map((c) => [c["name"], (c["vars"] as Record<string, string>)["BENCH_DEPLOY"]])).toEqual([
      ["h-tail", "d".repeat(32)],
      ["h", "d".repeat(32)],
    ]);
    expect(new Set(asked.map((a) => `${a.role} ${a.deploy}`))).toEqual(
      new Set([`tail ${"d".repeat(32)}`, `harness ${"d".repeat(32)}`]),
    );
  });

  it("fails within the deadline, its tries and their answers counted, when a Worker is never ready", async () => {
    let clock = 0;
    const overruns: number[] = [];
    const never = cloudOver(fakeWrangler(absent), {
      now: () => clock,
      // Each try takes as long as it is allowed (a fetch that hangs to its timeout), and each pause runs long.
      readiness: (_url, _token, _expected, timeoutMs) => {
        if (clock + timeoutMs > 180_000) {
          overruns.push(clock + timeoutMs);
        }
        clock += timeoutMs;
        return Promise.resolve(false);
      },
      sleep: (ms) => {
        clock += ms + 4_500;
        return Promise.resolve();
      },
    });
    await expect(never.deploy(CONFIGS)).rejects.toThrow(/was not ready within 180 s/);
    expect(overruns).toEqual([]);
  });

  it("deploys nothing over a Worker of the same name that another owns", async () => {
    const fake = fakeWrangler(deployment("v1"), { v1: version("b".repeat(32)) });
    await expect(cloudOver(fake).deploy(CONFIGS)).rejects.toThrow(/does not carry/);
    expect(fake.seen.some((c) => c.startsWith("deploy --config"))).toBe(false);
  });
});

describe("a Worker's readiness", () => {
  // A local responder: each path answers as one kind of URL a deploy may meet.
  const answers = new Map<string, (res: ServerResponse) => void>([
    [
      "/ok/ready",
      (res) => res.writeHead(200, { "content-type": "application/json" }).end('{"role":"harness","deploy":"d1"}'),
    ],
    ["/old/ready", (res) => res.writeHead(200).end('{"role":"harness","deploy":"d0"}')],
    ["/tail/ready", (res) => res.writeHead(200).end('{"role":"tail","deploy":"d1"}')],
    ["/moved/ready", (res) => res.writeHead(302, { location: "/ok/ready" }).end()],
    ["/forbidden/ready", (res) => res.writeHead(403).end("forbidden")],
    ["/slow/ready", () => {}],
  ]);
  let server: Server;
  let origin: string;
  const tokens: (string | undefined)[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      tokens.push(req.headers.authorization);
      (answers.get(req.url ?? "") ?? ((r: ServerResponse) => r.writeHead(404).end("<html>")))(res);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it("is this deploy's role and id answered directly with the token, and nothing else", async () => {
    const expected = { role: "harness", deploy: "d1" };
    const at = (path: string, timeout = 2_000) => ready(`${origin}${path}`, "t".repeat(64), expected, timeout);
    expect(await at("/ok")).toBe(true);
    expect(tokens.at(-1)).toBe(`Bearer ${"t".repeat(64)}`);
    for (const path of ["/old", "/tail", "/moved", "/forbidden", "/missing"]) {
      expect(await at(path), path).toBe(false);
    }
    const started = Date.now();
    expect(await at("/slow", 200)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

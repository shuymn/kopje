import { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { type Configs, ready, rpc, wrangler, wranglerCloud } from "../bench/migration-cpu/cloud.mjs";
import { releaseLock, takeLock } from "../bench/migration-cpu/state.mjs";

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
function fakeWrangler(
  status: Answer,
  versions: Record<string, Answer> = {},
  subdomain = (_name: string) => "acct",
  versionLine = "Current Version ID: 00000000-0000-0000-0000-000000000000",
) {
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
      const config = JSON.parse(readFileSync(args[2]!, "utf8")) as Record<string, unknown>;
      configs.push(config);
      // Another Worker's workers.dev URL printed first: never the one asked for readiness.
      return Promise.resolve({
        code: 0,
        output:
          `see https://unrelated.elsewhere.workers.dev\nhttps://${String(config["name"])}.${subdomain(String(config["name"]))}` +
          `.workers.dev\n${versionLine}`,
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
    names: NAMES,
    ...over,
  });
}

const CONFIGS: Configs = { harness: { name: "h" }, tail: { name: "h-tail" } };
const NAMES = { harness: "h", tail: "h-tail" };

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
    const urls = new Set<string>();
    const cloud = cloudOver(fake, {
      deployId: () => "d".repeat(32),
      readiness: (url, _token, expected) => {
        urls.add(url);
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
    // The token goes only to each Worker's own URL on the account's subdomain.
    expect(urls).toEqual(new Set(["https://h-tail.acct.workers.dev", "https://h.acct.workers.dev"]));
  });

  it("asks nothing of Workers on two subdomains, and records where they answer only once both are ready", async () => {
    let asked = 0;
    const split = cloudOver(
      fakeWrangler(absent, {}, (name) => (name === "h" ? "acct" : "other")),
      {
        readiness: () => {
          asked += 1;
          return Promise.resolve(true);
        },
      },
    );
    await expect(split.deploy(CONFIGS)).rejects.toThrow(/more than one workers.dev subdomain/);
    expect(asked).toBe(0);
    const state = mkdtempSync(join(base, "state-"));
    const never = wranglerCloud({
      state,
      token: "t".repeat(64),
      tmp: join(base, "tmp"),
      owner: OWNER,
      run: fakeWrangler(absent).run,
      names: NAMES,
      readiness: () => Promise.resolve(false),
      sleep: () => Promise.resolve(),
      now: (() => {
        let clock = 0;
        return () => (clock += 1_000);
      })(),
    });
    await expect(never.deploy(CONFIGS)).rejects.toThrow(/was not ready/);
    expect(existsSync(join(state, "workers.json"))).toBe(false);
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

  it("refuses a deploy that printed no version id, and a Worker ready only past the deadline", async () => {
    await expect(cloudOver(fakeWrangler(absent, {}, () => "acct", "")).deploy(CONFIGS)).rejects.toThrow(
      /printed no version id/,
    );
    let clock = 0;
    const state = mkdtempSync(join(base, "state-"));
    const late = wranglerCloud({
      state,
      token: "t".repeat(64),
      tmp: join(base, "tmp"),
      owner: OWNER,
      run: fakeWrangler(absent).run,
      names: NAMES,
      now: () => clock,
      sleep: () => Promise.resolve(),
      // The answer comes back after the deadline.
      readiness: () => {
        clock += 181_000;
        return Promise.resolve(true);
      },
    });
    await expect(late.deploy(CONFIGS)).rejects.toThrow(/answered ready only after 180 s/);
    expect(existsSync(join(state, "workers.json"))).toBe(false);
  });

  it("sends no token to a recorded URL that is not the Worker's own on one subdomain", async () => {
    const sent: string[] = [];
    const fetched = globalThis.fetch;
    globalThis.fetch = ((url: string) => {
      sent.push(url);
      return Promise.reject(new Error("no network here"));
    }) as typeof fetch;
    try {
      for (const saved of [
        { harness: "https://other.acct.workers.dev", tail: "https://h-tail.acct.workers.dev" },
        { harness: "https://h.acct.workers.dev", tail: "https://h-tail.another.workers.dev" },
        { harness: "https://h.acct.workers.dev.evil.example", tail: "https://h-tail.acct.workers.dev" },
      ]) {
        const state = mkdtempSync(join(base, "state-"));
        writeFileSync(join(state, "workers.json"), JSON.stringify({ ...saved, versionId: null }));
        const cloud = cloudOver(fakeWrangler(absent), { state });
        const refused = /does not name h's and h-tail's URLs on one subdomain/;
        await expect(cloud.call("kept", "state", [null])).rejects.toThrow(refused);
        await expect(cloud.events(0)).rejects.toThrow(refused);
        await expect(cloud.probe("a".repeat(32))).rejects.toThrow(refused);
      }
      expect(sent).toEqual([]);
      const state = mkdtempSync(join(base, "state-"));
      writeFileSync(
        join(state, "workers.json"),
        JSON.stringify({ harness: "https://h.acct.workers.dev", tail: "https://h-tail.acct.workers.dev" }),
      );
      await expect(cloudOver(fakeWrangler(absent), { state }).call("kept", "state", [null])).rejects.toThrow(
        /no network here/,
      );
      expect(sent).toEqual(["https://h.acct.workers.dev/rpc/state"]);
    } finally {
      globalThis.fetch = fetched;
    }
  });

  it("deploys nothing over a Worker of the same name that another owns", async () => {
    const fake = fakeWrangler(deployment("v1"), { v1: version("b".repeat(32)) });
    await expect(cloudOver(fake).deploy(CONFIGS)).rejects.toThrow(/does not carry/);
    expect(fake.seen.some((c) => c.startsWith("deploy --config"))).toBe(false);
  });
});

describe("a Worker's readiness", () => {
  // A local responder: each path answers as one kind of URL a deploy may meet.
  function answer(url: string | undefined, res: ServerResponse) {
    switch (url) {
      case "/ok/ready":
        res.writeHead(200, { "content-type": "application/json" }).end('{"role":"harness","deploy":"d1"}');
        return;
      case "/old/ready":
        res.writeHead(200).end('{"role":"harness","deploy":"d0"}');
        return;
      case "/tail/ready":
        res.writeHead(200).end('{"role":"tail","deploy":"d1"}');
        return;
      case "/moved/ready":
        res.writeHead(302, { location: "/ok/ready" }).end();
        return;
      case "/forbidden/ready":
        res.writeHead(403).end("forbidden");
        return;
      case "/slow/ready":
        return;
      case "/moved/rpc/state":
        res.writeHead(302, { location: "/ok/rpc/state" }).end();
        return;
      case "/ok/rpc/state":
        res.writeHead(200, { "content-type": "application/json" }).end('{"value":1}');
        return;
      default:
        res.writeHead(404).end("<html>");
    }
  }
  let server: Server;
  let origin: string;
  const tokens: (string | undefined)[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      tokens.push(req.headers.authorization);
      answer(req.url, res);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it("follows no redirect on a call to the Workers either", async () => {
    expect(await rpc(`${origin}/ok`, "t".repeat(64), "kept", "state", [null])).toBe(1);
    // A bound from the monotonic clock is fractional.
    expect(await rpc(`${origin}/ok`, "t".repeat(64), "kept", "state", [null], { timeoutMs: 1_000.5 })).toBe(1);
    await expect(rpc(`${origin}/moved`, "t".repeat(64), "kept", "state", [null])).rejects.toThrow(/^302/);
  });

  it("is this deploy's role and id answered directly with the token, and nothing else", async () => {
    const expected = { role: "harness", deploy: "d1" };
    const at = (path: string, timeout = 2_000) => ready(`${origin}${path}`, "t".repeat(64), expected, timeout);
    expect(await at("/ok")).toBe(true);
    expect(await at("/ok", 1_000.5)).toBe(true);
    expect(tokens.at(-1)).toBe(`Bearer ${"t".repeat(64)}`);
    for (const path of ["/old", "/tail", "/moved", "/forbidden", "/missing"]) {
      expect(await at(path), path).toBe(false);
    }
    const started = Date.now();
    expect(await at("/slow", 200)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("a wrangler process in the lock", () => {
  it("is recorded in the command's lock while it runs, and removed when it ends", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-cpu-lock-"));
    try {
      takeLock(dir, process.pid, () => false);
      const lock = () => JSON.parse(readFileSync(join(dir, "lock"), "utf8")) as { children?: number[] };
      const ran = wrangler(dir, dir, ["--version"], { ...process.env, WRANGLER_SEND_METRICS: "false" });
      expect(lock().children).toEqual([expect.any(Number)]);
      expect((await ran).code).toBe(0);
      expect(lock().children).toEqual([]);
      releaseLock(dir, process.pid, () => false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is stopped, and answered only once gone, when its pid cannot be recorded", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-cpu-lock-"));
    try {
      takeLock(dir, process.pid, () => false);
      // The lock's next write lands on a directory and fails.
      mkdirSync(join(dir, "lock.tmp"));
      const ran = await wrangler(dir, dir, ["--version"], { ...process.env, WRANGLER_SEND_METRICS: "false" });
      expect(ran.code).toBeNull();
      expect(ran.output).toMatch(/could not be recorded .*; stopped by SIGKILL$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is answered only once it has closed when the kill itself fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-cpu-lock-"));
    const kill = vi.spyOn(ChildProcess.prototype, "kill").mockImplementation(() => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    });
    try {
      takeLock(dir, process.pid, () => false);
      mkdirSync(join(dir, "lock.tmp"));
      const ran = await wrangler(dir, dir, ["--version"], { ...process.env, WRANGLER_SEND_METRICS: "false" });
      expect(kill).toHaveBeenCalled();
      // Not killed: it ran to its own end, and only then was answered.
      expect(ran).toMatchObject({
        code: null,
        output: expect.stringMatching(/could not be recorded .*; stopped by null$/),
      });
    } finally {
      kill.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drains an unrecorded child's output, so that one the kill missed ends rather than blocks on a full pipe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-cpu-lock-"));
    const kill = vi.spyOn(ChildProcess.prototype, "kill").mockReturnValue(false);
    try {
      // Before wrangler starts, the child writes far more than a pipe holds.
      const loud = join(dir, "loud.cjs");
      writeFileSync(loud, 'process.stdout.write("x".repeat(4 * 1024 * 1024));\n');
      takeLock(dir, process.pid, () => false);
      mkdirSync(join(dir, "lock.tmp"));
      const ran = await wrangler(dir, dir, ["--version"], {
        ...process.env,
        WRANGLER_SEND_METRICS: "false",
        NODE_OPTIONS: `--require ${loud}`,
      });
      expect(ran.output).toMatch(/could not be recorded .*; stopped by null$/);
    } finally {
      kill.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("is answered on its close even when the lock cannot drop it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-cpu-lock-"));
    try {
      takeLock(dir, process.pid, () => false);
      const ran = wrangler(dir, dir, ["--version"], { ...process.env, WRANGLER_SEND_METRICS: "false" });
      // The lock's next rewrite, the drop at close, fails.
      mkdirSync(join(dir, "lock.tmp"));
      expect((await ran).code).toBe(0);
      expect(JSON.parse(readFileSync(join(dir, "lock"), "utf8"))).toMatchObject({ children: [expect.any(Number)] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

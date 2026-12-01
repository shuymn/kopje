import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { type Configs, wranglerCloud } from "../bench/migration-cpu/cloud.mjs";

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
      return Promise.resolve({
        code: 0,
        output: "https://w.example.workers.dev\nCurrent Version ID: 00000000-0000-0000-0000-000000000000",
      });
    }
    return Promise.resolve({ code: 1, output: "unexpected" });
  };
  return { run, seen };
}

function cloudOver(
  fake: ReturnType<typeof fakeWrangler>,
  serving: (url: string) => Promise<boolean> = () => Promise.resolve(true),
  sleep: (ms: number) => Promise<unknown> = () => Promise.resolve(),
) {
  const state = mkdtempSync(join(base, "state-"));
  return wranglerCloud({
    state,
    token: "t".repeat(64),
    tmp: join(base, "tmp"),
    owner: OWNER,
    run: fake.run,
    serving,
    sleep,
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

  it("answers once every deployed URL serves, and fails when one never does", async () => {
    const tries: string[] = [];
    const ready = cloudOver(fakeWrangler(absent), (url) => {
      tries.push(url);
      return Promise.resolve(tries.length > 2);
    });
    expect(await ready.deploy(CONFIGS)).toEqual({ versionId: "00000000-0000-0000-0000-000000000000" });
    expect(tries.length).toBeGreaterThanOrEqual(4);
    let slept = 0;
    const never = cloudOver(
      fakeWrangler(absent),
      () => Promise.resolve(false),
      (ms) => {
        slept += ms;
        return Promise.resolve();
      },
    );
    await expect(never.deploy(CONFIGS)).rejects.toThrow(/did not serve within 180 s/);
    expect(slept).toBe(180_000);
  });

  it("deploys nothing over a Worker of the same name that another owns", async () => {
    const fake = fakeWrangler(deployment("v1"), { v1: version("b".repeat(32)) });
    await expect(cloudOver(fake).deploy(CONFIGS)).rejects.toThrow(/does not carry/);
    expect(fake.seen.some((c) => c.startsWith("deploy --config"))).toBe(false);
  });
});

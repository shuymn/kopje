import type { Context } from "hono";

import { BACKUP_CONTENT_TYPE, backupAdminId, type BackupLine, backupReader, lineSplitter } from "../core/backup";
import { coreStore } from "../db/core-store";
import { importPublicKeyPem, RSA_ALGORITHM, unwrapStoredKey } from "../security/key-wrap";

type Admin = { Bindings: Env };

type KeyClaim = { owner: string; wrapped: string; pems: string[] };

export async function exportBackup(c: Context<Admin>): Promise<Response> {
  return new Response(await coreStore(c.env).exportBackup(), {
    headers: {
      "content-type": BACKUP_CONTENT_TYPE,
      "content-disposition": 'attachment; filename="kopje-backup.ndjson"',
      "cache-control": "no-store",
    },
  });
}

async function holdsKey(kek: string, { wrapped, pems }: KeyClaim): Promise<boolean> {
  try {
    const privateKey = await unwrapStoredKey(kek, wrapped);
    const probe = crypto.getRandomValues(new Uint8Array(32));
    const signature = await crypto.subtle.sign(RSA_ALGORITHM, privateKey, probe);
    const verified = await Promise.all(
      pems.map(async (pem) => crypto.subtle.verify(RSA_ALGORITHM, await importPublicKeyPem(pem), signature, probe)),
    );
    return verified.every(Boolean);
  } catch {
    return false;
  }
}

async function keyRefusal(kek: string, claims: readonly KeyClaim[]): Promise<string | null> {
  if (kek === "") {
    return "USER_KEK is not set, so the dump's signing keys cannot be checked";
  }
  for (const claim of claims) {
    if (!(await holdsKey(kek, claim))) {
      return `USER_KEK does not unwrap the signing key of ${claim.owner}, or the key is not its public key's`;
    }
  }
  return null;
}

function auditOf(domain: string, kek: string) {
  const reader = backupReader();
  const claims: KeyClaim[] = [];
  const locals: { id: string; role: string }[] = [];
  let adminAccountId: string | null = null;

  const noted = (record: BackupLine): string | null => {
    if (record.kind === "header" && record.domain.toLowerCase() !== domain.toLowerCase()) {
      return `The dump is of ${record.domain}, and this instance is ${domain}`;
    }
    if (record.kind === "instance") {
      const { admin_account_id, instance_wrapped_privkey: wrapped, instance_pubkey_pem: pem } = record.data;
      adminAccountId = admin_account_id;
      if (wrapped !== null) {
        claims.push({ owner: "the instance actor", wrapped, pems: [pem ?? ""] });
      }
    }
    if (record.kind === "account" && record.local !== null) {
      const { id, username, public_key_pem: served } = record.data;
      const { role, wrapped_privkey: wrapped, pubkey_pem: pem } = record.local;
      locals.push({ id, role });
      claims.push({ owner: `@${username}`, wrapped, pems: served === pem ? [pem] : [pem, served ?? ""] });
    }
    return null;
  };

  return {
    read(line: string): BackupLine | { refused: string } {
      const record = reader.accept(line);
      const refused = "refused" in record ? record.refused : noted(record);
      return refused === null ? record : { refused };
    },
    async finish(): Promise<string | null> {
      const unfinished = reader.finish();
      if (unfinished !== null) {
        return unfinished.refused;
      }
      if (backupAdminId(adminAccountId, locals) === null) {
        return "The dump names no local account as the instance's admin";
      }
      return keyRefusal(kek, claims);
    },
  };
}

// The trailer is withheld until every check passed: CoreStore commits nothing of a dump that reaches it without one,
// so a refusal here needs no error to cross the RPC stream.
function audited(body: ReadableStream<Uint8Array>, domain: string, kek: string) {
  const audit = auditOf(domain, kek);
  const splitter = lineSplitter();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let trailer: string | null = null;
  let refusal: string | null = null;

  const pass = (lines: readonly string[], controller: TransformStreamDefaultController<Uint8Array>) => {
    for (const line of lines) {
      if (refusal !== null) {
        return;
      }
      const record = audit.read(line);
      if ("refused" in record) {
        refusal = record.refused;
      } else if (record.kind === "trailer") {
        trailer = line;
      } else {
        controller.enqueue(encoder.encode(`${line}\n`));
      }
    }
  };

  const stream = body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => pass(splitter.push(decoder.decode(chunk, { stream: true })), controller),
      async flush(controller) {
        const last = splitter.push(decoder.decode()).concat(splitter.rest() === "" ? [] : [splitter.rest()]);
        pass(last, controller);
        refusal ??= await audit.finish();
        if (refusal === null && trailer !== null) {
          controller.enqueue(encoder.encode(`${trailer}\n`));
        }
      },
    }),
  );
  return { stream, refusal: () => refusal };
}

export async function importBackup(c: Context<Admin>): Promise<Response> {
  const store = coreStore(c.env);
  const { domain } = (await store.instance()).config;
  const body = c.req.raw.body as ReadableStream<Uint8Array> | null;
  if (domain === null || body === null) {
    return c.json({ error: "An import takes a dump as its body" }, 422);
  }
  const dump = audited(body, domain, c.env.USER_KEK ?? "");
  const outcome = await store.importBackup(dump.stream);
  const refusal = dump.refusal();
  if (refusal !== null) {
    return c.json({ error: refusal }, 422);
  }
  if ("refused" in outcome) {
    return c.json({ error: outcome.detail }, outcome.refused === "occupied" ? 409 : 422);
  }
  return c.json({ ok: true, counts: outcome.counts });
}

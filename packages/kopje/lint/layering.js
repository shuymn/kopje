import { packagePath } from "./paths.js";

// Architectural dependency rules for Kopje v0.11.0:
//   - Top-level entry (`worker.ts`, `version.ts`): wires all layers together.
//   - `federation`, `mastodon`: protocol & HTTP handlers; may call `db`, `stream`, `core`, `platform`, `security`.
//   - `web`: pure Hono JSX SSR view; may import `web`, `mastodon/types` & `mastodon/oembed`, `core`, `platform`,
//     `security` (NEVER `db`, `stream`, `federation`, or `cloudflare:*`).
//   - `db`: CoreStore SQLite DO; may import `db`, `core`, `platform`, `security`, `cloudflare:*`, `migrations/*.sql`
//     (NEVER `stream`, `mastodon`, `web`, `federation`, `hono`, or `@fedify/*`).
//   - `stream`: UserStream WebSocket DO; may import `stream`, `core`, `platform`, `cloudflare:*`
//     (NEVER `db`, `security`, `mastodon`, `web`, `federation`, `hono`, or `@fedify/*`).
//   - `core`: domain rules; may import `core` and `platform` only (NEVER `db`, `stream`, `mastodon`, `web`,
//     `federation`, `cloudflare:*`, `hono`, or `@fedify/*`).
//   - `core/reducers/*`: 100% pure state reducers; may import `core/*` ONLY (zero `platform` or external packages).
//   - `platform`, `security`: shared primitives; may import `platform` and `security` only.
//   - `client`: standalone browser bundle; may import `client/*` ONLY.

const ALLOWED_INTERNAL = {
  worker: new Set(["worker", "federation", "mastodon", "web", "db", "stream", "core", "platform", "security"]),
  federation: new Set(["federation", "db", "stream", "core", "platform", "security"]),
  mastodon: new Set(["mastodon", "db", "stream", "core", "platform", "security"]),
  web: new Set(["web", "mastodon", "core", "platform", "security"]),
  db: new Set(["db", "core", "platform", "security"]),
  stream: new Set(["stream", "core", "platform"]),
  core: new Set(["core", "platform"]),
  reducers: new Set(["core"]),
  platform: new Set(["platform", "security"]),
  security: new Set(["security", "platform"]),
  client: new Set(["client"]),
};

const CLOUDFLARE_LAYERS = new Set(["worker", "db", "stream"]);
const FORBIDDEN_PACKAGES = {
  reducers: /^/,
  core: /^(?:cloudflare:|hono(?:\/|$)|@fedify\/)/,
  db: /^(?:hono(?:\/|$)|@fedify\/)/,
  stream: /^(?:hono(?:\/|$)|@fedify\/)/,
  web: /^(?:cloudflare:|@fedify\/)/,
  platform: /^(?:cloudflare:|hono(?:\/|$)|@fedify\/)/,
  security: /^(?:cloudflare:|hono(?:\/|$)|@fedify\/)/,
  client: /^/,
};

function layerOf(file) {
  if (file.startsWith("src/core/reducers/")) {
    return "reducers";
  }
  const parts = file.replace(/^src\//, "").split("/");
  return parts.length === 1 ? "worker" : parts[0];
}

function baseLayerOf(file) {
  const parts = file.replace(/^src\//, "").split("/");
  return parts.length === 1 ? "worker" : parts[0];
}

function resolve(from, specifier) {
  const parts = from.split("/").slice(0, -1);
  for (const part of specifier.split("/")) {
    if (part === "..") {
      parts.pop();
    } else if (part !== ".") {
      parts.push(part);
    }
  }
  return parts.join("/");
}

function checkSpecifier(file, from, specifier) {
  if (specifier === null) {
    return "computed dynamic import() is forbidden";
  }
  if (specifier.startsWith("cloudflare:") && !CLOUDFLARE_LAYERS.has(from)) {
    return `layer "${from}" must not import ${specifier}`;
  }
  if (!specifier.startsWith(".")) {
    const banned = FORBIDDEN_PACKAGES[from];
    if (banned && banned.test(specifier)) {
      return `layer "${from}" must not import package "${specifier}"`;
    }
    return null;
  }
  const target = resolve(file, specifier);
  if (target.startsWith("migrations/") && target.endsWith(".sql") && from === "db") {
    return null;
  }
  if (target === "package.json" && file === "src/platform/package-version.ts") {
    return null;
  }
  if (!target.startsWith("src/")) {
    return `layer "${from}" must not import outside src/ (${specifier})`;
  }
  const to = baseLayerOf(target);
  if (!ALLOWED_INTERNAL[from]?.has(to)) {
    return `layer "${from}" must not import "${to}" (${specifier})`;
  }
  if (from === "web" && to === "mastodon" && target !== "src/mastodon/types" && target !== "src/mastodon/oembed") {
    return `web may only import types or oembed from mastodon, not ${specifier}`;
  }
  return null;
}

export const layering = {
  create(context) {
    const file = packagePath(context.filename);
    if (file === null || !file.startsWith("src/")) {
      return {};
    }
    const from = layerOf(file);
    if (!(from in ALLOWED_INTERNAL)) {
      return {
        Program: (node) => context.report({ node, message: `src/${from} is not an approved architectural layer` }),
      };
    }
    const verify = (node, specifier) => {
      const error = checkSpecifier(file, from, specifier);
      if (error !== null) {
        context.report({ node, message: error });
      }
    };
    const onDecl = (node) => verify(node, node.source.value);
    return {
      ImportDeclaration: onDecl,
      ExportAllDeclaration: onDecl,
      TSImportType: onDecl,
      ExportNamedDeclaration: (node) => node.source !== null && onDecl(node),
      ImportExpression: (node) =>
        verify(
          node,
          node.source.type === "Literal" && typeof node.source.value === "string" ? node.source.value : null,
        ),
    };
  },
};

import { packagePath } from "./paths.js";

// Architectural dependency rules for Kopje v0.11.0 with self-correcting "desirable-state" diagnostics:
//   - `worker` (`worker.ts`, `version.ts`): top-level entry wiring all layers.
//   - `app`: Worker HTTP controllers for Web SSR pages, `/setup`, `/login`, `/settings`, `/oauth/authorize`, `/admin/*`.
//   - `federation`, `mastodon`: ActivityPub & Mastodon REST protocol handlers and presenters.
//   - `web`: pure stateless Hono JSX SSR view components & view-model helpers (zero DO calls, zero Hono routes).
//   - `db`: CoreStore SQLite DO (synchronous persistence & `transactionSync` only).
//   - `stream`: UserStream WebSocket Hibernation DO (stateless RAM WebSocket broadcast only).
//   - `core`: domain types & rules; `core/reducers/*`: 100% pure state reducers `(state, event) => TransitionResult`.
//   - `platform`, `security`: shared primitives & single security choke-points (never DO wrappers).
//   - `client`: standalone progressive-enhancement browser script (`public/assets/`).

const ALLOWED_INTERNAL = {
  worker: new Set(["worker", "app", "federation", "mastodon", "web", "db", "stream", "core", "platform", "security"]),
  app: new Set(["app", "federation", "mastodon", "web", "db", "stream", "core", "platform", "security"]),
  federation: new Set(["federation", "db", "stream", "core", "platform", "security"]),
  mastodon: new Set(["mastodon", "federation", "db", "stream", "core", "platform", "security"]),
  web: new Set(["web", "mastodon", "core", "platform", "security"]),
  db: new Set(["db", "core", "platform", "security"]),
  stream: new Set(["stream", "core", "platform"]),
  core: new Set(["core", "platform"]),
  reducers: new Set(["core"]),
  platform: new Set(["platform", "security"]),
  security: new Set(["security", "platform"]),
  client: new Set(["client"]),
};

const LAYER_GUIDANCE = {
  reducers:
    "Desirable state: keep `src/core/reducers/*` 100% pure `(currentState, event) => TransitionResult<State, SideEffect>` with zero I/O; pass pre-fetched facts in as plain arguments and execute returned side effects (`CoreStore`, `env.QUEUE`, `UserStream`) in the caller.",
  core: "Desirable state: keep `src/core/` free of HTTP, Durable Object, and framework dependencies so domain rules remain pure and testable anywhere.",
  db: "Desirable state: `CoreStore` (`src/db/`) owns normalized SQLite persistence and `transactionSync` only; return plain row types (`src/core/`) and perform HTTP routing, Fedify protocol work, and Mastodon JSON/HTML presentation in the stateless Worker (`src/mastodon/`, `src/app/`, `src/federation/`).",
  stream:
    "Desirable state: `UserStream` (`src/stream/`) is a stateless WebSocket Hibernation DO; authenticate requests and query SQLite state in the Worker before upgrading or calling `UserStream.broadcast(...)`.",
  web: "Desirable state: keep `src/web/` as a pure stateless JSX view layer consuming typed props (`src/web/types.ts`, `src/mastodon/types.ts`); place Hono route handlers, `CoreStore` RPC calls, and outbound API requests in `src/app/` or `src/mastodon/`.",
  platform:
    "Desirable state: `src/platform/` holds runtime-agnostic primitives (`safeFetch`, `log`, URL/media helpers) and must never wrap Durable Objects or higher-level domain layers (`coreStore(env)` belongs in `src/db/`).",
  security:
    "Desirable state: `src/security/` holds self-contained cryptographic, HTML-sanitization, OAuth-scope, and JWT primitives with no dependency on storage or HTTP routers.",
  client:
    "Desirable state: `src/client/` is bundled standalone for browsers and must not import server/Worker modules.",
  mastodon:
    "Desirable state: `src/mastodon/` serves the JSON REST API and presenters; HTML SSR controllers belong in `src/app/` and JSX views in `src/web/`.",
  federation:
    "Desirable state: `src/federation/` handles ActivityPub protocol verification, inbox/outbox dispatch, and Queue delivery without coupling to Mastodon REST or Web SSR views.",
  app: "Desirable state: `src/app/` wires HTTP routes to `CoreStore`, `src/mastodon/` presenters, and `src/web/` JSX pages.",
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
  const guidance = LAYER_GUIDANCE[from] ?? "";
  if (specifier === null) {
    return "computed dynamic import() is forbidden in Worker bundles. Desirable state: use static ES module imports so Wrangler bundles deterministically.";
  }
  if (specifier.startsWith("cloudflare:") && !CLOUDFLARE_LAYERS.has(from)) {
    return `layer "${from}" must not import "${specifier}". ${guidance}`;
  }
  if (!specifier.startsWith(".")) {
    const banned = FORBIDDEN_PACKAGES[from];
    if (banned && banned.test(specifier)) {
      return `layer "${from}" must not import package "${specifier}". ${guidance}`;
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
    return `layer "${from}" must not import outside src/ (${specifier}). Desirable state: keep runtime code inside approved src/ layers (only src/db/ imports migrations/*.sql and src/platform/package-version.ts reads package.json).`;
  }
  const to = baseLayerOf(target);
  if (!ALLOWED_INTERNAL[from]?.has(to)) {
    return `layer "${from}" must not import "${to}" (${specifier}). ${guidance}`;
  }
  if (from === "web" && to === "mastodon" && target !== "src/mastodon/types" && target !== "src/mastodon/oembed") {
    return `src/web/ may only import types or oembed from src/mastodon/, not "${specifier}". Desirable state: run presenters and validation in src/app/ HTTP handlers and pass already-presented data into src/web/ JSX components (without DI wrappers).`;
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
        Program: (node) =>
          context.report({
            node,
            message: `src/${from} is not an approved architectural layer. Desirable state: place code inside one of the established layers (src/app, src/mastodon, src/federation, src/web, src/db, src/stream, src/core, src/platform, src/security, src/client).`,
          }),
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

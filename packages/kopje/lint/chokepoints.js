import { packagePath } from "./paths.js";

// Mechanical single-choke-point, Cloudflare Workers best-practice, and Durable Object isolation rules
// with self-correcting "desirable-state" diagnostics.

const SAFE_FETCH_FILE = "src/platform/safe-fetch.ts";
const LOG_FILE = "src/platform/log.ts";
const HTML_DOCTYPE_FILE = "src/web/components/html.tsx";
const HTML_RICH_FILE = "src/web/components/basics.tsx";

const DB_BANNED_PROPS = new Set(["acceptWebSocket", "getWebSockets", "setWebSocketAutoResponse"]);
const STREAM_BANNED_PROPS = new Set(["sql", "transactionSync", "transaction"]);
const DO_NAMESPACE_PROPS = new Set(["STORE", "USER_STREAM"]);
const DO_FORBIDDEN_PREFIXES = ["src/web/", "src/core/", "src/platform/", "src/security/", "src/stream/"];

const GUARDED_RULES =
  /\b(?:max-lines|max-lines-per-function|max-dependencies|complexity|max-depth|kopje\/layering|kopje\/chokepoints)\b/;
const DISABLE_DIRECTIVE = /\b(?:oxlint|eslint)-disable(?:-next-line|-line)?\b/;

function propName(node) {
  if (!node.computed && node.property.type === "Identifier") {
    return node.property.name;
  }
  if (node.property.type === "Literal" && typeof node.property.value === "string") {
    return node.property.value;
  }
  return null;
}

export const chokepoints = {
  create(context) {
    const file = packagePath(context.filename);
    if (file === null || !file.startsWith("src/")) {
      return {};
    }
    const inDb = file.startsWith("src/db/");
    const inStream = file.startsWith("src/stream/");
    const inClient = file.startsWith("src/client/");
    const forbidDoBindings = DO_FORBIDDEN_PREFIXES.some((prefix) => file.startsWith(prefix));

    return {
      Program(node) {
        const text = context.sourceCode?.text ?? "";
        for (const line of text.split("\n")) {
          if (DISABLE_DIRECTIVE.test(line) && GUARDED_RULES.test(line)) {
            context.report({
              node,
              message:
                "inline suppression of size, complexity, or architecture guardrails is forbidden. Desirable state: decompose the module or function along a real domain responsibility boundary (e.g. input parsing vs. pure decision vs. storage/presentation) — do NOT code-golf or compress readable code to fit a limit.",
            });
            break;
          }
        }
      },
      CallExpression(node) {
        if (inClient) {
          return;
        }
        if (
          file !== SAFE_FETCH_FILE &&
          ((node.callee.type === "Identifier" && node.callee.name === "fetch") ||
            (node.callee.type === "MemberExpression" &&
              node.callee.object.type === "Identifier" &&
              node.callee.object.name === "globalThis" &&
              propName(node.callee) === "fetch"))
        ) {
          context.report({
            node,
            message:
              "direct global fetch() is forbidden. Desirable state: route all outbound HTTP calls through safeFetch / readBoundedBytes in src/platform/safe-fetch.ts so HTTPS, SSRF checks, redirect validation, timeouts, and stream byte caps are enforced consistently.",
          });
        }
        if (
          file !== LOG_FILE &&
          node.callee.type === "MemberExpression" &&
          node.callee.object.type === "Identifier" &&
          node.callee.object.name === "console"
        ) {
          context.report({
            node,
            message:
              "direct console.* is forbidden in server code. Desirable state: emit structured searchable JSON log events via logInfo / logWarn / logError from src/platform/log.ts (and never log tokens, cookies, or secrets).",
          });
        }
        if (node.callee.type === "MemberExpression" && propName(node.callee) === "passThroughOnException") {
          context.report({
            node,
            message:
              "passThroughOnException() is forbidden in Cloudflare Workers. Desirable state: catch failures explicitly, log structured context via logError, and return an explicit JSON or SSR error response.",
          });
        }
      },
      ObjectPattern(node) {
        for (const prop of node.properties) {
          if (
            prop.type === "Property" &&
            !prop.computed &&
            prop.key.type === "Identifier" &&
            prop.key.name === "waitUntil"
          ) {
            context.report({
              node: prop,
              message:
                "destructuring waitUntil from ExecutionContext loses its receiver (`Illegal invocation` in workerd). Desirable state: keep `ctx` intact and call `ctx.waitUntil(promise)` directly.",
            });
          }
        }
      },
      NewExpression(node) {
        if (inDb && node.callee.type === "Identifier" && node.callee.name === "WebSocketPair") {
          context.report({
            node,
            message:
              "WebSocketPair is forbidden in CoreStore (src/db/). Desirable state: keep CoreStore dedicated to synchronous SQLite persistence, and handle all WebSocket upgrades/broadcasts in UserStream (src/stream/).",
          });
        }
      },
      MemberExpression(node) {
        const name = propName(node);
        if (name === null) {
          return;
        }
        if (inDb && DB_BANNED_PROPS.has(name)) {
          context.report({
            node,
            message: `CoreStore (src/db/) must not use WebSocket API .${name}. Desirable state: isolate all WebSocket Hibernation connections inside UserStream (src/stream/).`,
          });
        }
        if (inStream && STREAM_BANNED_PROPS.has(name)) {
          context.report({
            node,
            message: `UserStream (src/stream/) must not access SQLite storage .${name}. Desirable state: keep UserStream 100% stateless in RAM and perform authentication/SQLite reads in the Worker before upgrading or broadcasting.`,
          });
        }
        if (forbidDoBindings && DO_NAMESPACE_PROPS.has(name)) {
          context.report({
            node,
            message: `accessing Durable Object binding .${name} is forbidden in ${file}. Desirable state: obtain CoreStore/UserStream stubs only in src/db/ or Worker controllers (src/worker.ts, src/app/, src/mastodon/, src/federation/), never via wrappers in platform/web/core.`,
          });
        }
      },
      ImportDeclaration(node) {
        if (node.source.value === "hono/html" && file !== HTML_DOCTYPE_FILE) {
          context.report({
            node,
            message: `hono/html raw() is confined to ${HTML_DOCTYPE_FILE}. Desirable state: render sanitized rich HTML exclusively through the <Rich> component in ${HTML_RICH_FILE} backed by branded SafeHtml (src/web/safe-html.ts).`,
          });
        }
      },
      JSXAttribute(node) {
        if (
          node.name.type === "JSXIdentifier" &&
          node.name.name === "dangerouslySetInnerHTML" &&
          file !== HTML_RICH_FILE
        ) {
          context.report({
            node,
            message: `dangerouslySetInnerHTML is confined to <Rich> in ${HTML_RICH_FILE}. Desirable state: pass sanitized content through SafeHtml helpers (src/web/safe-html.ts) and render with <Rich>.`,
          });
        }
      },
      Property(node) {
        const key =
          !node.computed && node.key.type === "Identifier"
            ? node.key.name
            : node.key.type === "Literal"
              ? node.key.value
              : null;
        if (key === "dangerouslySetInnerHTML" && file !== HTML_RICH_FILE) {
          context.report({
            node,
            message: `dangerouslySetInnerHTML is confined to <Rich> in ${HTML_RICH_FILE}. Desirable state: pass sanitized content through SafeHtml helpers (src/web/safe-html.ts) and render with <Rich>.`,
          });
        }
      },
    };
  },
};

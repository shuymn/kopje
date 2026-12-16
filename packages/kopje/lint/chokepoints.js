import { packagePath } from "./paths.js";

// Mechanical single-choke-point, Cloudflare Workers best-practice, and Durable Object isolation rules:
// 1. Outbound `fetch(...)` is allowed ONLY in `src/platform/safe-fetch.ts`.
// 2. Server-side `console.*` is allowed ONLY in `src/platform/log.ts` (structured JSON logging).
// 3. `passThroughOnException()` and destructuring `waitUntil` are forbidden.
// 4. `src/db/**` (CoreStore DO) must NEVER use WebSocket APIs (`acceptWebSocket`, `getWebSockets`, `WebSocketPair`).
// 5. `src/stream/**` (UserStream DO) must NEVER touch SQLite (`.sql`, `.transactionSync`).
// 6. Raw HTML injection is confined to `src/web/components/html.tsx` (`hono/html`) and
//    `src/web/components/basics.tsx` (`dangerouslySetInnerHTML` over branded `SafeHtml`).
// 7. Inline disable comments may NOT suppress size, complexity, or architectural guardrail rules.

const SAFE_FETCH_FILE = "src/platform/safe-fetch.ts";
const LOG_FILE = "src/platform/log.ts";
const HTML_DOCTYPE_FILE = "src/web/components/html.tsx";
const HTML_RICH_FILE = "src/web/components/basics.tsx";

const DB_BANNED_PROPS = new Set(["acceptWebSocket", "getWebSockets", "setWebSocketAutoResponse"]);
const STREAM_BANNED_PROPS = new Set(["sql", "transactionSync", "transaction"]);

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

    return {
      Program(node) {
        const text = context.sourceCode?.text ?? "";
        for (const line of text.split("\n")) {
          if (DISABLE_DIRECTIVE.test(line) && GUARDED_RULES.test(line)) {
            context.report({
              node,
              message: "inline suppression of size, complexity, or architecture guardrails is forbidden",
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
            message: "direct global fetch() is forbidden; use safeFetch from src/platform/safe-fetch.ts",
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
            message: "direct console.* is forbidden; use structured JSON helpers from src/platform/log.ts",
          });
        }
        if (node.callee.type === "MemberExpression" && propName(node.callee) === "passThroughOnException") {
          context.report({
            node,
            message: "passThroughOnException() is forbidden; use explicit error handling",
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
              message: "do not destructure waitUntil from ExecutionContext; call ctx.waitUntil(...) directly",
            });
          }
        }
      },
      NewExpression(node) {
        if (inDb && node.callee.type === "Identifier" && node.callee.name === "WebSocketPair") {
          context.report({
            node,
            message: "WebSockets belong to UserStream DO (src/stream/), never CoreStore (src/db/)",
          });
        }
      },
      MemberExpression(node) {
        const name = propName(node);
        if (name === null) {
          return;
        }
        if (inDb && DB_BANNED_PROPS.has(name)) {
          context.report({ node, message: `CoreStore (src/db/) must not use WebSocket API .${name}` });
        }
        if (inStream && STREAM_BANNED_PROPS.has(name)) {
          context.report({ node, message: `UserStream (src/stream/) must stay stateless and never access .${name}` });
        }
      },
      ImportDeclaration(node) {
        if (node.source.value === "hono/html" && file !== HTML_DOCTYPE_FILE) {
          context.report({ node, message: `hono/html raw() is confined to ${HTML_DOCTYPE_FILE}` });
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
            message: `dangerouslySetInnerHTML is confined to Rich in ${HTML_RICH_FILE} using SafeHtml`,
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
            message: `dangerouslySetInnerHTML is confined to Rich in ${HTML_RICH_FILE} using SafeHtml`,
          });
        }
      },
    };
  },
};

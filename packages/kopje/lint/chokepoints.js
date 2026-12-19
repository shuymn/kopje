import { packagePath } from "./paths.js";

// Mechanical single-choke-point, Cloudflare Workers best-practice, and Durable Object isolation rules
// with self-correcting "desirable-state" diagnostics.

const SAFE_FETCH_FILE = "src/platform/safe-fetch.ts";
const LOG_FILE = "src/platform/log.ts";
const CORE_STORE_FILE = "src/db/core-store.ts";
const BACKUP_FILE = "src/db/backup.ts";
const STREAMING_FILE = "src/mastodon/streaming.ts";
const HTML_DOCTYPE_FILE = "src/web/components/html.tsx";
const HTML_RICH_FILE = "src/web/components/basics.tsx";

const DB_BANNED_PROPS = new Set(["acceptWebSocket", "getWebSockets", "setWebSocketAutoResponse"]);
const STREAM_BANNED_PROPS = new Set(["storage", "sql", "transactionSync", "transaction"]);
const DO_ALARM_PROPS = new Set(["setAlarm", "getAlarm", "deleteAlarm"]);
const DO_KV_PROPS = new Set(["get", "put", "delete", "list", "deleteAll", "sync"]);

const DB_SYNC_MESSAGE =
  "async/await is forbidden in CoreStore (src/db/). Desirable state: keep all CoreStore SQLite reads and transactionSync mutations 100% synchronous so Durable Object execution never yields or interleaves across await; perform async I/O, hashing, and stream work in the Worker before calling CoreStore.";
const DO_ALARM_MESSAGE =
  "Durable Object Alarms are forbidden. Desirable state: keep CoreStore and UserStream passive and offload all asynchronous retries to Cloudflare Queues (env.QUEUE) and periodic maintenance to the Worker scheduled() Cron handler.";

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

function keyName(node) {
  if (!node.computed && node.key.type === "Identifier") {
    return node.key.name;
  }
  if (node.key.type === "Literal" && typeof node.key.value === "string") {
    return node.key.value;
  }
  return null;
}

function isStorageObject(node) {
  return (
    (node?.type === "Identifier" && node.name === "storage") ||
    (node?.type === "MemberExpression" && propName(node) === "storage")
  );
}

// importBackup drains its RPC ReadableStream before entering transactionSync; every other src/db/ function stays sync.
function isAllowedDbAsync(file, node) {
  if (file === BACKUP_FILE && node.type === "FunctionDeclaration" && node.id?.name === "readDump") {
    return true;
  }
  return (
    file === CORE_STORE_FILE &&
    node.type === "FunctionExpression" &&
    node.parent?.type === "MethodDefinition" &&
    keyName(node.parent) === "importBackup"
  );
}

function enclosingFunction(node) {
  let cur = node.parent;
  while (cur) {
    if (
      cur.type === "FunctionDeclaration" ||
      cur.type === "FunctionExpression" ||
      cur.type === "ArrowFunctionExpression"
    ) {
      return cur;
    }
    cur = cur.parent;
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
    const checkDbFn = (node) => {
      if (inDb && node.async && !isAllowedDbAsync(file, node)) {
        context.report({ node, message: DB_SYNC_MESSAGE });
      }
    };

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
      FunctionDeclaration: checkDbFn,
      FunctionExpression: checkDbFn,
      ArrowFunctionExpression: checkDbFn,
      AwaitExpression(node) {
        if (inDb && enclosingFunction(node) === null) {
          context.report({ node, message: DB_SYNC_MESSAGE });
        }
      },
      ForOfStatement(node) {
        if (inDb && node.await) {
          context.report({ node, message: DB_SYNC_MESSAGE });
        }
      },
      MethodDefinition(node) {
        if ((inDb || inStream) && keyName(node) === "alarm") {
          context.report({ node, message: DO_ALARM_MESSAGE });
        }
      },
      ObjectPattern(node) {
        const fromStorage = inDb && node.parent?.type === "VariableDeclarator" && isStorageObject(node.parent.init);
        for (const prop of node.properties) {
          if (prop.type !== "Property") {
            continue;
          }
          const name = keyName(prop);
          if (name === "waitUntil") {
            context.report({
              node: prop,
              message:
                "destructuring waitUntil from ExecutionContext loses its receiver (`Illegal invocation` in workerd). Desirable state: keep `ctx` intact and call `ctx.waitUntil(promise)` directly.",
            });
          } else if (name === "STORE" && file !== CORE_STORE_FILE) {
            context.report({
              node: prop,
              message: `accessing Durable Object binding STORE is confined to ${CORE_STORE_FILE}. Desirable state: obtain the single CoreStore instance exclusively through coreStore(env) so every request shares the fixed "store" instance without split-brain.`,
            });
          } else if (name === "USER_STREAM" && file !== STREAMING_FILE) {
            context.report({
              node: prop,
              message: `accessing Durable Object binding USER_STREAM is confined to ${STREAMING_FILE}. Desirable state: route all per-account WebSocket upgrades and live broadcasts through ${STREAMING_FILE}.`,
            });
          } else if (fromStorage && (DO_KV_PROPS.has(name) || name === "transaction" || DO_ALARM_PROPS.has(name))) {
            context.report({
              node: prop,
              message: DO_ALARM_PROPS.has(name)
                ? DO_ALARM_MESSAGE
                : `Durable Object storage.${name} is forbidden in CoreStore (src/db/). Desirable state: persist all state in STRICT SQLite tables (migrations/*.sql) via storage.sql and storage.transactionSync so schema constraints and logical backups stay complete.`,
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
            message: `UserStream (src/stream/) must not access Durable Object storage .${name}. Desirable state: keep UserStream 100% stateless in RAM and perform authentication/SQLite reads in the Worker before upgrading or broadcasting.`,
          });
        }
        if (!inClient && DO_ALARM_PROPS.has(name)) {
          context.report({ node, message: DO_ALARM_MESSAGE });
        }
        if (inDb && isStorageObject(node.object) && (DO_KV_PROPS.has(name) || name === "transaction")) {
          context.report({
            node,
            message:
              name === "transaction"
                ? "async storage.transaction() is forbidden in CoreStore (src/db/). Desirable state: use storage.transactionSync(...) so SQLite mutations commit atomically without async interleaving."
                : `schemaless Durable Object KV storage.${name}() is forbidden in CoreStore (src/db/). Desirable state: persist all state in STRICT SQLite tables (migrations/*.sql) via storage.sql so schema types, foreign keys, GC, and logical backups apply uniformly.`,
          });
        }
        if (name === "STORE" && file !== CORE_STORE_FILE) {
          context.report({
            node,
            message: `accessing Durable Object binding .STORE is confined to ${CORE_STORE_FILE}. Desirable state: obtain the single CoreStore instance exclusively through coreStore(env) so every request shares the fixed "store" instance without split-brain.`,
          });
        }
        if (name === "USER_STREAM" && file !== STREAMING_FILE) {
          context.report({
            node,
            message: `accessing Durable Object binding .USER_STREAM is confined to ${STREAMING_FILE}. Desirable state: route all per-account WebSocket upgrades and live broadcasts through ${STREAMING_FILE}.`,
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
        if (keyName(node) === "dangerouslySetInnerHTML" && file !== HTML_RICH_FILE) {
          context.report({
            node,
            message: `dangerouslySetInnerHTML is confined to <Rich> in ${HTML_RICH_FILE}. Desirable state: pass sanitized content through SafeHtml helpers (src/web/safe-html.ts) and render with <Rich>.`,
          });
        }
      },
    };
  },
};

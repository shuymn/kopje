import { packagePath } from "./paths.js";

// Only the Store's own SQLite decides the instance's domain (src/db/sql.ts storeFirst; #1815, VIS-33): the handle the
// Store's constructor registers, and views a test derives from it. So only src/store.ts imports registerStoreSql, and
// no module under src/ imports storeSqlView. A binding counts by the name it imports, whatever its local name; a
// namespace import, a literal import() and a re-export (`export *`, or one naming either) of src/db/sql are refused
// too, as each hands the module's every export on, and so is an export of the registrar src/store.ts imported. A
// computed import() is kopje/layering's refusal. The root .oxlintrc.json turns this rule on for every source module
// under packages/kopje/src, and test-node/store-sql-registration.test.ts pins it and that wiring.
const SQL_MODULE = "src/db/sql";
const STORE = "src/store.ts";
const REGISTRAR = "registerStoreSql";
const VIEW = "storeSqlView";

// The package-relative module a relative specifier of `from` names, without its extension.
function resolve(from, specifier) {
  const parts = from.split("/").slice(0, -1);
  for (const part of specifier.split("/")) {
    if (part === "..") {
      parts.pop();
    } else if (part !== ".") {
      parts.push(part);
    }
  }
  return parts.join("/").replace(/\.[cm]?[jt]sx?$/, "");
}

const nameOf = (node) => (node.type === "Identifier" ? node.name : node.value);

export const storeSqlRegistration = {
  create(context) {
    const file = packagePath(context.filename);
    if (file === null || !file.startsWith("src/")) {
      return {};
    }
    const isSql = (source) =>
      source?.type === "Literal" &&
      typeof source.value === "string" &&
      source.value.startsWith(".") &&
      resolve(file, source.value) === SQL_MODULE;
    const refused = (name) => name === VIEW || (name === REGISTRAR && file !== STORE);
    const report = (node, message) => context.report({ node, message });
    // The local names this module gave registerStoreSql, which it may not export on.
    const registrars = new Set();
    return {
      ImportDeclaration(node) {
        if (!isSql(node.source)) {
          return;
        }
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportNamespaceSpecifier") {
            report(specifier, `a namespace import of ${SQL_MODULE} hands on ${REGISTRAR} and ${VIEW}`);
          } else if (specifier.type === "ImportSpecifier" && refused(nameOf(specifier.imported))) {
            report(specifier, `${nameOf(specifier.imported)}: only ${STORE} registers the Store's SQLite`);
          } else if (specifier.type === "ImportSpecifier" && nameOf(specifier.imported) === REGISTRAR) {
            registrars.add(specifier.local.name);
          }
        }
      },
      ImportExpression(node) {
        if (isSql(node.source)) {
          report(node, `an import() of ${SQL_MODULE} hands on ${REGISTRAR} and ${VIEW}`);
        }
      },
      ExportAllDeclaration(node) {
        if (isSql(node.source)) {
          report(node, `a re-export of ${SQL_MODULE} hands on ${REGISTRAR} and ${VIEW}`);
        }
      },
      ExportNamedDeclaration(node) {
        const sql = isSql(node.source);
        if (!sql && node.source !== null && node.source !== undefined) {
          return;
        }
        for (const specifier of node.specifiers) {
          const name = nameOf(specifier.local);
          if (sql ? name === REGISTRAR || name === VIEW : registrars.has(name)) {
            report(specifier, `an export of ${sql ? name : REGISTRAR} hands it on`);
          }
        }
      },
      ExportDefaultDeclaration(node) {
        if (node.declaration.type === "Identifier" && registrars.has(node.declaration.name)) {
          report(node, `an export of ${REGISTRAR} hands it on`);
        }
      },
    };
  },
};

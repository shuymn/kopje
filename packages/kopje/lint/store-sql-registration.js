import { packagePath } from "./paths.js";

// Only the Store's own SQLite decides the instance's domain (src/db/sql.ts storeDomainRow, VIS-33): only src/store.ts
// imports registerStoreSql, and no module under src/ imports storeSqlView. A binding counts by the name it imports. A
// namespace import, a literal import() or require(), `export *` of src/db/sql and a named re-export of either binding
// are refused too, as each hands the binding on; a computed import() is kopje/layering's refusal.
const SQL_MODULE = "src/db/sql";
const STORE = "src/store.ts";
const REGISTRAR = "registerStoreSql";
const VIEW = "storeSqlView";

// The package-relative module a relative specifier of `from` names, without its extension: empty segments are skipped,
// as the bundler resolves `../db//sql`.
function resolve(from, specifier) {
  const parts = from.split("/").slice(0, -1);
  for (const part of specifier.split("/")) {
    if (part === "..") {
      parts.pop();
    } else if (part !== "." && part !== "") {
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
          }
        }
      },
      ImportExpression(node) {
        if (isSql(node.source)) {
          report(node, `an import() of ${SQL_MODULE} hands on ${REGISTRAR} and ${VIEW}`);
        }
      },
      CallExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "require" && isSql(node.arguments[0])) {
          report(node, `a require() of ${SQL_MODULE} hands on ${REGISTRAR} and ${VIEW}`);
        }
      },
      ExportAllDeclaration(node) {
        if (isSql(node.source)) {
          report(node, `a re-export of ${SQL_MODULE} hands on ${REGISTRAR} and ${VIEW}`);
        }
      },
      ExportNamedDeclaration(node) {
        if (!isSql(node.source)) {
          return;
        }
        for (const specifier of node.specifiers) {
          const name = nameOf(specifier.local);
          if (name === REGISTRAR || name === VIEW) {
            report(specifier, `a re-export of ${name} hands it on`);
          }
        }
      },
    };
  },
};

import { packagePath } from "./paths.js";

// media_attachments.gc_at is written only through src/domain/media-gc.ts (MEDIA-2), whose helpers keep the sweep's
// claim and a doom once written. This reports a string or template literal elsewhere under src/ that writes the
// column: `gc_at =` (not `==`), a tuple assignment, an UPSERT setting it, a REPLACE of a media row or an INSERT of one
// without a column list. A read written `gc_at = ?` is reported too; compare with IS or an inequality. Each template
// expression reads as one placeholder. An author-slip check, not a proof: the statement audit (test/gc-at-audit.ts)
// checks the SQL production builds. The one exception is the trigger media_attachments_thumbnail_delete
// (src/domain/media-thumbnails.ts).
const HELPERS = "src/domain/media-gc.ts";
const MESSAGE =
  "Write gc_at through src/domain/media-gc.ts (gcAtSet, claimSql, BACKUP_HOLD_SQL), which keeps its sentinels.";

const COLUMN = String.raw`(?:gc_at|"gc_at"|\`gc_at\`|\[gc_at\])`;
// The media table, bare, quoted or schema-qualified.
const TABLE = String.raw`(?:\w+\.)?["\`[]?media_attachments\b["\`\]]?`;
const WRITES = [
  new RegExp(String.raw`${COLUMN}\s*=(?!=)`, "i"),
  new RegExp(String.raw`\bSET\s*\([^)]*${COLUMN}[^)]*\)\s*=`, "i"),
  new RegExp(String.raw`\bON\s+CONFLICT\b[\s\S]*\bDO\s+UPDATE\s+SET\b[\s\S]*${COLUMN}`, "i"),
  new RegExp(String.raw`\bREPLACE\s+INTO\s+${TABLE}`, "i"),
  new RegExp(String.raw`\bINTO\s+${TABLE}\s*(?:VALUES|SELECT|DEFAULT)\b`, "i"),
];

const PLACEHOLDER = "${}";
const normalized = (text) => text.replace(/\s+/g, " ").trim();

// The trigger's text as a template literal reads, its DOOMED expression a placeholder.
const THUMBNAIL_DELETE_TRIGGER =
  normalized(`CREATE TRIGGER media_attachments_thumbnail_delete AFTER DELETE ON media_attachments
BEGIN
  UPDATE media_attachments SET gc_at = ${PLACEHOLDER}, url = '' WHERE thumbnail_of = OLD.id AND gc_at IS NULL;
END;`);
const THUMBNAILS = "src/domain/media-thumbnails.ts";

export function writesGcAt(text) {
  return WRITES.some((pattern) => pattern.test(text));
}

export const gcAtWrites = {
  create(context) {
    const file = packagePath(context.filename);
    if (file === null || !file.startsWith("src/") || file === HELPERS) {
      return {};
    }
    const check = (node, text) => {
      if (file === THUMBNAILS && normalized(text) === THUMBNAIL_DELETE_TRIGGER) {
        return;
      }
      if (writesGcAt(text)) {
        context.report({ node, message: MESSAGE });
      }
    };
    return {
      Literal(node) {
        if (typeof node.value === "string") {
          check(node, node.value);
        }
      },
      TemplateLiteral(node) {
        check(node, node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join(PLACEHOLDER));
      },
    };
  },
};

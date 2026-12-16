// docs/web-pages.md, "English UI, ready for translation": the web UI's text comes from the catalogue
// (src/web/strings.ts) through useUi(). No letters in JSX text, in a string a JSX child renders, or in a literal
// aria-label, title, alt, placeholder or label.
const NAMED_ATTRIBUTES = new Set(["aria-label", "title", "alt", "placeholder", "label"]);
const LETTER = /\p{L}/u;

function words(node) {
  switch (node?.type) {
    case "Literal":
      return typeof node.value === "string" && LETTER.test(node.value) ? [node.value] : [];
    case "TemplateLiteral":
      return node.quasis.map((q) => q.value.cooked ?? "").filter((text) => LETTER.test(text));
    case "ConditionalExpression":
      return [...words(node.consequent), ...words(node.alternate)];
    case "LogicalExpression":
      return words(node.right);
    default:
      return [];
  }
}

export const webStrings = {
  create(context) {
    const report = (node, what, text) =>
      context.report({
        node,
        message: `hardcoded UI string ${JSON.stringify(text)} in JSX (${what}). Desirable state: add UI copy to the string catalogue (src/web/messages.ts + src/web/strings.ts) and read it via \`const { m } = useUi()\` so all rendered Web UI text stays centralized and localizable.`,
      });
    return {
      JSXText(node) {
        if (LETTER.test(node.value)) {
          report(node, "text", node.value.trim());
        }
      },
      JSXAttribute(node) {
        if (node.name.type !== "JSXIdentifier" || !NAMED_ATTRIBUTES.has(node.name.name)) {
          return;
        }
        const value = node.value?.type === "JSXExpressionContainer" ? node.value.expression : node.value;
        for (const text of words(value)) {
          report(node, node.name.name, text);
        }
      },
      JSXExpressionContainer(node) {
        if (node.parent.type === "JSXElement" || node.parent.type === "JSXFragment") {
          for (const text of words(node.expression)) {
            report(node, "child", text);
          }
        }
      },
    };
  },
};

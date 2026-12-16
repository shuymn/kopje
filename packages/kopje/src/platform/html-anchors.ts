import { Parser } from "htmlparser2";

export type Anchor = Readonly<Record<string, string>>;

const classesOf = (attributes: Anchor) => (attributes.class ?? "").split(/\s+/);

export function anchorsOf(html: string, outsideClass?: string): Anchor[] {
  const anchors: Anchor[] = [];
  let skippedDepth = 0;
  const parser = new Parser(
    {
      onopentag: (name, attributes) => {
        if (skippedDepth > 0 || (outsideClass !== undefined && classesOf(attributes).includes(outsideClass))) {
          skippedDepth += 1;
        } else if (name === "a") {
          anchors.push(attributes);
        }
      },
      onclosetag: () => {
        skippedDepth = Math.max(0, skippedDepth - 1);
      },
    },
    { decodeEntities: true },
  );
  parser.write(html);
  parser.end();
  return anchors;
}

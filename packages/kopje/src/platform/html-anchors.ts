import { Parser } from "htmlparser2";

export type Anchor = Readonly<Record<string, string>>;

export function anchorsOf(html: string): Anchor[] {
  const anchors: Anchor[] = [];
  const parser = new Parser(
    {
      onopentag: (name, attributes) => {
        if (name === "a") {
          anchors.push(attributes);
        }
      },
    },
    { decodeEntities: true },
  );
  parser.write(html);
  parser.end();
  return anchors;
}

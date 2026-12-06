// jsonld ships no types: the functions Kopje calls, from the ESM build @fedify/vocab-runtime imports.
declare module "jsonld/dist/jsonld.esm.js" {
  type TermDefinition = { "@id"?: string; "@type"?: string; "@container"?: string[]; "@context"?: unknown };
  type ActiveContext = { "@base"?: unknown; "@vocab"?: unknown; mappings: Map<string, TermDefinition | null> };
  const jsonld: {
    canonize(
      input: unknown,
      options: { algorithm: "RDFC-1.0"; format: "application/n-quads"; documentLoader: unknown },
    ): Promise<string>;
    expand(input: unknown, options: { documentLoader: unknown }): Promise<Record<string, unknown>[]>;
    compact(input: unknown, context: unknown, options: { documentLoader: unknown }): Promise<Record<string, unknown>>;
    processContext(
      active: ActiveContext | object,
      local: unknown,
      options: { documentLoader: (url: string) => Promise<unknown> },
    ): Promise<ActiveContext>;
  };
  export default jsonld;
}

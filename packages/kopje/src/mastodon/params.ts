import { readBoundedBody } from "../platform/body";
import { utf8Length } from "../platform/dump-format";
import { railsBoolean } from "../platform/rails-boolean";
import {
  bytewise,
  type Charge,
  pairs,
  ParamHash,
  RACK,
  RAILS,
  type RailsParam,
  Refused,
  store,
  text as utf8Text,
} from "../platform/rails-params";
import { rubyNumberToI, rubyToI } from "../platform/ruby-to-i";

// Request parameters as Mastodon reads them: the query merged with a JSON, urlencoded or multipart body, each form
// nested as Rack and Rails nest them (platform/rails-params.ts) and read back as form names, so JSON
// `{"source":{"privacy":"public"}}` reads as `source[privacy]`. Every bound is RES-1's, in force before or while
// parsing.

export const API_BODY_LIMIT = 1024 * 1024;
export const FILE_PART_SLACK = 16 * 1024;
// Rack's param_depth_limit (ParamsTooDeepError, answered 400).
export const MAX_PARAM_DEPTH = 32;
export const MAX_PARAM_PATHS = 10_000;
// Rack's multipart_total_part_limit and multipart_file_limit.
export const MULTIPART_PARTS = 4096;
export const MULTIPART_FILES = 128;
export const PARAM_PATH_BUDGET = 2 * API_BODY_LIMIT;

// `outside`: the most bytes of a multipart body besides the declared file it reads, so the room left for a file holds
// nothing else.
export type FileRule = { names: readonly string[]; maxBytes: number; outside?: number };
// bodyOnly: the query is not read, for parameters that carry secrets, since invocation logs record URLs (VIS-26).
export type ReadOptions = { limit?: number; files?: FileRule; bodyOnly?: true };

const OBJECT_FIELD = /^(-?\d+|)\]\[([^\]]+)\]$/;
const OBJECT_INDEX = /^-?\d+\]$/;
// A key Rails' strong parameters read as an index of nested attributes (Parameters.nested_attribute?).
const INDEX = /^-?\d+$/;

export const SENT_FILE = "(file)";

export type ObjectOptions = { files?: readonly string[]; nulls?: "absent" };

export type ParamEntry = readonly [name: string, text: string, json?: number | null];

// A JSON number as the decimal of its Ruby to_i (Float#to_i truncates), so `1e21` reads as 10^21.
function integerText([, text, json]: ParamEntry): string {
  return typeof json === "number" ? String(rubyNumberToI(json)) : text;
}

// Rails' `params[name]`: the last of `name`. Read without the accessors, which the parameter conformance check counts
// as the handler's reads.
function selected(entries: readonly ParamEntry[], name: string): ParamEntry | undefined {
  return entries.findLast(([key]) => key === name);
}

type Leaf = string | File;

export class Params {
  constructor(
    readonly entries: readonly ParamEntry[],
    readonly files: ReadonlyMap<string, File> = new Map(),
    readonly objectPrefixes: ReadonlySet<string> = new Set(),
    readonly emptyLists: ReadonlySet<string> = new Set(),
    readonly trees: ReadonlyMap<string, RailsParam<Leaf>> = new Map(),
    readonly sent: readonly ParamEntry[] = entries,
  ) {}

  // Rails' `request_parameters.merge(query_parameters)`, a shallow Hash#merge, except that a declared name's body value
  // wins (docs/mastodon-deviations.md).
  withQuery(query: Params, declared: readonly string[]): Params {
    const names = new Set(declared);
    const keys = new Set(query.entries.map(([key]) => topKey(key)).filter((key) => !names.has(key)));
    const kept = (name: string) => !keys.has(topKey(name));
    // Read directly: the parameter conformance check counts accessor calls as the handler's reads.
    const inBody = (name: string) => this.files.has(name) || this.entries.some(([key]) => key === name);
    const declaredQuery = [...names].flatMap((name) => {
      const entry = inBody(name) ? undefined : selected(query.entries, name);
      return entry === undefined ? [] : [entry];
    });
    return new Params(
      [
        ...this.entries.filter(([key]) => kept(key)),
        ...query.entries.filter(([key]) => !names.has(key)),
        ...declaredQuery,
      ],
      this.files,
      new Set([...[...this.objectPrefixes].filter(kept), ...query.objectPrefixes]),
      new Set([...[...this.emptyLists].filter(kept), ...query.emptyLists]),
      new Map([
        ...[...this.trees].filter(([key]) => kept(key)),
        ...[...query.trees].filter(([key]) => !names.has(key)),
      ]),
      [...this.sent, ...query.sent],
    );
  }

  get(name: string): string | undefined {
    return selected(this.entries, name)?.[1];
  }

  integer(name: string): string | undefined {
    const entry = selected(this.entries, name);
    return entry === undefined ? undefined : integerText(entry);
  }

  file(name: string): File | undefined {
    return this.files.get(name);
  }

  // Rack reads a name sent without `=` as nil, where a blank string stays a string.
  sentNull(name: string): boolean {
    return selected(this.entries, name)?.[2] === null;
  }

  has(name: string): boolean {
    return this.entries.some(([key]) => key === name || key === `${name}[]`);
  }

  hasObject(name: string): boolean {
    return this.entries.some(([key]) => key.startsWith(`${name}[`) && !key.startsWith(`${name}[]`));
  }

  // Rails reads a JSON object with no scalar inside as a sent, empty hash.
  sentObject(name: string): boolean {
    return this.objectPrefixes.has(name) || this.hasObject(name);
  }

  sentUnder(name: string): boolean {
    const under = (key: string) => topKey(key) === name;
    return this.entries.some(([key]) => under(key)) || [...this.objectPrefixes, ...this.emptyLists].some(under);
  }

  // RFC 6749 §3.1, §3.2: parameters that must be single. Array parameters are never named here.
  repeated(names: readonly string[]): string | undefined {
    return names.find((name) => this.sent.filter(([key]) => key === name).length > 1);
  }

  // Rails' strong parameters `name: [fields]`: the Hash items of an Array, and the Hashes under an index of a Hash.
  objects(name: string, options: ObjectOptions = {}): Record<string, string>[] {
    const tree = this.trees.get(name);
    return tree === undefined ? this.flatObjects(name, options) : treeObjects(tree, options);
  }

  private flatObjects(name: string, { nulls }: ObjectOptions): Record<string, string>[] {
    const prefix = `${name}[`;
    const indexed = new Map<string, Map<string, string>>();
    const sequential: Map<string, string>[] = [];
    for (const object of this.objectPrefixes) {
      if (object.startsWith(prefix) && OBJECT_INDEX.test(object.slice(prefix.length))) {
        indexed.set(object.slice(prefix.length, -1), new Map());
      }
    }
    for (const [key, value, json] of this.entries) {
      const match = key.startsWith(prefix) ? OBJECT_FIELD.exec(key.slice(prefix.length)) : null;
      if (match === null || (nulls === "absent" && json === null)) {
        continue;
      }
      const [, index = "", field = ""] = match;
      const last = sequential.at(-1);
      if (index !== "") {
        indexed.set(index, (indexed.get(index) ?? new Map<string, string>()).set(field, value));
      } else if (last === undefined || last.has(field)) {
        sequential.push(new Map([[field, value]]));
      } else {
        last.set(field, value);
      }
    }
    const ordered = [...indexed].toSorted(([a], [b]) => Number(a) - Number(b)).map(([, fields]) => fields);
    return [...ordered, ...sequential].map((fields) => record(fields));
  }

  // Rails' strong parameters `name: []`, which drop a scalar `name`; a form's `name[]=` is one blank value, as Rack
  // reads it.
  list(name: string): string[] | undefined {
    const values = this.entries.filter(([key]) => key === `${name}[]`).map(([, value]) => value);
    if (this.emptyLists.has(name)) {
      values.splice(values.indexOf(""), 1);
      return values;
    }
    return values.length === 0 ? undefined : values;
  }

  getAll(name: string): string[] {
    return this.entries.filter(([key]) => key === name || key === `${name}[]`).map(([, value]) => value);
  }

  getAllIntegers(name: string): string[] {
    return this.entries.filter(([key]) => key === name || key === `${name}[]`).map(integerText);
  }
}

// Rack's top-level key: what comes before the first `[` after the name's first character.
function topKey(name: string): string {
  const at = name.indexOf("[", 1);
  return at === -1 ? name : name.slice(0, at);
}

// No prototype, so a field may be named `constructor` or `__proto__`.
function record(fields: Iterable<readonly [string, string]>): Record<string, string> {
  const object = Object.create(null) as Record<string, string>;
  for (const [field, value] of fields) {
    object[field] = value;
  }
  return object;
}

function treeObjects(tree: RailsParam<Leaf>, { files, nulls }: ObjectOptions): Record<string, string>[] {
  const items = Array.isArray(tree)
    ? tree
    : tree instanceof ParamHash
      ? [...tree].filter(([key]) => INDEX.test(key)).map(([, item]) => item)
      : [];
  return items.flatMap((item) => {
    if (!(item instanceof ParamHash)) {
      return [];
    }
    const fields: [string, string][] = [];
    for (const [field, value] of item) {
      if (typeof value === "string") {
        fields.push([field, value]);
      } else if (value === null) {
        if (nulls !== "absent") {
          fields.push([field, ""]);
        }
      } else if (value instanceof File && files?.includes(field) === true) {
        fields.push([field, SENT_FILE]);
      }
    }
    return [record(fields)];
  });
}

export type ParamsResult = { ok: true; params: Params } | { ok: false; status: 400 | 413 };

class ParamsRefused extends Error {
  constructor(readonly status: 400 | 413) {
    super(status === 413 ? "parameters past their bound" : "parameters refused");
  }
}

export function refusedStatus(error: unknown): 400 | 413 | undefined {
  return error instanceof ParamsRefused ? error.status : undefined;
}

// RES-1: refuses (413) before the key that would pass either bound is built.
function budget(): Charge {
  let paths = 0;
  let units = 0;
  return (prefix, key, path) => {
    paths += path ? 1 : 0;
    units += prefix + key.length + 2;
    if (paths > MAX_PARAM_PATHS || units > PARAM_PATH_BUDGET) {
      throw new ParamsRefused(413);
    }
  };
}

type FormPair = { rackKey: string; name: string | undefined; value: Leaf | null | undefined };

function refusing<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw error instanceof Refused ? new ParamsRefused(400) : error;
  }
}

function textPairs(input: string | Uint8Array): { pairs: FormPair[]; text: number } {
  let text = 0;
  const decoded = refusing(() => pairs(input)).map(({ key, value }): FormPair => {
    text += key.length + (value?.length ?? 0);
    return { rackKey: bytewise(key), name: utf8Text(key), value: value === null ? null : utf8Text(value) };
  });
  return { pairs: decoded, text };
}

type Source = { params: Params; formText: number };

// Refused (400) where Rack or Rails refuses (Rails: a key, or a top-level key's value, that is not UTF-8).
function formSource(input: { pairs: FormPair[]; text: number }, declared: ReadonlySet<string>): Source {
  return refusing(() => {
    const rack = new ParamHash();
    const rackCharge = budget();
    for (const { rackKey, value } of input.pairs) {
      store(RACK, rack, rackKey, value === null ? null : "", 0, rackCharge);
    }
    const rails = new ParamHash<Leaf>();
    const railsCharge = budget();
    const sent: ParamEntry[] = [];
    for (const { name, value } of input.pairs) {
      if (name === undefined || (value === undefined && name !== "")) {
        throw new Refused();
      }
      if (value === null) {
        sent.push([name, "", null]);
      } else if (typeof value !== "object") {
        sent.push([name, value ?? ""]);
      }
      store(RAILS, rails, name, value === undefined ? "" : value, 0, railsCharge);
    }
    return { params: formParams(rails, declared, sent), formText: input.text };
  });
}

function formParams(tree: ParamHash<Leaf>, declared: ReadonlySet<string>, sent: readonly ParamEntry[]): Params {
  const entries: ParamEntry[] = [];
  const files = new Map<string, File>();
  const objects = new Set<string>();
  const empty = new Set<string>();
  const add = (name: string, value: RailsParam<Leaf>, top: boolean): void => {
    if (value === null) {
      entries.push([name, "", null]);
    } else if (typeof value === "string") {
      entries.push([name, value]);
    } else if (value instanceof ParamHash) {
      objects.add(name);
      for (const [key, item] of value) {
        add(`${name}[${key}]`, item, false);
      }
    } else if (Array.isArray(value)) {
      if (value.length === 0) {
        entries.push([`${name}[]`, ""]);
        empty.add(name);
      }
      for (const item of value) {
        add(`${name}[]`, item, false);
      }
    } else if (top && declared.has(name)) {
      files.set(name, value);
    }
  };
  for (const [key, value] of tree) {
    add(key, value, true);
  }
  return new Params(entries, files, objects, empty, tree, sent);
}

function querySource(request: Request): Source | { status: 400 | 413 } {
  try {
    return formSource(textPairs(new URL(request.url).search.slice(1)), new Set());
  } catch (error) {
    const status = refusedStatus(error);
    if (status === undefined) {
      throw error;
    }
    return { status };
  }
}

export function readQuery(request: Request): ParamsResult {
  const query = querySource(request);
  return "params" in query ? { ok: true, params: query.params } : { ok: false, status: query.status };
}

export function mediaTypeOf(contentType: string | undefined): string | undefined {
  return contentType?.split(";")[0]?.trim().toLowerCase();
}

export function bodyLimit(contentType: string, options: ReadOptions = {}): number {
  const limit = options.limit ?? API_BODY_LIMIT;
  const files = options.files;
  return files !== undefined && mediaTypeOf(contentType) === "multipart/form-data"
    ? limit + files.names.length * (files.maxBytes + FILE_PART_SLACK)
    : limit;
}

// Rack reads the query before the body; with bodyOnly its shape is still checked, but none of its values is read.
export async function readParams(request: Request, options: ReadOptions = {}): Promise<ParamsResult> {
  const read = querySource(request);
  if (!("params" in read)) {
    return { ok: false, status: read.status };
  }
  const query = options.bodyOnly === true ? { params: new Params([]), formText: 0 } : read;
  if (request.method === "GET" || request.method === "HEAD") {
    return { ok: true, params: query.params };
  }
  const sentType = request.headers.get("content-type") ?? "";
  // Rack reads a POST body without a media type as a urlencoded form (Request#form_data?).
  const contentType = sentType === "" && request.method === "POST" ? "application/x-www-form-urlencoded" : sentType;
  const body = await readBoundedBody(request, bodyLimit(contentType, options));
  if (body === "too-large") {
    return { ok: false, status: 413 };
  }
  const limit = options.limit ?? API_BODY_LIMIT;
  let parsed: Params;
  let formText: number | null;
  const outside = options.files?.outside ?? Infinity;
  try {
    ({ params: parsed, formText } = await parseCounted(contentType, body, options.files));
  } catch (error) {
    return { ok: false, status: body.byteLength > outside ? 413 : (refusedStatus(error) ?? 400) };
  }
  // Read directly: the parameter conformance check counts accessor calls as the handler's reads.
  const files = (options.files?.names ?? []).reduce((sum, name) => sum + (parsed.files.get(name)?.size ?? 0), 0);
  if (body.byteLength - files > outside) {
    return { ok: false, status: 413 };
  }
  const params = parsed.withQuery(query.params, options.files?.names ?? []);
  // RES-1: form text is bounded here, so the files a multipart body may carry cannot make room for more text.
  if (formText !== null && formText + query.formText > limit) {
    return { ok: false, status: 413 };
  }
  return { ok: true, params };
}

// A part with an empty filename is text to workerd's parser, where Rack drops it as an empty file field
// (docs/mastodon-deviations.md).
export async function parseBody(contentType: string, body: Uint8Array, files?: FileRule): Promise<Params> {
  return (await parseCounted(contentType, body, files)).params;
}

async function parseCounted(
  contentType: string,
  body: Uint8Array,
  files?: FileRule,
): Promise<{ params: Params; formText: number | null }> {
  const declared = new Set(files?.names ?? []);
  const type = mediaTypeOf(contentType);
  if (body.byteLength === 0) {
    return { params: new Params([]), formText: type === "application/json" ? null : 0 };
  }
  if (type === "application/json") {
    const entries: ParamEntry[] = [];
    const objects = new Set<string>();
    const empty = new Set<string>();
    // JSON.parse keeps the last of duplicate keys, so repeated() sees form and query duplicates only. RFC 6749 defines
    // form bodies alone, and Doorkeeper (Mastodon) lets the last JSON key win as well.
    flatten(JSON.parse(new TextDecoder().decode(body)), { entries, objects, empty, charge: budget() });
    return { params: selectDeclared(entries, objects, empty, declared), formText: null };
  }
  if (type === "application/x-www-form-urlencoded") {
    // Rack drops one NUL that ends the body (Request#form_pairs).
    return formSource(textPairs(body.at(-1) === 0 ? body.subarray(0, -1) : body), declared);
  }
  if (type === "multipart/form-data") {
    const form = await new Response(body, { headers: { "content-type": contentType } }).formData();
    let text = 0;
    let files = 0;
    const parts: FormPair[] = [];
    // The runtime types FormData's entries as strings; a file part is a File.
    for (const [key, value] of form.entries() as Iterable<[string, Leaf]>) {
      text += typeof value === "string" ? utf8Length(key) + utf8Length(value) : 0;
      files += typeof value === "string" ? 0 : 1;
      parts.push({ rackKey: key, name: key, value });
    }
    // Rack refuses these as MultipartTotalPartLimitError and MultipartPartLimitError, which Mastodon answers 500: 400
    // here.
    if (parts.length >= MULTIPART_PARTS || files >= MULTIPART_FILES) {
      throw new ParamsRefused(400);
    }
    return formSource({ pairs: parts, text }, declared);
  }
  return { params: new Params([]), formText: null };
}

function selectDeclared(
  entries: ParamEntry[],
  objects: Set<string>,
  empty: Set<string>,
  declared: ReadonlySet<string>,
): Params {
  const last = new Map<string, ParamEntry>();
  for (const entry of entries) {
    if (declared.has(entry[0])) {
      last.set(entry[0], entry);
    }
  }
  return new Params([...entries.filter(([key]) => !declared.has(key)), ...last.values()], new Map(), objects, empty);
}

type Flattening = {
  entries: ParamEntry[];
  objects: Set<string>;
  empty: Set<string>;
  charge: Charge;
};

function flatten(value: unknown, state: Flattening, prefix = "", depth = 0): void {
  if (depth > MAX_PARAM_DEPTH) {
    throw new ParamsRefused(400);
  }
  if (Array.isArray(value)) {
    if (value.length === 0 && prefix !== "") {
      state.charge(prefix.length, "", true);
      state.entries.push([`${prefix}[]`, ""]);
      state.empty.add(prefix);
    }
    value.forEach((item, index) => {
      const scalar = item === null || typeof item !== "object";
      const key = scalar ? "" : String(index);
      // RES-1: a scalar item costs at least two body bytes of its own, so a long list is not a key amplification.
      state.charge(prefix.length, key, !scalar);
      flatten(item, state, `${prefix}[${key}]`, depth + 1);
    });
  } else if (typeof value === "object" && value !== null) {
    if (prefix !== "") {
      state.objects.add(prefix);
    }
    for (const [key, item] of Object.entries(value)) {
      state.charge(prefix.length, key, true);
      flatten(item, state, prefix === "" ? key : `${prefix}[${key}]`, depth + 1);
    }
  } else if (prefix !== "") {
    if (typeof value === "number" || value === null) {
      state.entries.push([prefix, value === null ? "" : JSON.stringify(value), value]);
    } else {
      state.entries.push([prefix, typeof value === "string" ? value : JSON.stringify(value)]);
    }
  }
}

// `offset` as Mastodon's offset endpoints read it (params[:offset].to_i): a negative one is 0.
export function offsetParam(p: Params): number {
  return Math.max(rubyToI(p.integer("offset") ?? "0"), 0);
}

// `limit` as Api::BaseController#limit_param reads it: `fallback` when absent or nil (`?limit` without `=`, a JSON
// null), else the absolute value of its to_i, at least `minimum` and at most `max`.
export function limitParam(p: Params, fallback: number, max: number, minimum = 0): number {
  const limit = p.integer("limit");
  return limit === undefined || p.sentNull("limit")
    ? fallback
    : Math.min(Math.max(Math.abs(rubyToI(limit)), minimum), max);
}

// Whether a Link URL carries `limit`: when it was sent and is not nil, which Rails' url_for drops
// (ActionDispatch::Http::URL.add_params), so the page it links to reads the default as this one did.
export function linkCarriesLimit(p: Params): boolean {
  return p.get("limit") !== undefined && !p.sentNull("limit");
}

// A sent parameter as Rails casts it to a boolean (railsBoolean): blank is absent.
export function parseBoolean(value: string | undefined): boolean | undefined {
  return railsBoolean(value) ?? undefined;
}

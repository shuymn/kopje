import { railsBlank } from "../platform/rails-blank";
import { rubyStrip } from "../platform/strip";
import { isObject } from "./json-shapes";

// Read as Mastodon 4.7.5 reads a remote attachment's description (MediaAttachmentParser#description,
// media_attachment_parser.rb:31-35): selection, then presence, then strip.

type Json = Record<string, unknown>;

// JsonLdHelper#first_lang_string (json_ld_helper.rb:25-34): Ruby truthiness ("", 0 and [] included) decides between
// the value and `${key}Map`. A non-string where Mastodon would raise reads as null.
export function firstLangString(object: Json, key: string): string | null {
  const value = object[key];
  if (value !== undefined && value !== null && value !== false) {
    const first: unknown = Array.isArray(value) ? value[0] : value;
    if (typeof first === "string") {
      return first;
    }
    return isObject(first) && typeof first["@value"] === "string" ? first["@value"] : null;
  }
  const map = object[`${key}Map`];
  const entry: unknown = isObject(map) ? Object.values(map)[0] : undefined;
  return typeof entry === "string" ? entry : null;
}

// Rails' presence (railsBlank), stripped as Ruby strips.
export function remoteDescription(object: Json): string {
  for (const key of ["summary", "name"]) {
    const value = firstLangString(object, key);
    if (value !== null && !railsBlank(value)) {
      return rubyStrip(value);
    }
  }
  return "";
}

import type { AccountRow } from "../core/model";
import { API_VISIBILITIES } from "../core/visibility";
import { textHtml } from "./presenters";
import {
  type AccountField,
  MAX_DISPLAY_NAME,
  MAX_FIELD_NAME,
  MAX_FIELD_VALUE,
  MAX_FIELDS,
  MAX_NOTE_LENGTH,
  PROFILE_DESCRIPTION_LIMIT,
} from "./types";

// update_credentials' fields, flat as a form posts them (formFields), as a patch of the account's row. The settings
// page posts the same names, so both validate here.

export type ProfileChange = { patch: Partial<AccountRow> } | { errors: string[] };

const FLAGS = ["locked", "bot", "discoverable", "indexable", "hide_collections", "source[sensitive]"];
const QUOTE_POLICIES = ["public", "followers", "nobody"];
const MAX_LANGUAGE_TAG = 35;

const points = (text: string) => [...text].length;
const cut = (text: string, limit: number) => [...text].slice(0, limit).join("");
const lines = (text: string) => text.replace(/\r\n?/g, "\n");

// Mastodon counts every link as 23 characters.
function noteLength(note: string): number {
  return points(note.replace(/https?:\/\/\S+/g, "x".repeat(23)));
}

function fieldsOf(form: Record<string, string>): AccountField[] | undefined {
  if (!Object.keys(form).some((key) => key.startsWith("fields_attributes["))) {
    return undefined;
  }
  const fields: AccountField[] = [];
  for (let index = 0; index < MAX_FIELDS; index++) {
    const name = cut(form[`fields_attributes[${index}][name]`]?.trim() ?? "", MAX_FIELD_NAME);
    const value = cut(form[`fields_attributes[${index}][value]`]?.trim() ?? "", MAX_FIELD_VALUE);
    if (name !== "" || value !== "") {
      fields.push({ name, value, verified_at: null });
    }
  }
  return fields;
}

export function profileChange(form: Record<string, string>): ProfileChange {
  const patch: Record<string, string | number | null> = {};
  const errors: string[] = [];
  const limited = (key: string, label: string, limit: number, column = key, length = points) => {
    const value = form[key];
    if (value !== undefined && length(lines(value)) > limit) {
      errors.push(`${label} is too long (maximum is ${limit} characters)`);
    } else if (value !== undefined) {
      patch[column] = lines(value);
    }
  };
  limited("display_name", "Display name", MAX_DISPLAY_NAME);
  limited("avatar_description", "Avatar description", PROFILE_DESCRIPTION_LIMIT);
  limited("header_description", "Header description", PROFILE_DESCRIPTION_LIMIT);
  limited("source[language]", "Language", MAX_LANGUAGE_TAG, "default_language");
  limited("note", "Note", MAX_NOTE_LENGTH, "bio_raw", noteLength);
  if (typeof patch.bio_raw === "string") {
    patch.bio_html = textHtml(patch.bio_raw);
  }
  for (const key of FLAGS) {
    if (form[key] !== undefined) {
      patch[key.replace("source[sensitive]", "default_sensitive")] = ["true", "1", "on"].includes(form[key]) ? 1 : 0;
    }
  }
  const choice = (keys: string[], column: string, allowed: readonly string[], label: string) => {
    const value = keys.map((key) => form[key]).find((value) => value !== undefined);
    if (value !== undefined && !allowed.includes(value)) {
      errors.push(`${label} is not included in the list`);
    } else if (value !== undefined) {
      patch[column] = value;
    }
  };
  choice(["source[privacy]"], "default_privacy", API_VISIBILITIES, "Privacy");
  choice(["source[quote_policy]", "quote_policy"], "quote_policy", QUOTE_POLICIES, "Quote policy");
  const fields = fieldsOf(form);
  if (fields !== undefined) {
    patch.fields_json = JSON.stringify(fields);
  }
  return errors.length > 0 ? { errors } : { patch };
}

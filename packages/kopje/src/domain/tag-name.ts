// No imports: the cutover's converter loads this module on Node (cli/lib/cutover/kopje-runtime.js).

// ASCIIFolding::NON_ASCII_CHARS and EQUIVALENT_ASCII_CHARS: Mastodon's fixed table, not a general diacritic stripper
// (dropping every mark would also fold Japanese dakuten).
const FOLD_FROM =
  "ÀÁÂÃÄÅàáâãäåĀāĂăĄąÇçĆćĈĉĊċČčÐðĎďĐđÈÉÊËèéêëĒēĔĕĖėĘęĚěĜĝĞğĠġĢģĤĥĦħÌÍÎÏìíîïĨĩĪīĬĭĮįİıĴĵĶķĸĹĺĻļĽľĿŀŁłÑñŃńŅņŇňŉŊŋÒÓÔÕÖØòóôõöøŌōŎŏŐőŔŕŖŗŘřŚśŜŝŞşŠšſŢţŤťŦŧÙÚÛÜùúûüŨũŪūŬŭŮůŰűŲųŴŵÝýÿŶŷŸŹźŻżŽž";
const FOLD_TO =
  "AAAAAAaaaaaaAaAaAaCcCcCcCcCcDdDdDdEEEEeeeeEeEeEeEeEeGgGgGgGgHhHhIIIIiiiiIiIiIiIiIiJjKkkLlLlLlLlLlNnNnNnNnnNnOOOOOOooooooOoOoOoRrRrRrSsSsSsSssTtTtTtUUUUuuuuUuUuUuUuUuUuWwYyyYyYZzZzZz";
const FOLD = new Map([...FOLD_FROM].map((char, i) => [char, FOLD_TO[i]!]));

// Tag::HASHTAG_INVALID_CHARS_RE: anything but [[:alnum:]] (Onigmo: Alphabetic or Decimal_Number), Thai U+0E47 to
// U+0E4E, and Tag::HASHTAG_SEPARATORS (_, U+00B7, U+30FB, U+200C).
const INVALID = /[^\p{Alphabetic}\p{Nd}\u0E47-\u0E4E_\u00B7\u30FB\u200C]/gu;

// Tag's `normalizes :display_name`.
export function tagDisplayName(name: string): string {
  return name.replace(INVALID, "");
}

// HashtagNormalizer#normalize: NFKC, String#downcase (no final-sigma rule), ASCIIFolding#fold, invalid characters
// dropped. Not idempotent: U+1100 U+0301 U+1161 gives U+1100 U+1161, which NFKC makes U+AC00.
export function normalizeOnce(name: string): string {
  let out = "";
  for (const char of name.normalize("NFKC")) {
    for (const lower of char.toLowerCase()) {
      out += FOLD.get(lower) ?? lower;
    }
  }
  return out.replace(INVALID, "");
}

// status_tags.name: normalizeOnce applied twice, a fixed point; empty when nothing is left, which is no hashtag.
export function normalizeTag(name: string): string {
  const once = normalizeOnce(name);
  return /^[\0-\x7f]*$/.test(once) ? once : normalizeOnce(once);
}

// As ActivityPub::Activity::Create#process_hashtag reads `name`: its # (or a fullwidth or small one) is dropped too.
export function hashtagObjectName(name: string): string {
  return normalizeTag(name);
}

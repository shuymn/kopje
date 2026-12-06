// search_text: plain text, NFKC, lowercase, whitespace collapsed, variation selectors removed. Rows are matched with
// instr (no virtual table); kana and long-vowel variants are expanded on the query side only.

const VARIATION_SELECTORS = /[\uFE00-\uFE0F]|\uDB40[\uDD00-\uDDEF]/g;

export function normalizeSearchText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(VARIATION_SELECTORS, "").replace(/\s+/g, " ").trim();
}

export function accountSearchText(username: string, domain: string | null, displayName: string): string {
  return normalizeSearchText(`${displayName} ${domain === null ? username : `${username}@${domain}`}`);
}

const MAX_TERMS = 8;

// AND terms, each with its OR variants: hiragana and katakana forms of a kana term, and a katakana word without its
// trailing long vowel mark (サーバー also finds サーバ).
export function queryTerms(query: string): string[][] {
  return normalizeSearchText(query)
    .split(" ")
    .filter((term) => term !== "")
    .slice(0, MAX_TERMS)
    .map((term) => {
      const variants = new Set([term, toHiragana(term), toKatakana(term)]);
      // oxlint-disable-next-line unicorn/no-useless-spread -- a copy: the loop adds to the set it reads
      for (const variant of [...variants]) {
        if (/[\u30A1-\u30FA]\u30FC+$/.test(variant)) {
          variants.add(variant.replace(/\u30FC+$/, ""));
        }
      }
      return [...variants];
    });
}

// Mastodon's search syntax: a term prefixed with '-' must not occur.
export function statusQueryTerms(query: string): { include: string[][]; exclude: string[][] } {
  const include: string[] = [];
  const exclude: string[] = [];
  for (const term of normalizeSearchText(query).split(" ")) {
    if (term.length > 1 && term.startsWith("-")) {
      exclude.push(term.slice(1));
    } else if (term !== "") {
      include.push(term);
    }
  }
  return { include: queryTerms(include.join(" ")), exclude: queryTerms(exclude.join(" ")) };
}

function toHiragana(text: string): string {
  return text.replace(/[\u30A1-\u30F6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

function toKatakana(text: string): string {
  return text.replace(/[\u3041-\u3096]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
}

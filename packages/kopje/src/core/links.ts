import { anchorsOf } from "../platform/html-anchors";
import { STANDALONE_HTTP_URL, webUrl } from "../platform/http-url";
import type { AccountRow, StatusRecord, StatusRow } from "./model";

type StoredField = { name: string; value: string; verified_at: string | null };

export type VerifiedLink = { url: string; at: string };

export type LinkCheck = { kind: "verify-links"; accountId: string };

export type CardCrawl = { kind: "fetch-card"; domain: string; statusId: string; url: string; editedAt: number | null };

const MAX_CHECKED_FIELDS = 4;

const CARDLESS_ANCHOR_CLASSES = ["mention", "hashtag"];

const QUOTE_FALLBACK_CLASS = "quote-inline";

function publicLink(value: string | undefined): string | null {
  const url = value === undefined ? null : webUrl(value);
  return url instanceof URL ? url.href : null;
}

function fieldLink(value: string, local: boolean): string | null {
  if (local) {
    return STANDALONE_HTTP_URL.test(value) ? publicLink(value) : null;
  }
  return publicLink(anchorsOf(value)[0]?.href);
}

type Profile = Pick<AccountRow, "fields_json" | "is_local">;

const fieldsOf = (fieldsJson: string) => JSON.parse(fieldsJson) as StoredField[];

export function carriedVerification(previous: Profile, fieldsJson: string): string {
  const local = previous.is_local === 1;
  const verified = new Map<string, string>();
  for (const field of fieldsOf(previous.fields_json)) {
    const link = fieldLink(field.value, local);
    if (link !== null && field.verified_at !== null) {
      verified.set(link, field.verified_at);
    }
  }
  const carried = fieldsOf(fieldsJson).map((field) => {
    const link = fieldLink(field.value, local);
    return { ...field, verified_at: link === null ? null : (verified.get(link) ?? null) };
  });
  return JSON.stringify(carried);
}

export function unverifiedLinks(account: Profile): string[] {
  const links = fieldsOf(account.fields_json)
    .slice(0, MAX_CHECKED_FIELDS)
    .flatMap((field) => (field.verified_at === null ? (fieldLink(field.value, account.is_local === 1) ?? []) : []));
  return [...new Set(links)];
}

export function withVerified(account: Profile, verified: readonly VerifiedLink[]): string {
  const local = account.is_local === 1;
  const marked = fieldsOf(account.fields_json).map((field) => {
    const at = verified.find(({ url }) => url === fieldLink(field.value, local))?.at;
    return field.verified_at === null && at !== undefined ? { ...field, verified_at: at } : field;
  });
  return JSON.stringify(marked);
}

export function linkCheck(account: (Profile & Pick<AccountRow, "id">) | null): LinkCheck | null {
  return account === null || unverifiedLinks(account).length === 0
    ? null
    : { kind: "verify-links", accountId: account.id };
}

export function showsCard(
  status: Pick<StatusRow, "visibility" | "reblog_of_id" | "poll_json">,
  media: number,
): boolean {
  return status.visibility !== "direct" && status.reblog_of_id === null && media === 0 && status.poll_json === null;
}

export function cardLink(contentHtml: string): string | null {
  for (const anchor of anchorsOf(contentHtml, QUOTE_FALLBACK_CLASS)) {
    const classes = (anchor.class ?? "").split(/\s+/);
    const link = CARDLESS_ANCHOR_CLASSES.some((name) => classes.includes(name)) ? null : publicLink(anchor.href);
    if (link !== null) {
      return link;
    }
  }
  return null;
}

export function cardCrawl(status: StatusRecord | null, domain: string): CardCrawl | null {
  if (status === null || status.card_json !== null || !showsCard(status, status.media.length)) {
    return null;
  }
  const url = cardLink(status.content_html);
  return url === null || new URL(url).host === domain
    ? null
    : { kind: "fetch-card", domain, statusId: status.id, url, editedAt: status.edited_at };
}

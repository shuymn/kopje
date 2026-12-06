import type { Account } from "../../domain/accounts";
import { httpUrl } from "../../platform/http-url";
import { type SafeHtml, sanitizedField, sanitizedWithEmoji } from "../safe-html";
import { type EmojiAllowance, emojiField, emojiFields, type Inline } from "./emoji";
import { type Link, linkTo } from "./link";

// An account as the pages show it. Pure: no Store, no visibility decisions.

export type FieldView = { name: Inline[]; value: SafeHtml };

export type AuthorView = {
  name: Inline[];
  address: string;
  link: Link | null;
  avatar: string | null;
};

export type AccountView = AuthorView & {
  header: string | null;
  bio: SafeHtml | null;
  fields: FieldView[];
  stats: { posts: number; following: number; followers: number };
};

// The name labels links and headings, which must not be left without a name.
export function displayName(account: Account): string {
  return account.display_name.trim() === "" ? account.username : account.display_name;
}

export function address(account: Pick<Account, "acct">, domain: string): string {
  return account.acct.includes("@") ? `@${account.acct}` : `@${account.acct}@${domain}`;
}

export function followsPath(username: string, direction: "followers" | "following"): string {
  return `/@${username}/${direction}`;
}

export function authorView(account: Account, domain: string, allowance: EmojiAllowance): AuthorView {
  return {
    name: emojiField(account.emojis, allowance).text(displayName(account)),
    address: address(account, domain),
    link: linkTo(account.url, domain),
    avatar: httpUrl(account.avatar)?.href ?? null,
  };
}

export function accountView(account: Account, domain: string, allowance: EmojiAllowance): AccountView {
  const field = emojiFields(account.emojis, allowance);
  return {
    ...authorView(account, domain, allowance),
    header: httpUrl(account.header)?.href ?? null,
    // HTML-1.
    bio: account.note === "" ? null : sanitizedWithEmoji(account.note, field()),
    fields: account.fields.map((f) => ({ name: field().text(f.name), value: sanitizedField(f.value, field()) })),
    stats: { posts: account.statuses_count, following: account.following_count, followers: account.followers_count },
  };
}

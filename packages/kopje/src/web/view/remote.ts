import type { Account } from "../../domain/accounts";
import type { Status } from "../../domain/status-presenter";
import { httpUrl } from "../../platform/http-url";
import { statusSummary } from "../safe-html";
import { address, type AuthorView, authorView, displayName } from "./account";
import { type EmojiAllowance, emojiField, type Inline } from "./emoji";
import { languageOf } from "./post";

export type RemoteTarget = {
  kind: "account" | "status";
  // The `uri` another server's /authorize_interaction takes.
  uri: string;
  search: string;
  path: string;
  name: { text: string; inline: Inline[] } | null;
};

export function accountTarget(account: Account, domain: string, allowance: EmojiAllowance): RemoteTarget {
  return {
    kind: "account",
    uri: account.uri,
    search: address(account, domain),
    path: `/@${account.username}`,
    name: {
      text: displayName(account),
      inline: emojiField(account.emojis, allowance).text(displayName(account)),
    },
  };
}

export function statusTarget(status: { uri: string; url: string; path: string }): RemoteTarget {
  return { kind: "status", uri: status.uri, search: status.url, path: status.path, name: null };
}

// From what the handoff's read presented to the anonymous viewer. The row links nowhere: the page's one link is the
// handoff.
export type TargetPreview = { author: AuthorView; text: Inline[] | null; lang: string };

// Its name is already charged to the page's allowance.
export function accountPreview(account: Account, domain: string, target: RemoteTarget): TargetPreview {
  return {
    author: {
      name: target.name?.inline ?? [displayName(account)],
      address: address(account, domain),
      link: null,
      avatar: httpUrl(account.avatar)?.href ?? null,
    },
    text: null,
    lang: "",
  };
}

export function statusPreview(status: Status, domain: string, allowance: EmojiAllowance): TargetPreview {
  const author = { ...authorView(status.account, domain, allowance), link: null };
  const text = statusSummary(status);
  return {
    author,
    text: text === "" ? null : emojiField(status.emojis, allowance).text(text),
    lang: languageOf(status.language),
  };
}

export function interactPath(path: string): string {
  return `${path}/interact`;
}

export function authorizeInteraction(host: string, uri: string): string {
  return `https://${host}/authorize_interaction?uri=${encodeURIComponent(uri)}`;
}

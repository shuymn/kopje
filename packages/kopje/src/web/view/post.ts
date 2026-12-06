import type { Quote, ShallowQuote, Status } from "../../domain/status-presenter";
import type { StatusStub } from "../../domain/web-pages/budget";
import type { ParentLink } from "../../domain/web-pages/parents";
import { type SafeHtml, sanitizedWithEmoji } from "../safe-html";
import { address, type AuthorView, authorView } from "./account";
import { type EmojiAllowance, emojiFields, type Inline } from "./emoji";
import { type Link, linkTo } from "./link";
import { type MediaView, mediaView } from "./media";
import { pollView, type PollView } from "./poll";

// A status as the pages show it. Pure: the read decided what is visible.

export type CountKind = "replies" | "boosts" | "favourites" | "quotes";

export type CountView = { kind: CountKind; n: number; href?: string };

// R35 (docs/visibility.md): the quoted post only when the presenter embedded it, else only its state, as text.
export type QuoteView = { state: "accepted"; post: PostView } | { state: "pending" | "revoked" | "unavailable" };

export type PostView = {
  link: Link | null;
  author: AuthorView;
  createdAt: string;
  editedAt: string | null;
  // Unknown is an empty lang, so the content does not take the page's UI language.
  lang: string;
  cw: Inline[];
  html: SafeHtml;
  media: MediaView[];
  sensitive: boolean;
  counts: CountView[];
  replyTo: { link: Link; acct: string } | null;
  poll: PollView | null;
  quote: QuoteView | null;
};

const LANGUAGE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/;

export function languageOf(language: string | null): string {
  return language !== null && LANGUAGE_TAG.test(language) ? language : "";
}

const COUNT_TABS: Record<CountKind, string> = {
  replies: "",
  boosts: "/reblogs",
  favourites: "/favourites",
  quotes: "/quotes",
};

// In the order the page shows them, so the emoji allowance goes to them in document order.
export function postView(
  status: Status,
  parent: ParentLink | null,
  domain: string,
  allowance: EmojiAllowance,
  quoted = false,
): PostView {
  const parentLink = parent === null ? null : linkTo(parent.url, domain);
  const link = linkTo(status.url, domain);
  // Locality is the author's, never the URL's host, which another server supplies for its own posts.
  const local = !status.account.acct.includes("@");
  const page = local ? `/@${status.account.username}/${status.id}` : null;
  const count = (kind: CountKind, n: number): CountView =>
    page === null ? { kind, n } : { kind, n, href: `${page}${COUNT_TABS[kind]}` };
  const counts: CountView[] = [
    count("replies", status.replies_count),
    count("boosts", status.reblogs_count),
    count("favourites", status.favourites_count),
  ];
  if (status.quotes_count > 0) {
    counts.push(count("quotes", status.quotes_count));
  }
  const field = emojiFields(status.emojis, allowance);
  const author = authorView(status.account, domain, allowance);
  const cw = status.spoiler_text === "" ? [] : field().text(status.spoiler_text);
  // HTML-1.
  const html = sanitizedWithEmoji(status.content ?? "", field());
  const poll = status.poll === null ? null : pollView(status.poll, field);
  return {
    link,
    author,
    createdAt: status.created_at,
    editedAt: status.edited_at,
    lang: languageOf(status.language),
    cw,
    html,
    media: status.media_attachments.flatMap((media) => mediaView(media, domain) ?? []),
    sensitive: status.sensitive,
    counts,
    replyTo: parent === null || parentLink === null ? null : { link: parentLink, acct: parent.acct },
    poll,
    quote: quoted || status.quote === null ? null : quoteView(status.quote, domain, allowance),
  };
}

function quoteView(quote: Quote | ShallowQuote, domain: string, allowance: EmojiAllowance): QuoteView {
  switch (quote.state) {
    case "accepted":
      return "quoted_status" in quote && quote.quoted_status !== null
        ? { state: "accepted", post: postView(quote.quoted_status, null, domain, allowance, true) }
        : { state: "unavailable" };
    case "pending":
      return { state: "pending" };
    case "rejected":
    case "revoked":
      return { state: "revoked" };
    default:
      return { state: "unavailable" };
  }
}

// Only a post shown at once, with no content warning or sensitive media over it.
export function likelyLcp(post: PostView): MediaView | null {
  return post.cw.length === 0 && !post.sensitive ? (post.media[0] ?? null) : null;
}

export type StubView = { link: Link | null; address: string | null; createdAt: string | null };

export function stubView(stub: StatusStub, domain: string): StubView {
  return {
    link: linkTo(stub.url, domain),
    address: stub.acct === null ? null : address({ acct: stub.acct }, domain),
    createdAt: stub.created_at,
  };
}

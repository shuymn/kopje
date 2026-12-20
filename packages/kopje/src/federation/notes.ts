import { type DocumentLoader, LanguageString } from "@fedify/fedify/runtime";
import { Audio, Document, Image, type Note, type Object as ActivityObject, Question, Video } from "@fedify/vocab";
import { isBlurhashValid } from "blurhash";

import type { RemoteMedia, RemoteNote } from "../core/model";
import type { StoredPoll } from "../core/poll";
import { statusVersion, type StoredEmoji } from "../core/stored";
import { httpUrl } from "../platform/http-url";
import { cutCodeUnits, cutJsonString, remotePlainText, sanitizeRemoteContent, SPOILER_BYTES } from "../security/html";
import { remoteQuoteOf } from "./quote-notes";
import { embeddedOnly, flagOf, hrefOf, linkOf, publicAudience, tagsOf, textOf } from "./vocab";

// A note another server wrote, as CoreStore caches it: sanitized, with its audience read as one of the four
// visibilities and its tags as mentions, hashtags and custom emoji. A Question is a note with a poll.

export type NoteReading = {
  loader: DocumentLoader;
  // This instance's domain, which the hashtag pages the note's tags link to are under.
  domain: string;
  // The author's followers collection; a note addressed to it without the public collection is followers-only.
  followersUri: string | null;
  at: number;
  // The note's JSON as its server wrote it, for the terms @fedify/vocab does not read.
  source: unknown;
};

const MAX_ATTACHMENTS = 4;
const MAX_DESCRIPTION = 1500;
const MAX_BLURHASH = 100;
const MAX_DIMENSION = 65_535;
const MEDIA_TYPE = /^(?:image|video|audio)\/[\w.+-]{1,100}$/;
const MAX_POLL_OPTIONS = 20;
const MAX_OPTION_TITLE = 255;

type Extras = { blurhash: string | null; focus: { x: number; y: number } | null };

function extrasOf({ blurhash, focalPoint }: { blurhash?: unknown; focalPoint?: unknown }): Extras {
  const hashed = typeof blurhash === "string" && blurhash.length <= MAX_BLURHASH && isBlurhashValid(blurhash).result;
  const [x, y] = Array.isArray(focalPoint) && focalPoint.length === 2 ? (focalPoint as unknown[]) : [];
  const pointed = typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y);
  const clamp = (value: number) => Math.min(1, Math.max(-1, value));
  return { blurhash: hashed ? blurhash : null, focus: pointed ? { x: clamp(x), y: clamp(y) } : null };
}

// blurhash and focalPoint are Mastodon's own terms, which @fedify/vocab does not read, so they are taken from the
// note as its server wrote it and matched to each attachment by its URL.
function extrasByUrl(source: unknown): Map<string, Extras> {
  const { attachment } = (source ?? {}) as { attachment?: unknown };
  const listed: unknown[] = Array.isArray(attachment) ? attachment : [attachment];
  const extras = new Map<string, Extras>();
  for (const item of listed) {
    const { url } = (item ?? {}) as { url?: unknown };
    const href = typeof url === "string" ? httpUrl(url)?.href : undefined;
    if (href !== undefined) {
      extras.set(href, extrasOf(item as object));
    }
  }
  return extras;
}

function mediaTypeOf(item: Document, mime: string | null): string {
  if (mime !== null) {
    return mime.slice(0, mime.indexOf("/"));
  }
  if (item instanceof Image) {
    return "image";
  }
  if (item instanceof Video) {
    return "video";
  }
  return item instanceof Audio ? "audio" : "unknown";
}

function remoteMediaOf(item: Document, url: string, extras: Extras | undefined): RemoteMedia {
  const mime = MEDIA_TYPE.test(item.mediaType ?? "") ? item.mediaType : null;
  const { width, height } = item;
  const inRange = (side: number | null): side is number => side !== null && side > 0 && side <= MAX_DIMENSION;
  const original = inRange(width) && inRange(height) ? { width, height, size: `${width}x${height}` } : null;
  const focus = extras?.focus ?? null;
  return {
    type: mediaTypeOf(item, mime),
    mime_type: mime ?? "application/octet-stream",
    remote_url: url,
    description: cutCodeUnits(textOf(item.name), MAX_DESCRIPTION),
    blurhash: extras?.blurhash ?? null,
    meta_json: JSON.stringify({
      ...(original === null ? {} : { original: { ...original, aspect: original.width / original.height } }),
      ...(focus === null ? {} : { focus }),
    }),
  };
}

// The note's first few attachments with an https URL, as the document embeds them. Their files stay on their
// server: only the URLs are kept.
async function attachmentsOf(note: Note | Question, reading: NoteReading): Promise<RemoteMedia[]> {
  const extras = extrasByUrl(reading.source);
  const media: RemoteMedia[] = [];
  for await (const item of note.getAttachments(embeddedOnly(reading.loader))) {
    const url = item instanceof Document ? linkOf(item.url) : null;
    if (item instanceof Document && url !== null && url.startsWith("https://")) {
      media.push(remoteMediaOf(item, url, extras.get(url)));
    }
    if (media.length === MAX_ATTACHMENTS) {
      break;
    }
  }
  return media;
}

// A note that names the public collection nowhere is followers-only when it names its author's followers, and
// direct otherwise: only the accounts it mentions read it.
function visibilityOf(note: Note | Question, followersUri: string | null): RemoteNote["status"]["visibility"] {
  const addressed = [...note.toIds, ...note.ccIds].map((id) => id.href);
  const toFollowers = followersUri !== null && addressed.includes(followersUri);
  return publicAudience(note) ?? (toFollowers ? "private" : "direct");
}

// A Question's poll as its server tells it: the choices under oneOf, or under anyOf when a voter may make several,
// each with the count its `replies` gives, and the end `closed` or `endTime` names. null for one without choices.
async function remotePoll(question: Question, reading: NoteReading, emojis: StoredEmoji[]): Promise<StoredPoll | null> {
  const embedded = embeddedOnly(reading.loader);
  const read = async (choices: AsyncIterable<ActivityObject>) => {
    const options: StoredPoll["options"] = [];
    for await (const choice of choices) {
      const title = cutCodeUnits(textOf(choice.name), MAX_OPTION_TITLE);
      if (title !== "" && options.length < MAX_POLL_OPTIONS) {
        options.push({ title, votes_count: (await choice.getReplies(embedded))?.totalItems ?? 0 });
      }
    }
    return options;
  };
  const single = await read(question.getExclusiveOptions(embedded));
  const options = single.length > 0 ? single : await read(question.getInclusiveOptions(embedded));
  if (options.length === 0) {
    return null;
  }
  const { closed } = question;
  const closedAt = typeof closed === "boolean" ? (closed ? reading.at : null) : (closed?.epochMilliseconds ?? null);
  return {
    options,
    expires_at: closedAt ?? question.endTime?.epochMilliseconds ?? null,
    multiple: single.length === 0,
    hide_totals: false,
    voters_count: question.voters,
    votes: {},
    emojis,
    told: false,
  };
}

// BCP 47's tag for a language nobody determined. Pleroma and Akkoma give it to every string of a document through
// their context's @language, so it names no language of the note.
const UNDETERMINED = "und";

// The language of the first of the note's contents that says one, as a contentMap does.
function languageOf(note: Note | Question): string | null {
  const languages = note.contents.flatMap((content) =>
    content instanceof LanguageString && content.locale.language !== UNDETERMINED ? [content.locale.language] : [],
  );
  return languages[0] ?? null;
}

// null for a note without an id.
export async function remoteNoteOf(note: Note | Question, reading: NoteReading): Promise<RemoteNote | null> {
  const uri = hrefOf(note.id);
  if (uri === null) {
    return null;
  }
  const { mentionUris, hashtags, emojis } = await tagsOf(note, reading.loader);
  const html = sanitizeRemoteContent(textOf(note.content));
  const spoilerText = cutJsonString(remotePlainText(textOf(note.summary)), SPOILER_BYTES);
  const sensitive = flagOf(note.sensitive);
  const createdAt = note.published?.epochMilliseconds ?? reading.at;
  const updatedAt = note.updated?.epochMilliseconds ?? null;
  const editedAt = updatedAt !== null && updatedAt >= createdAt ? updatedAt : null;
  const tags = hashtags.map((name) => ({
    name,
    url: `https://${reading.domain}/tags/${encodeURIComponent(name)}`,
  }));
  const poll = note instanceof Question ? await remotePoll(note, reading, emojis) : null;
  const pollOptions = poll?.options.map((option) => option.title) ?? null;
  return {
    status: {
      uri,
      url: linkOf(note.url) ?? uri,
      in_reply_to_uri: hrefOf(note.replyTargetId),
      replies_uri: hrefOf(note.repliesId),
      content_html: html,
      spoiler_text: spoilerText,
      visibility: visibilityOf(note, reading.followersUri),
      sensitive,
      language: languageOf(note),
      tags_json: JSON.stringify(tags),
      emojis_json: JSON.stringify(emojis),
      poll_json: poll === null ? null : JSON.stringify(poll),
      created_at: createdAt,
      edited_at: editedAt,
    },
    tags: hashtags,
    mentionUris,
    media: await attachmentsOf(note, reading),
    quote: remoteQuoteOf(reading.source),
    version: statusVersion(
      { html, spoilerText, sensitive: sensitive === 1, emojis, pollOptions },
      editedAt ?? createdAt,
    ),
  };
}

import { type DocumentLoader, LanguageString } from "@fedify/fedify/runtime";
import type { Note } from "@fedify/vocab";

import type { RemoteNote } from "../core/model";
import { statusVersion } from "../core/stored";
import { cutJsonString, remotePlainText, sanitizeRemoteContent, SPOILER_BYTES } from "../security/html";
import { flagOf, hrefOf, linkOf, publicAudience, tagsOf, textOf } from "./vocab";

// A note another server wrote, as CoreStore caches it: sanitized, with its audience read as one of the four
// visibilities and its tags as mentions, hashtags and custom emoji.

export type NoteReading = {
  loader: DocumentLoader;
  // This instance's domain, which the hashtag pages the note's tags link to are under.
  domain: string;
  // The author's followers collection; a note addressed to it without the public collection is followers-only.
  followersUri: string | null;
  at: number;
};

// A note that names the public collection nowhere is followers-only when it names its author's followers, and
// direct otherwise: only the accounts it mentions read it.
function visibilityOf(note: Note, followersUri: string | null): RemoteNote["status"]["visibility"] {
  const addressed = [...note.toIds, ...note.ccIds].map((id) => id.href);
  const toFollowers = followersUri !== null && addressed.includes(followersUri);
  return publicAudience(note) ?? (toFollowers ? "private" : "direct");
}

// null for a note without an id.
export async function remoteNoteOf(note: Note, reading: NoteReading): Promise<RemoteNote | null> {
  const uri = hrefOf(note.id);
  if (uri === null) {
    return null;
  }
  const { mentionUris, hashtags, emojis } = await tagsOf(note, reading.loader);
  const localized = note.contents.find((content) => content instanceof LanguageString);
  const html = sanitizeRemoteContent(textOf(note.content));
  const spoilerText = cutJsonString(remotePlainText(textOf(note.summary)), SPOILER_BYTES);
  const sensitive = flagOf(note.sensitive);
  const createdAt = note.published?.epochMilliseconds ?? reading.at;
  const editedAt = note.updated?.epochMilliseconds ?? null;
  const tags = hashtags.map((name) => ({
    name,
    url: `https://${reading.domain}/tags/${encodeURIComponent(name)}`,
  }));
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
      language: localized instanceof LanguageString ? localized.locale.language : null,
      tags_json: JSON.stringify(tags),
      emojis_json: JSON.stringify(emojis),
      created_at: createdAt,
      edited_at: editedAt,
    },
    tags: hashtags,
    mentionUris,
    version: statusVersion({ html, spoilerText, sensitive: sensitive === 1, emojis }, editedAt ?? createdAt),
  };
}

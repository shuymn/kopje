import {
  attributionDomainsSql,
  displayNameReadSql,
  isIsoTime,
  presentedLocalFieldsSql,
} from "../platform/stored-bounds";

// A local actor's row as ACTOR_ROW_COLUMN_MAP selects it, shared by the actor endpoint and the profile Update. Text is
// read within its stored bound (attributionDomainsSql, displayNameReadSql) and bounded again after decoding by the
// presenters (RES-3); the image descriptions and display settings are read as stored (0097's triggers bound them).
export type ActorRow = {
  uri: string;
  username: string;
  actor_type: string;
  display_name: string;
  note: string;
  avatar_url: string | null;
  header_url: string | null;
  avatar_description: string;
  header_description: string;
  show_featured: number;
  show_media: number;
  show_media_replies: number;
  locked: number;
  discoverable: number | null;
  indexable: number | null;
  also_known_as: string;
  fields: string | null;
  attribution_domains: string;
  suspended_at: string | null;
  pubkey: string;
  created_at: string;
  emojis: string | null;
};

export const ACTOR_ROW_COLUMN_MAP = {
  uri: "a.uri",
  username: "a.username",
  actor_type: "a.actor_type",
  display_name: displayNameReadSql("a.display_name"),
  note: "a.note",
  avatar_url: "a.avatar_url",
  header_url: "a.header_url",
  avatar_description: "a.avatar_description",
  header_description: "a.header_description",
  show_featured: "a.show_featured",
  show_media: "a.show_media",
  show_media_replies: "a.show_media_replies",
  locked: "a.locked",
  discoverable: "a.discoverable",
  indexable: "a.indexable",
  also_known_as: "l.also_known_as",
  fields: presentedLocalFieldsSql("l.fields"),
  attribution_domains: attributionDomainsSql("l.attribution_domains"),
  suspended_at: "l.suspended_at",
  pubkey: "l.pubkey",
  created_at: "a.created_at",
  emojis: "a.emojis",
} as const satisfies Record<keyof ActorRow, string>;

// ActivityPub::ActorSerializer#published (created_at.midnight.iso8601): midnight UTC of the creation day when the
// stored value is a stored time (isIsoTime, as storedTimeSql), else the stored value.
export function actorPublished(createdAt: string): string {
  return isIsoTime(createdAt) ? `${createdAt.slice(0, 10)}T00:00:00Z` : createdAt;
}

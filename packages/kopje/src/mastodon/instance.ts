import { MAX_DISPLAY_NAME, MAX_FIELD_NAME, MAX_FIELD_VALUE, MAX_FIELDS, MAX_NOTE } from "../domain/accounts";
import { PIN_LIMIT } from "../domain/activities";
import { MAX_FEATURED_TAGS } from "../domain/featured-tags";
import { AV_UPLOAD_LIMIT } from "../domain/media-processing";
import { DEFAULT_THUMBNAIL, DEFAULT_THUMBNAIL_DESCRIPTION, INSTANCE_ICONS } from "../platform/brand-assets";
import { IMAGE_MATRIX_LIMIT } from "../platform/images";
import { railsBlank } from "../platform/rails-blank";
import {
  COLLECTION_DESCRIPTION_LENGTH,
  COLLECTION_MAX_ITEMS,
  COLLECTION_NAME_LENGTH,
  MAX_MEDIA_DESCRIPTION_LENGTH,
  PROFILE_DESCRIPTION_LIMIT,
} from "../platform/stored-bounds";
import { rubyStrip } from "../platform/strip";
import {
  type ApiContext,
  type ApiHandler,
  authorized,
  judged,
  optionalTokenCredential,
  present,
  storeCall,
  vapidKey,
} from "./context";
import { mastodonError } from "./errors";
import { LANGUAGES } from "./languages";
import { avUploadActivation } from "./media-av";

// /api/v1/instance and /api/v2/instance in their Mastodon 5.0.0 shapes. The payloads are frozen by a contract test.
//
// Clients choose APIs by these two numbers, so they are the highest at which every feature a client switches on is
// one Kopje serves or one whose missing parts the client gets past:
//   - api_versions.mastodon (v2 only, as in Mastodon) is 12. What each step up to it signals, all served: 2 grouped
//     notifications (/api/v2/notifications); 3 attribution domains (update_credentials), and in the official Android
//     app OAuth PKCE (S256); 4 delete_media and DELETE /api/v1/media/:id; 5 the blur filter action; 6 featuring
//     hashtags (POST /api/v1/tags/:id/feature); 7 quote posts: quoted_status_id, quote_approval_policy,
//     interaction_policy, the quotes list and revoke (R35, R36), and Phanpy hides the quote-inline fallback;
//     8 exclude_direct (GET /api/v1/accounts/:id/statuses) and /api/v1/profile: the official Android app reads it and
//     its display settings (show_media, show_media_replies, show_featured), and the iOS app writes those settings
//     with PUT; 9 the avatar and header descriptions of /api/v1/profile, which Phanpy reads and writes from 9;
//     10 collections under /api/v1 (R45), a remote account's read from its server: the official Android app lists any
//     account's on its Featured tab and lets a member revoke its item, the iOS app lists them, Ice Cubes shows them on
//     a profile and filters the two collection notification types, and Phanpy lists and opens them, resolves one by
//     its URL, and asks for those types; 11 the avatar and header descriptions of update_credentials, and Tuba shows
//     the display settings and writes them with PATCH /api/v1/profile; 12 home's exclude_* filters (served, with short
//     or empty pages: docs/mastodon-deviations.md), as Mastodon 5.0. Clients surveyed 2026-12-06 (#1969): only the
//     official iOS app (mastodon-ios@93d2cddc3af7) switches anything on at 12, its home filter menu
//     (MastodonAuthentication.swift:87-89), which sends exclude_replies, exclude_reblogs and exclude_quotes when on,
//     never exclude_direct, with limit=100, and follows Link next past an empty page (TimelineFeedLoader.swift:653-659,
//     1405-1406), one pull past the list's end per older page (InteractiveLoadingIndicatorRow.swift:85-105); nothing at
//     11 or 12 in the official Android app (mastodon-android@4f503d66bb5a), Ice Cubes (IceCubesApp@98098b9c4b59),
//     Phanpy (phanpy@261e68bf9bf2), Tusky (codeberg.org/tusky/Tusky@28a7eef0210f, which stores the value) or Elk
//     (elk@8b6ffc779891), and no public evidence that Ivory reads it.
//   - version is 4.6.1, the first release to advertise api_versions 11 (4.6.0 advertised 10). Ice Cubes reads it and
//     switches on at 4.3 grouped notifications, the notification policy and the link timeline, all served, and nothing
//     above 4.3; the official iOS app reads only its major number, and the official Android app gates features on
//     api_versions.mastodon; Phanpy applies its Mastodon version ranges only when the software name it holds is
//     "mastodon" (its default until it has read NodeInfo), and Kopje's NodeInfo says "kopje". Kopje had no build
//     suffix and adds none: NodeInfo names it, as it names Pleroma, Akkoma and GoToSocial.
// Streaming and translation are not chosen by either number: clients use configuration.urls.streaming and
// configuration.translation.enabled (false).

const MASTODON_VERSION = "4.6.1";
const API_VERSIONS = { mastodon: 12 };

const SOURCE_URL = "https://github.com/shuymn/kopje";

// The web UI's only language (src/web/strings.ts, `<html lang="en">`), as Mastodon lists its default locale
// (InstancePresenter#languages).
const UI_LANGUAGES = ["en"];

const CONFIGURATION = {
  accounts: { max_featured_tags: MAX_FEATURED_TAGS },
  statuses: { max_characters: 500, max_media_attachments: 4, characters_reserved_per_url: 23 },
  media_attachments: {
    supported_mime_types: ["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif"],
    // Enforced by the upload (mastodon/media.ts); GIF, WebP and AVIF are re-encoded as WebP. No video or audio type
    // is listed while uploads of them are inactive: they are refused (AV_MEDIA_ATTACHMENTS otherwise).
    image_size_limit: 16777216,
    image_matrix_limit: IMAGE_MATRIX_LIMIT,
    video_size_limit: 41943040,
    video_frame_rate_limit: 60,
    video_matrix_limit: 2304000,
  },
  polls: { max_options: 4, max_characters_per_option: 50, min_expiration: 300, max_expiration: 2629746 },
};

// While video and audio uploads are active (#1828 design 4.13; a spent budget keeps them advertised, the upload
// answering 429): Mastodon 4.7.5's VIDEO_MIME_TYPES and AUDIO_MIME_TYPES (media_attachment.rb), less video/x-ms-asf,
// which the container's demuxers do not read, and its source limits (media_attachment.rb:49-51), with Kopje's own cap
// (AV_UPLOAD_LIMIT, where Mastodon takes 99 MiB: docs/mastodon-deviations.md).
const AV_MIME_TYPES = [
  "video/webm",
  "video/mp4",
  "video/quicktime",
  "video/ogg",
  "audio/wave",
  "audio/wav",
  "audio/x-wav",
  "audio/x-pn-wave",
  "audio/vnd.wave",
  "audio/ogg",
  "audio/vorbis",
  "audio/mpeg",
  "audio/mp3",
  "audio/webm",
  "audio/flac",
  "audio/aac",
  "audio/m4a",
  "audio/x-m4a",
  "audio/mp4",
  "audio/3gpp",
];

const AV_MEDIA_ATTACHMENTS = {
  ...CONFIGURATION.media_attachments,
  supported_mime_types: [...CONFIGURATION.media_attachments.supported_mime_types, ...AV_MIME_TYPES],
  video_size_limit: AV_UPLOAD_LIMIT,
  video_frame_rate_limit: 120,
  video_matrix_limit: 8294400,
};

// The configuration the instance endpoints present: today's, or with the uploads' advertisement while they are active.
function configuration(avUploads: boolean): typeof CONFIGURATION {
  return avUploads ? { ...CONFIGURATION, media_attachments: AV_MEDIA_ATTACHMENTS } : CONFIGURATION;
}

function placed<T extends { domain: string | null }>(
  c: ApiContext,
  info: T,
): { info: T; domain: string; origin: string } {
  const url = new URL(c.req.url);
  // Before /setup fixes the domain, the request's host stands in.
  return { info, domain: info.domain ?? url.host, origin: url.origin };
}

export const instanceV1: ApiHandler = async (c, deps) => {
  const { info, domain, origin } = placed(
    c,
    await storeCall(c, deps, (s, b) =>
      s.instanceInfo(b, { now: deps.now(), present: present(c), activation: avUploadActivation(c.env, deps) }),
    ),
  );
  return c.json({
    uri: domain,
    title: info.title ?? domain,
    short_description: info.description ?? "",
    description: info.description ?? "",
    email: info.contactEmail ?? "",
    version: MASTODON_VERSION,
    urls: { streaming_api: `wss://${domain}` },
    stats: { user_count: info.userCount, status_count: info.statusCount, domain_count: info.domainCount },
    thumbnail: `${origin}${DEFAULT_THUMBNAIL}`,
    languages: UI_LANGUAGES,
    registrations: false,
    approval_required: false,
    invites_enabled: false,
    configuration: configuration(info.avUploads),
    contact_account: info.contactAccount,
    rules: info.rules,
  });
};

export const instanceV2: ApiHandler = async (c, deps) => {
  const { info, domain, origin } = placed(
    c,
    await storeCall(c, deps, (s, b) =>
      s.instanceUsage(b, { now: deps.now(), present: present(c), activation: avUploadActivation(c.env, deps) }),
    ),
  );
  const shared = configuration(info.avUploads);
  return c.json({
    domain,
    title: info.title ?? domain,
    version: MASTODON_VERSION,
    source_url: SOURCE_URL,
    description: info.description ?? "",
    usage: { users: { active_month: info.activeMonth } },
    thumbnail: { url: `${origin}${DEFAULT_THUMBNAIL}`, description: DEFAULT_THUMBNAIL_DESCRIPTION },
    languages: UI_LANGUAGES,
    icon: INSTANCE_ICONS.map(({ path, size }) => ({ src: `${origin}${path}`, size })),
    configuration: {
      // The about page is /about, the documents' pages /privacy-policy and /terms-of-service (app/web.tsx), each
      // named only while its document is available (Mastodon always names its privacy policy, served from a template
      // when none is set). No status page.
      urls: {
        streaming: `wss://${domain}`,
        status: null,
        about: `https://${domain}/about`,
        privacy_policy: info.privacyPolicy ? `https://${domain}/privacy-policy` : null,
        terms_of_service: info.termsOfService ? `https://${domain}/terms-of-service` : null,
      },
      vapid: { public_key: vapidKey(c.env) },
      ...shared,
      // REST::InstanceSerializer's account limits, in its order, from the constants that enforce them: the profile's
      // in code points (accountChanges in mastodon/accounts.ts, as Mastodon's `length`; the note as
      // NoteLengthValidator counts it), the featured hashtags' and the pins' in rows. Mastodon's v1 serializer has none
      // of them.
      accounts: {
        max_display_name_length: MAX_DISPLAY_NAME,
        max_note_length: MAX_NOTE,
        max_avatar_description_length: PROFILE_DESCRIPTION_LIMIT,
        max_header_description_length: PROFILE_DESCRIPTION_LIMIT,
        max_featured_tags: MAX_FEATURED_TAGS,
        max_pinned_statuses: PIN_LIMIT,
        max_profile_fields: MAX_FIELDS,
        profile_field_name_limit: MAX_FIELD_NAME,
        profile_field_value_limit: MAX_FIELD_VALUE,
      },
      media_attachments: {
        ...shared.media_attachments,
        description_limit: MAX_MEDIA_DESCRIPTION_LENGTH,
      },
      translation: { enabled: false },
      // Who may read the public, hashtag and link timelines: anyone, as Kopje serves them without a token.
      timelines_access: {
        live_feeds: { local: "public", remote: "public" },
        hashtag_feeds: { local: "public", remote: "public" },
        trending_link_feeds: { local: "public", remote: "public" },
      },
      limited_federation: false,
      // The limits a local collection is held to (domain/collections.ts); v2 only, as Mastodon's v1 serializer has none.
      collections: {
        max_items: COLLECTION_MAX_ITEMS,
        max_name_length: COLLECTION_NAME_LENGTH.local,
        max_description_length: COLLECTION_DESCRIPTION_LENGTH.local,
      },
    },
    registrations: {
      enabled: false,
      approval_required: false,
      reason_required: false,
      message: null,
      min_age: null,
      url: null,
      // No sign-up through an app's authorization (MD-1); Mastodon's is a constant true.
      oauth: false,
    },
    api_versions: API_VERSIONS,
    // REST::InstanceSerializer#wrapstodon: the current campaign's year, null outside it or with the switch off.
    wrapstodon: info.wrapstodon,
    contact: { email: info.contactEmail ?? "", account: info.contactAccount },
    rules: info.rules,
  });
};

// GET /api/v1/custom_emojis: the enabled local emoji shown in the picker (domain/local-emojis.ts customEmojis), to
// anyone, as Mastodon's CustomEmojisController#index.
export const customEmojis: ApiHandler = async (c, deps) => {
  const credential = optionalTokenCredential(c, deps);
  return c.json(judged(c, await storeCall(c, deps, (s, b) => s.customEmojis(b, { credential }))).value);
};

// The rest of /api/v1/instance/*, the endpoints clients read at startup and on an instance's about page.

export const rules: ApiHandler = async (c, deps) => c.json(await storeCall(c, deps, (s, b) => s.instanceRules(b)));

export const peers: ApiHandler = async (c, deps) => c.json(await storeCall(c, deps, (s, b) => s.instancePeers(b)));

// GET /api/v1/peers/search, as Mastodon's Api::V1::Peers::SearchController#index with the peers API on (its default):
// null for a blank q (railsBlank; @domains is never set), else the peers whose domain starts with q as
// TagManager#normalize_domain reads it (stripped as Ruby strips, a host, lowercased and IDNA-encoded), and [] for a q
// that is no host (Addressable::URI::InvalidURIError).
export const searchPeers: ApiHandler = async (c, deps) => {
  // Rails' params[:q]: the last value the query gives.
  const q = c.req.queries("q")?.at(-1);
  if (q === undefined || railsBlank(q)) {
    return c.json(null);
  }
  const prefix = normalizeDomain(rubyStrip(q));
  return c.json(prefix === null ? [] : await storeCall(c, deps, (s, b) => s.searchPeers(b, { prefix })));
};

function normalizeDomain(value: string): string | null {
  const host = value.replace(/\/$/, "");
  if (host === "") {
    return "";
  }
  if (/[\s/?#@:\\]/.test(host)) {
    return null;
  }
  const hostname = URL.parse(`https://${host}/`)?.hostname;
  if (hostname === undefined) {
    return null;
  }
  // Addressable keeps a host of numbers as written where WHATWG reads it as an IPv4 address (123 as 0.0.0.123), and
  // drops a trailing dot.
  const written = /^\d+(\.\d+){3}$/.test(hostname) && hostname !== host ? host.toLowerCase() : hostname;
  return written.replace(/\.$/, "");
}

// GET /api/v1/instance/extended_description, as Mastodon's REST::ExtendedDescriptionSerializer: the stored HTML
// sanitized, with its stamp (null for a converted one until it is edited), or Mastodon's answer when none is set.
export const extendedDescription: ApiHandler = async (c, deps) => {
  const document = await storeCall(c, deps, (s, b) => s.instanceDocument(b, { name: "extended_description" }));
  return c.json({ updated_at: document?.updatedAt ?? null, content: document?.text ?? "" });
};

// GET /api/v1/instance/privacy_policy, as Mastodon's REST::PrivacyPolicySerializer. None set answers Mastodon's
// not_found (app/controllers/api/base_controller.rb:100-102) instead of its built-in template, which describes
// Mastodon's data handling and is not true of Kopje. updated_at is null for a converted policy until it is edited.
export const privacyPolicy: ApiHandler = async (c, deps) => {
  const document = await storeCall(c, deps, (s, b) => s.instanceDocument(b, { name: "privacy_policy" }));
  return document === null
    ? mastodonError(404, "Not Found")
    : c.json({ updated_at: document.updatedAt, content: document.text });
};

// GET /api/v1/instance/terms_of_service and /:date, as Mastodon's TermsOfServicesController#set_terms_of_service with
// one current version: none answers not_found ("Not Found"), and a /:date other than the stored date, spelled exactly
// (Rails would also cast 2026-1-5), answers RecordNotFound ("Record not found"). effective is the date strictly before
// today (UTC), as effective_date&.past?; a future date is still the current version (TermsOfService.current's
// upcoming.first). Kopje keeps no earlier versions, so succeeded_by is null.
export const termsOfService: ApiHandler = async (c, deps) => {
  const date = c.req.param("date");
  const document = await storeCall(c, deps, (s, b) => s.instanceDocument(b, { name: "terms_of_service" }));
  if (document?.effectiveDate == null || (date !== undefined && date !== document.effectiveDate)) {
    return mastodonError(404, date === undefined ? "Not Found" : "Record not found");
  }
  const today = new Date(deps.now()).toISOString().slice(0, 10);
  return c.json({
    effective_date: document.effectiveDate,
    effective: document.effectiveDate < today,
    content: document.text,
    succeeded_by: null,
  });
};

// GET /api/v1/instance/domain_blocks (domain/instance-domain-blocks.ts publicDomainBlocks): a suspended user's token
// is answered 403 whatever the settings; a list the settings hide answers Mastodon's head 404 (an empty body).
export const domainBlocks: ApiHandler = async (c, deps) => {
  const credential = optionalTokenCredential(c, deps);
  const blocks = authorized(await storeCall(c, deps, (s, b) => s.publicDomainBlocks(b, { credential })));
  return blocks === null ? new Response(null, { status: 404 }) : c.json(blocks);
};

// GET /api/v1/instance/activity (Api::V1::Instances::ActivityController, domain/instance-activity.ts): the 12 weeks,
// the same for every caller; with activity_api_enabled off, Mastodon's head 404 (require_enabled_api!).
export const activity: ApiHandler = async (c, deps) => {
  const credential = optionalTokenCredential(c, deps);
  const body = judged(
    c,
    await storeCall(c, deps, (s, b) => s.instanceActivity(b, { now: deps.now(), credential })),
  ).value;
  return body === null
    ? new Response(null, { status: 404 })
    : c.body(body, 200, { "content-type": "application/json" });
};

// GET /api/v1/instance/translation_languages: {} when no translation service is configured, as Mastodon's
// Api::V1::Instances::TranslationLanguagesController#set_languages leaves it. Kopje has none.
export const translationLanguages: ApiHandler = (c) => Promise.resolve(c.json({}));

export const languages: ApiHandler = (c) => Promise.resolve(c.json(LANGUAGES));

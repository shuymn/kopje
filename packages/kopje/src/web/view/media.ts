import type { MediaAttachment, MediaSize } from "../../mastodon/types";
import { VIDEO_POSTER } from "../../platform/brand-assets";
import { httpUrl } from "../../platform/http-url";
import { type Link, linkTo } from "./link";

// A media attachment as the pages show it (http(s) URLs only). Any other stored type is `unknown`, shown as a link,
// and the type itself is never written. A preview equal to the url is none. An attachment withheld by a domain block's
// reject_media is a link to its http(s) remote_url, so the browser loads none of its files.
type MediaKind = "image" | "video" | "gifv" | "audio" | "unknown";

export type MediaView = {
  kind: MediaKind;
  full: string;
  link: Link | null;
  preview: string | null;
  alt: string;
  width?: number;
  height?: number;
};

const KINDS: readonly string[] = ["image", "video", "gifv", "audio"] satisfies MediaKind[];

function resolvePreview(media: MediaAttachment, domain: string, full: string): string | null {
  const previewUrl = httpUrl(media.preview_url);
  if (previewUrl === null || (previewUrl.host === domain && previewUrl.pathname === VIDEO_POSTER)) {
    return null;
  }
  return previewUrl.href === full ? null : previewUrl.href;
}

// meta.small may be a custom thumbnail's, so a video or gifv with one is sized by its original.
function resolveSize(media: MediaAttachment): Pick<MediaSize, "width" | "height"> | undefined {
  const small = media.meta?.small;
  const original = media.meta?.original;
  if (
    small !== undefined &&
    (media.type === "video" || media.type === "gifv") &&
    typeof original?.width === "number" &&
    typeof original.height === "number"
  ) {
    return { width: original.width, height: original.height };
  }
  return small;
}

export function mediaView(media: MediaAttachment, domain: string): MediaView | null {
  const withheld = media.withheld === true;
  const full = httpUrl(withheld ? media.remote_url : media.url)?.href;
  if (full === undefined) {
    return null;
  }
  const rawAlt = media.description ?? "";
  const alt = rawAlt.trim() === "" ? "" : rawAlt;
  const link = linkTo(full, domain);
  if (withheld) {
    return { kind: "unknown", full, link, preview: null, alt };
  }
  const size = resolveSize(media);
  return {
    kind: KINDS.includes(media.type) ? (media.type as MediaKind) : "unknown",
    full,
    link,
    preview: resolvePreview(media, domain, full),
    alt,
    ...(size === undefined ? {} : { width: size.width, height: size.height }),
  };
}

export function shownImage(media: MediaView): string | null {
  switch (media.kind) {
    case "image":
      return media.preview ?? media.full;
    case "video":
    case "gifv":
      return media.preview;
    default:
      return null;
  }
}

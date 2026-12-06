import type { MediaAttachment } from "../../domain/status-presenter";
import { VIDEO_POSTER } from "../../platform/brand-assets";
import { httpUrl } from "../../platform/http-url";
import { type Link, linkTo } from "./link";

// A media attachment as the pages show it (HTML-3: http(s) URLs only). Any other stored type is `unknown`, shown as a
// link, and the type itself is never written. A preview equal to the url is none, since the presenter stands an unknown
// file's url in for a missing preview. An attachment withheld by a domain block's reject_media is a link to its http(s)
// remote_url, so the browser loads none of its files and nothing under /media_proxy/.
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

export function mediaView(media: MediaAttachment, domain: string): MediaView | null {
  const withheld = media.withheld === true;
  const full = httpUrl(withheld ? media.remote_url : media.url)?.href;
  if (full === undefined) {
    return null;
  }
  const alt = (media.description ?? "").trim() === "" ? "" : (media.description ?? "");
  const link = linkTo(full, domain);
  if (withheld) {
    return { kind: "unknown", full, link, preview: null, alt };
  }
  const previewUrl = httpUrl(media.preview_url);
  const preview =
    previewUrl === null || (previewUrl.host === domain && previewUrl.pathname === VIDEO_POSTER)
      ? undefined
      : previewUrl.href;
  // meta.small may be a custom thumbnail's, so a video or gifv with one is sized by its original.
  const small = media.meta?.small;
  const original = media.meta?.original;
  const size =
    small !== undefined &&
    (media.type === "video" || media.type === "gifv") &&
    typeof original?.width === "number" &&
    typeof original.height === "number"
      ? { width: original.width, height: original.height }
      : small;
  return {
    kind: KINDS.includes(media.type) ? (media.type as MediaKind) : "unknown",
    full,
    link,
    preview: preview === undefined || preview === full ? null : preview,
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

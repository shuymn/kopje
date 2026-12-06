import type { PageHistory } from "../../domain/web-pages/status";
import { type SafeHtml, sanitizedWithEmoji } from "../safe-html";
import { type EmojiAllowance, emojiFields, type Inline } from "./emoji";
import { type MediaView, mediaView } from "./media";

// Pure: the read decided which versions fit (domain/web-pages/status.ts).

type VersionLabel = "current" | "edited" | "original";

// No `lang`: a version records no language.
export type VersionView = {
  label: VersionLabel;
  at: string;
  cw: Inline[];
  html: SafeHtml;
  media: MediaView[];
  sensitive: boolean;
  choices: Inline[][] | null;
};

export type HistoryView = { versions: VersionView[]; leftOut: number };

// Charged to the page's allowance in document order; content is sanitized at the sink (HTML-1).
export function historyView(history: PageHistory, domain: string, allowance: EmojiAllowance): HistoryView {
  const last = history.versions.length - 1;
  return {
    versions: history.versions.map((version, index) => {
      const field = emojiFields(version.emojis, allowance);
      const cw = version.spoiler_text === "" ? [] : field().text(version.spoiler_text);
      const html = sanitizedWithEmoji(version.content, field());
      return {
        label: index === 0 ? "current" : index === last && history.leftOut === 0 ? "original" : "edited",
        at: version.created_at,
        cw,
        html,
        media: version.media_attachments.flatMap((media) => mediaView(media, domain) ?? []),
        sensitive: version.sensitive,
        choices: version.poll === null ? null : version.poll.options.map(({ title }) => field().text(title)),
      };
    }),
    leftOut: history.leftOut,
  };
}

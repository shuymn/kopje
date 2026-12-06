import type { FC } from "hono/jsx";

import { useUi } from "../ui";
import type { HistoryView, VersionView } from "../view/history";
import { DateTime, Rich } from "./basics";
import { Dialog } from "./dialog";
import { ContentWarning, MediaGrid, PollOptions } from "./post";

// A version records no language (lang=""). Bounded by its read and in a closed dialog, so it has no content-visibility.

export const HISTORY_DIALOG = "history";

const Version: FC<{ version: VersionView }> = ({ version }) => {
  const { m, f } = useUi();
  const content = (
    <>
      <Rich class="body" html={version.html} lang="" />
      <MediaGrid items={version.media} sensitive={version.sensitive} lcp={false} playback lang="" />
      {version.choices === null ? null : (
        <PollOptions options={version.choices.map((title) => ({ title, share: null }))} lang="" />
      )}
    </>
  );
  return (
    <li class="stack">
      <p class="meta">
        <strong>{m.history[version.label]}</strong>
        <span>
          {/* The full form: this dialog is a version's detail view, as the status page is its post's. */}
          <DateTime iso={version.at} text={f.instant(version.at)} local="full" />
        </span>
      </p>
      {version.cw.length === 0 ? (
        content
      ) : (
        <ContentWarning text={version.cw} lang="">
          {content}
        </ContentWarning>
      )}
    </li>
  );
};

export const HistoryList: FC<{ history: HistoryView }> = ({ history }) => {
  const { m } = useUi();
  return (
    <>
      {history.versions.length === 0 ? null : (
        <ol class="feed versions" role="list">
          {history.versions.map((version) => (
            <Version version={version} />
          ))}
        </ol>
      )}
      {history.leftOut === 0 ? null : <p class="muted">{m.history.olderVersionsLeftOut(history.leftOut)}</p>}
    </>
  );
};

export const HistoryDialog: FC<{ history: HistoryView }> = ({ history }) => {
  const { m } = useUi();
  return (
    <Dialog id={HISTORY_DIALOG} title={m.history.title} focus="heading">
      <HistoryList history={history} />
    </Dialog>
  );
};

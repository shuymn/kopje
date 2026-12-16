import { type Child, type FC, useContext } from "hono/jsx";

import type { Messages } from "../messages";
import { useUi } from "../ui";
import { interactPath, type RemoteTarget } from "../view/remote";
import { Card, FieldError } from "./basics";
import { ActionsMenu, Dialog, DialogOpener } from "./dialog";
import { Icon } from "./icon";
import { ScriptContext } from "./layout";
import { InlineText } from "./post";

// Following and interacting from another server: the profile's and the status's dialogs and the handoff pages share one
// body, a GET form naming the viewer's server and the address to search for there.

export const FOLLOW_DIALOG = "follow";
export const INTERACT_DIALOG = "interact";
export const EMBED_DIALOG = "embed";

// Its copy button only on a page that loads the client script (ScriptContext), rendered hidden with its slot reserved
// so nothing moves when the script shows it; elsewhere the value is copied by hand, with no space kept for it.
export const CopyField: FC<{ value: string; label: string; hint: string; copyLabel: string; oneLine?: boolean }> = ({
  value,
  label,
  hint,
  copyLabel,
  oneLine = false,
}) => {
  const { m } = useUi();
  const shown = <span class={oneLine ? "mono oneline" : "mono"}>{value}</span>;
  if (!useContext(ScriptContext)) {
    return (
      <div class="copyfield">
        <p class="flabel">{label}</p>
        <div class="copy">{shown}</div>
        <p class="hint">{hint}</p>
      </div>
    );
  }
  return (
    <div class="copyfield">
      <p class="flabel">{label}</p>
      <div class="copy">
        {shown}
        <span class="slot">
          {/* One icon a state (the bundle's data-state): copy, then a check for a moment, or an alert. */}
          <button
            type="button"
            class="btn quiet icon"
            hidden
            aria-label={copyLabel}
            data-copy={value}
            data-copied={m.copy.copied}
            data-failed={m.copy.failed}
          >
            <span class="idle">
              <Icon name="copy" size={18} decorative />
            </span>
            <span class="copied">
              <Icon name="check" size={18} decorative />
            </span>
            <span class="failed">
              <Icon name="alert" size={18} decorative />
            </span>
          </button>
        </span>
      </div>
      {/* The result for assistive technology, and the failure's note over the hint, so nothing moves. */}
      <p class="vh" role="status" />
      <div class="note">
        <p class="hint">{hint}</p>
        <p class="hint copy-failed" aria-hidden="true">
          {m.copy.failed}
        </p>
      </div>
    </div>
  );
};

// A refused server is said with the same bytes whatever was given, so nothing given is shown again.
const RemoteForm: FC<{ action: string; field: string; autofocus: boolean; problem?: boolean | undefined }> = ({
  action,
  field,
  autofocus,
  problem = false,
}) => {
  const { m } = useUi();
  const hint = `${field}-hint`;
  const refusal = `${field}-problem`;
  return (
    <form method="get" action={action}>
      <div class="field">
        <label>
          {m.remote.server}
          <input
            type="text"
            name="server"
            required
            inputmode="url"
            autocapitalize="none"
            spellcheck={false}
            autofocus={autofocus ? true : undefined}
            aria-invalid={problem ? "true" : undefined}
            aria-describedby={problem ? refusal : hint}
          />
        </label>
        {problem ? (
          <FieldError id={refusal}>{m.remote.invalidServer}</FieldError>
        ) : (
          <p class="hint" id={hint}>
            {m.remote.serverHint}
          </p>
        )}
      </div>
      <button type="submit" class="btn primary">
        {m.remote.go}
      </button>
    </form>
  );
};

export const SearchField: FC<{ target: RemoteTarget; hint?: string }> = ({ target, hint }) => {
  const { m } = useUi();
  const account = target.kind === "account";
  return (
    <CopyField
      value={target.search}
      label={account ? m.remote.handle : m.remote.postUrl}
      hint={hint ?? (account ? m.remote.searchHandle : m.remote.searchUrl)}
      copyLabel={account ? m.copy.copyHandle : m.copy.copyUrl}
    />
  );
};

export function remoteTitle(target: RemoteTarget, m: Messages): { title: string; heading: Child; prompt: string } {
  return target.name === null
    ? { title: m.remote.openTitle, heading: m.remote.openTitle, prompt: m.remote.openPrompt }
    : {
        title: m.remote.followTitle(target.name.text),
        heading: m.remote.followHeading(<InlineText text={target.name.inline} />),
        prompt: m.remote.followPrompt,
      };
}

export const RemoteChoice: FC<{ target: RemoteTarget; field: string; autofocus: boolean; problem?: boolean }> = ({
  target,
  field,
  autofocus,
  problem,
}) => {
  const { m } = useUi();
  return (
    <>
      <p>{remoteTitle(target, m).prompt}</p>
      <RemoteForm action={interactPath(target.path)} field={field} autofocus={autofocus} problem={problem} />
      <p class="or">{m.remote.or}</p>
      <SearchField target={target} />
    </>
  );
};

// An outside click closes it, as it closes every dialog.
export const RemoteDialog: FC<{ id: string; target: RemoteTarget }> = ({ id, target }) => {
  const { m } = useUi();
  return (
    <Dialog id={id} title={remoteTitle(target, m).heading} focus="content">
      <RemoteChoice target={target} field={`${id}-server`} autofocus />
    </Dialog>
  );
};

// The oEmbed html as Mastodon's web client offers it; nothing is typed in it, so focus goes to its heading.
export const EmbedDialog: FC<{ code: string }> = ({ code }) => {
  const { m } = useUi();
  return (
    <Dialog id={EMBED_DIALOG} title={m.embed.title} focus="heading">
      <CopyField value={code} label={m.embed.code} hint={m.embed.prompt} copyLabel={m.copy.copyCode} oneLine />
    </Dialog>
  );
};

export const Panel: FC<{ title: Child; oneLine?: boolean; children?: Child }> = ({
  title,
  oneLine = false,
  children,
}) => (
  <>
    {oneLine ? <h1 class="oneline">{title}</h1> : <h1>{title}</h1>}
    <Card as="section" class="pad">
      {children}
    </Card>
  </>
);

export const StatusActionsMenu: FC<{ remote: RemoteTarget | null }> = ({ remote }) => {
  const { m } = useUi();
  return (
    <ActionsMenu id="actions">
      {remote === null ? null : (
        <DialogOpener dialog={INTERACT_DIALOG} class="btn quiet">
          <Icon name="ext" size={18} decorative />
          {m.remote.openOnYourServer}
        </DialogOpener>
      )}
      <DialogOpener dialog={EMBED_DIALOG} class="btn quiet">
        <Icon name="code" size={18} decorative />
        {m.embed.embed}
      </DialogOpener>
    </ActionsMenu>
  );
};

import type { Child, FC } from "hono/jsx";

import { useUi } from "../ui";
import { Icon } from "./icon";

// Dialogs with no script (invoker commands; no fallback for older browsers, docs/web-pages.md). hono/jsx passes
// `command`, `commandfor` and `closedby` through untyped, so these components are where their values are typed.

export const DialogOpener: FC<{ dialog: string; class?: string; children?: Child }> = ({
  dialog,
  class: className,
  children,
}) => (
  <button type="button" class={className} command="show-modal" commandfor={dialog}>
    {children}
  </button>
);

// 'heading' focuses the heading row, so the dialog is announced by its name and no control is chosen for the reader.
// Every dialog also closes on an outside click (closedby="any"; docs/web-pages.md).
export const Dialog: FC<{
  id: string;
  title: Child;
  focus: "heading" | "content";
  children?: Child;
}> = ({ id, title, focus, children }) => {
  const { m } = useUi();
  const heading = `${id}-title`;
  return (
    <dialog id={id} class="card" aria-labelledby={heading} closedby="any">
      <div
        class="dhead"
        tabindex={focus === "heading" ? -1 : undefined}
        autofocus={focus === "heading" ? true : undefined}
      >
        <h2 id={heading}>{title}</h2>
        <button type="button" class="btn quiet icon" command="close" commandfor={id}>
          <Icon name="x" size={18} label={m.a11y.close} />
        </button>
      </div>
      {children}
    </dialog>
  );
};

// A group of buttons, not an ARIA menu. Its items are hidden once their dialog opens, so the client script returns
// focus to the trigger when the dialog closes (src/client/dialogs.ts).
export const ActionsMenu: FC<{ id: string; children?: Child }> = ({ id, children }) => {
  const { m } = useUi();
  return (
    <>
      <button type="button" class="btn quiet icon" command="toggle-popover" commandfor={id}>
        {/* The counts row's icon size (16, beside --t1 text). */}
        <Icon name="share" size={16} label={m.post.share} />
      </button>
      <div id={id} popover="auto" class="menu card">
        {children}
      </div>
    </>
  );
};

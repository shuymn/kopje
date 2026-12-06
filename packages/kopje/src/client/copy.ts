// The copy control, rendered hidden by the server with its texts in data-*. It holds no UI text, fetches nothing and
// writes only textContent and attributes, so Trusted Types needs no policy (WEB-2). Without the Clipboard API (not a
// secure context) the controls stay hidden.

export type Clip = { writeText(text: string): Promise<void> };

export const COPIED_MS = 2000;

const STATE = "data-state";

export function enableCopy(
  root: ParentNode,
  clipboard: Clip | undefined,
  later: (run: () => void, ms: number) => void = (run, ms) => void setTimeout(run, ms),
): void {
  if (clipboard === undefined) {
    return;
  }
  for (const button of root.querySelectorAll<HTMLButtonElement>(".copyfield button[data-copy]")) {
    const status = button.closest(".copyfield")?.querySelector('[role="status"]');
    if (status === null || status === undefined) {
      continue;
    }
    button.hidden = false;
    // Each reset starts a new generation, so a late result never shows after a close or over a newer click.
    let generation = 0;
    const reset = () => {
      generation++;
      button.removeAttribute(STATE);
      status.textContent = "";
    };
    button.closest("dialog")?.addEventListener("close", reset);
    button.addEventListener("click", () => {
      // Emptied first, so the same result is announced again on the next click.
      reset();
      const current = generation;
      const show = (state: "copied" | "failed") => {
        if (current !== generation) {
          return false;
        }
        button.setAttribute(STATE, state);
        status.textContent = button.getAttribute(`data-${state}`);
        return true;
      };
      clipboard.writeText(button.getAttribute("data-copy") ?? "").then(
        () => {
          if (show("copied")) {
            later(() => {
              if (current === generation) {
                button.removeAttribute(STATE);
              }
            }, COPIED_MS);
          }
        },
        () => void show("failed"),
      );
    });
  }
}

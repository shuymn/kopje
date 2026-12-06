// The browser returns focus to a dialog's opener when it closes, but an opener in a post's actions menu is hidden by
// then, so focus would fall to the body: this focuses the button that toggles the popover instead. No HTML sink
// (WEB-2).

// The parts of a CommandEvent (invoker commands) this reads; the DOM types may not have it yet.
type Command = Event & { command?: string; source?: Element | null };

export function returnFocus(root: Document): void {
  for (const dialog of root.querySelectorAll("dialog")) {
    let opener: Element | null | undefined;
    dialog.addEventListener("command", (event: Command) => {
      if (event.command === "show-modal") {
        opener = event.source;
      }
    });
    dialog.addEventListener("close", () => {
      const menu = opener?.closest("[popover]");
      if (menu === null || menu === undefined || menu.matches(":popover-open")) {
        return;
      }
      for (const trigger of root.querySelectorAll<HTMLElement>('[command="toggle-popover"]')) {
        if (trigger.getAttribute("commandfor") === menu.id) {
          trigger.focus();
        }
      }
    });
  }
}

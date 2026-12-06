// Shows each server-rendered <time data-local> UTC instant again in the viewer's zone, compacted by its distance from
// now (the shapes: DateTime in src/web/components/basics.tsx). The full form stays reachable through a visually hidden
// span, title and the post's page; only textContent and title are written (Trusted Types, no policy).

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;

export const LOCAL_TIME: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZoneName: "short",
};

const NEAR_MS = 24 * 60 * 60 * 1000;

export function rewriteLocalTimes(root: ParentNode, now: number, timeZone?: string): void {
  const shape = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en", { ...options, timeZone });
  const clock: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hourCycle: "h23" };
  const full = shape(LOCAL_TIME);
  const time = shape(clock);
  const dayTime = shape({ month: "short", day: "numeric", ...clock });
  const day = shape({ month: "short", day: "numeric" });
  const date = shape({ year: "numeric", month: "short", day: "numeric" });
  const dateTime = shape({ year: "numeric", month: "short", day: "numeric", ...clock });
  const year = (at: number) => date.formatToParts(at).find((part) => part.type === "year")?.value;
  const today = date.format(now);
  const thisYear = year(now);
  for (const element of root.querySelectorAll("time[data-local]")) {
    const iso = element.getAttribute("datetime");
    const at = iso !== null && INSTANT.test(iso) ? Date.parse(iso) : Number.NaN;
    if (Number.isNaN(at)) {
      continue;
    }
    const mode = element.getAttribute("data-local");
    const deadline = mode === "deadline";
    const near = Math.abs(at - now) <= NEAR_MS;
    let shown: Intl.DateTimeFormat;
    if (mode === "full") {
      shown = full;
    } else if (near && date.format(at) === today) {
      shown = time;
    } else if (near) {
      shown = dayTime;
    } else if (year(at) === thisYear) {
      shown = deadline ? dayTime : day;
    } else {
      shown = deadline ? dateTime : date;
    }
    const whole = full.format(at);
    if (shown === full) {
      element.textContent = whole;
    } else {
      // The compact text is for the eye; assistive technology reads the full form beside it, which a selection
      // leaves out (time > .vh in src/web/kopje.css).
      const visible = element.ownerDocument.createElement("span");
      visible.setAttribute("aria-hidden", "true");
      visible.textContent = shown.format(at);
      const spoken = element.ownerDocument.createElement("span");
      spoken.setAttribute("class", "vh");
      spoken.textContent = whole;
      element.replaceChildren(visible, spoken);
    }
    element.setAttribute("title", whole);
  }
}

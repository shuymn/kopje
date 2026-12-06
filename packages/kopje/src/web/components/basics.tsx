import { type Child, type FC, jsx, useContext } from "hono/jsx";

import type { IconName } from "../icons";
import type { SafeHtml } from "../safe-html";
import { useUi } from "../ui";
import type { Link } from "../view/link";
import { Icon } from "./icon";
import { L1Context } from "./layout";

// Stored HTML, sanitized at its sink (SafeHtml, HTML-1), with the content's language when known: the one element that
// writes HTML unescaped (test-node/raw-html.test.ts). `as`: a profile field's value is its list's dd.
export const Rich: FC<{ html: SafeHtml; as?: "div" | "dd"; class?: string; lang?: string }> = ({
  html,
  as = "div",
  class: className,
  lang,
}) => jsx(as, { class: className, lang, dangerouslySetInnerHTML: { __html: html.html } });

// data-local only on a page that loads the L1 bundle (L1Context), since nothing else rewrites it; a calendar date never
// carries it.
export const DateTime: FC<{ iso: string; text: string; local: boolean | "full" | "deadline" }> = ({
  iso,
  text,
  local,
}) => {
  const l1 = useContext(L1Context);
  return (
    <time datetime={iso} data-local={!l1 || local === false ? undefined : local === true ? "" : local}>
      {text}
    </time>
  );
};

export const VisuallyHidden: FC<{ children?: Child }> = ({ children }) => <span class="vh">{children}</span>;

// A textarea showing `value` as it is: the HTML parser drops a newline right after the start tag, so the content
// starts with one for it to drop, and a value that starts with a newline keeps it. What a browser submits from it reads
// back through textareaText (textarea.ts).
export const TextArea: FC<{ name: string; rows: number; maxlength: number; describedBy?: string; value: string }> = ({
  name,
  rows,
  maxlength,
  describedBy,
  value,
}) => (
  <textarea name={name} rows={rows} maxlength={maxlength} aria-describedby={describedBy}>
    {`\n${value}`}
  </textarea>
);

export const Card: FC<{
  as?: "section" | "article" | "div" | "ol" | "dl";
  class?: string;
  role?: "list";
  children?: Child;
}> = ({ as = "div", class: className, role, children }) =>
  jsx(as, { class: className === undefined ? "card" : `card ${className}`, role }, children);

// A link on another host says where it goes, in hidden text naming that server.
export const LinkTo: FC<{ link: Link; class?: string; children?: Child }> = ({ link, class: className, children }) => {
  const { m } = useUi();
  return link.external ? (
    <a class={className} href={link.href} rel="nofollow noopener">
      {children}
      <span class="vh">{` ${m.a11y.openOn(link.host)}`}</span>
    </a>
  ) : (
    <a class={className} href={link.href}>
      {children}
    </a>
  );
};

export const BackLink: FC<{ href: string; label: string }> = ({ href, label }) => (
  <a class="quiet-link" href={href}>
    <Icon name="back" size={16} decorative />
    {label}
  </a>
);

type ButtonVariant = "primary" | "default" | "quiet";

type ButtonIcon = { name: IconName; end?: boolean };

const withIcon = (icon: ButtonIcon | undefined, children: Child) => {
  const svg = icon === undefined ? null : <Icon name={icon.name} size={18} decorative />;
  return icon?.end === true ? (
    <>
      {children}
      {svg}
    </>
  ) : (
    <>
      {svg}
      {children}
    </>
  );
};

export const LinkButton: FC<{
  href: string;
  variant?: ButtonVariant;
  icon?: ButtonIcon;
  label?: string;
  rel?: "prev" | "next";
  children?: Child;
}> = ({ href, variant = "default", icon, label, rel, children }) => (
  <a class={variant === "default" ? "btn" : `btn ${variant}`} href={href} aria-label={label} rel={rel}>
    {withIcon(icon, children)}
  </a>
);

export type PagerTexts = { newer: string; older: string; newerShort: string; olderShort: string };

const Pager: FC<{ newer: string | null; older: string | null; texts: PagerTexts }> = ({ newer, older, texts }) => {
  const { m } = useUi();
  const side = (href: string, full: string, short: string, older: boolean) => (
    <LinkButton
      href={href}
      icon={older ? { name: "next", end: true } : { name: "back" }}
      label={full}
      rel={older ? "next" : "prev"}
    >
      <span class="long">{full}</span>
      <span class="short">{short}</span>
    </LinkButton>
  );
  return newer === null && older === null ? null : (
    <nav class="pager" aria-label={m.a11y.pages}>
      {newer === null ? null : side(newer, texts.newer, texts.newerShort, false)}
      {older === null ? null : side(older, texts.older, texts.olderShort, true)}
    </nav>
  );
};

// An empty page that links on shows only its pager; the empty line shows only when no page lies either way.
export const PagedList: FC<{
  empty: boolean;
  emptyText: Child;
  pager: { newer: string | null; older: string | null };
  texts: PagerTexts;
  children?: Child;
}> = ({ empty, emptyText, pager, texts, children }) => (
  <>
    {empty ? pager.newer === null && pager.older === null ? <p class="muted">{emptyText}</p> : null : children}
    <Pager newer={pager.newer} older={pager.older} texts={texts} />
  </>
);

// A form's anti-forgery token (WEB-4); nothing when the viewer has no session to tie it to.
export const Csrf: FC<{ token: string | null }> = ({ token }) =>
  token === null ? null : <input type="hidden" name="csrf" value={token} />;

type TabItem = { href: string; text: string; current: boolean };

// Sections of a page that are pages of their own: a named nav of links, the current one marked aria-current="page",
// never ARIA tab widgets. A page that is none of them marks none.
export const Tabs: FC<{ label: string; items: TabItem[] }> = ({ label, items }) => (
  <nav class="tabs" aria-label={label}>
    {items.map((item) => (
      <a href={item.href} aria-current={item.current ? "page" : undefined}>
        {item.text}
      </a>
    ))}
  </nav>
);

export type AlertStatus = "ok" | "warn" | "fail";

const ALERT_ICONS: Record<AlertStatus, IconName> = { ok: "check", warn: "cw", fail: "alert" };
// Each status's classes, written out, as every class the stylesheet styles is (test-node/stylesheet.test.ts).
const ALERT_CLASS: Record<AlertStatus, string> = { ok: "alert ok", warn: "alert warn", fail: "alert fail" };

// The same box for every status; a field's own error is not an alert but FieldError, under the field.
export const Alert: FC<{ status: AlertStatus; title: Child; children?: Child }> = ({ status, title, children }) => (
  <div class={ALERT_CLASS[status]} role={status === "fail" ? "alert" : "status"}>
    <Icon name={ALERT_ICONS[status]} size={18} decorative />
    <div class="group">
      <p>
        <strong>{title}</strong>
      </p>
      {children === undefined ? null : <div class="hint group">{children}</div>}
    </div>
  </div>
);

// A field's error, directly under it in the fail colour: its control names it by `id` in aria-describedby and is
// aria-invalid.
export const FieldError: FC<{ id: string; children?: Child }> = ({ id, children }) => (
  <p class="error" id={id} role="alert">
    <Icon name="alert" size={16} decorative />
    <span>{children}</span>
  </p>
);

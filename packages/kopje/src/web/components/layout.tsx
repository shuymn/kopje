import { type Child, createContext, type FC, useContext } from "hono/jsx";

import type { Site } from "../../domain/web-pages/site";
import { APPLE_TOUCH_ICON, FAVICON, FAVICON_48, FAVICON_192 } from "../../platform/brand-assets";
import { L1_SCRIPT, STYLESHEET } from "../asset-versions";
import { useUi } from "../ui";
import { Html } from "./html";

// The page frame. `chrome: null` is a page that reads nothing of the site from the Store (the error pages, OAuth and
// /setup).

// Set by the route together with the CSP that names the bundle, so a page has both or neither.
export const L1Context = createContext(false);

// The host a page without the chrome is served on, set from the request without a Store read.
export const HostContext = createContext<string | null>(null);

export function onHost(url: string, page: Child) {
  return <HostContext.Provider value={new URL(url).host}>{page}</HostContext.Provider>;
}

export type Chrome = Site;

type Current = "about";

// 20 px: a disc reads smaller than an 18 px line icon.
const MARK_SIZE = 20;
const SiteMark: FC = () => <img src={FAVICON_48} width={MARK_SIZE} height={MARK_SIZE} alt="" />;

const SiteHeader: FC<{ chrome: Chrome | null; current?: Current | undefined }> = ({ chrome, current }) => {
  const { m } = useUi();
  const host = useContext(HostContext);
  return (
    <header class="bar">
      {chrome === null ? (
        <a class="site quiet-link" href="/">
          <SiteMark />
          <span>{host ?? m.site.product}</span>
        </a>
      ) : (
        <a class="site quiet-link" href="/about" aria-current={current === "about" ? "page" : undefined}>
          <SiteMark />
          <span>{chrome.domain}</span>
        </a>
      )}
    </header>
  );
};

const SiteFooter: FC<{ chrome: Chrome | null; current?: Current | undefined }> = ({ chrome, current }) => {
  const { m } = useUi();
  return (
    <footer class="foot">
      {chrome === null ? null : (
        <>
          <a class="quiet-link" href="/about" aria-current={current === "about" ? "page" : undefined}>
            {m.site.about}
          </a>
          {chrome.documents.termsOfService ? (
            <a class="quiet-link" href="/terms-of-service">
              {m.documents.termsOfService}
            </a>
          ) : null}
          {chrome.documents.privacyPolicy ? (
            <a class="quiet-link" href="/privacy-policy">
              {m.documents.privacyPolicy}
            </a>
          ) : null}
        </>
      )}
      <span>{m.site.poweredBy}</span>
    </footer>
  );
};

export const Layout: FC<{
  title: string;
  head?: Child;
  chrome: Chrome | null;
  current?: Current;
  children?: Child;
}> = ({ title, head, chrome, current, children }) => {
  const { lang, m } = useUi();
  const script = useContext(L1Context);
  return (
    <Html lang={lang}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="light dark" />
        <title>{title}</title>
        <link rel="icon" href={FAVICON} sizes="16x16 32x32 48x48" />
        <link rel="icon" href={FAVICON_192} type="image/png" sizes="192x192" />
        <link rel="apple-touch-icon" href={APPLE_TOUCH_ICON} />
        <link rel="stylesheet" href={STYLESHEET} />
        {script ? <script defer src={L1_SCRIPT} /> : null}
        {head}
      </head>
      <body>
        <a class="skip" href="#content">
          {m.a11y.skipToContent}
        </a>
        <SiteHeader chrome={chrome} current={current} />
        <main id="content" class="col" tabindex={-1}>
          {children}
        </main>
        <SiteFooter chrome={chrome} current={current} />
      </body>
    </Html>
  );
};

// As Mastodon 4.7.5 answers the same URL (docs/web-pages.md, "Robots"; home/index.html.haml:1-3).
export const Robots: FC<{ shell: boolean; paged: boolean }> = ({ shell, paged }) =>
  shell ? <meta name="robots" content="noindex" /> : paged ? <meta name="robots" content="noindex, follow" /> : null;

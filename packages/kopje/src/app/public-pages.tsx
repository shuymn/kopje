import { type Context, type Handler, Hono } from "hono";
import { HTTPException } from "hono/http-exception";

import type { FollowDirection } from "../domain/web-pages/follows";
import { pageCursor } from "../domain/web-pages/paging";
import type { ProfileTab } from "../domain/web-pages/profile";
import { localUsername, type PageAnswer, type Site } from "../domain/web-pages/site";
import type { StatusTabKind } from "../domain/web-pages/status";
import { notSetUp } from "../federation/setup-gate";
import { type ApiDeps, present, storeCall } from "../mastodon/context";
import { embedHtml } from "../mastodon/oembed";
import { collectionPageId } from "../platform/collection-address";
import { serverDomain } from "../platform/domain-name";
import { decidesHost, offDomain } from "../platform/instance-host";
import { PACKAGE_VERSION, SOFTWARE_REPOSITORY } from "../platform/package-version";
import type { StoreStub } from "../platform/store-client";
import { L1Context } from "../web/components/layout";
import { AboutPage } from "../web/pages/about";
import { CollectionPage } from "../web/pages/collection";
import { DocumentPage } from "../web/pages/document";
import { EmbedPage } from "../web/pages/embed";
import { FeaturedPage } from "../web/pages/featured";
import { FollowsPage } from "../web/pages/follows";
import { HandoffFormPage, HandoffPage } from "../web/pages/handoff";
import { ErrorView, MessagePage } from "../web/pages/message";
import { ProfilePage } from "../web/pages/profile";
import { StatusPage } from "../web/pages/status";
import { TagPage } from "../web/pages/tag";
import { STRINGS } from "../web/strings";
import { emojiAllowance } from "../web/view/emoji";
import { accountPreview, accountTarget, statusPreview, statusTarget } from "../web/view/remote";
import { wantsActivityPub } from "./negotiation";
import { embedHeaders, HANDOFF_HEADERS, l1Headers, PUBLIC_HEADERS } from "./web-headers";

// The public pages, as an anonymous viewer sees them (VIS-4, docs/web-pages.md). Each makes one Store call, reads no
// session or cookie, and answers 503 before setup (SETUP-1); a hidden case answers the same bytes as a missing one.

export type PublicDeps = ApiDeps & {
  dispatch: (request: Request, env: Env, ctx: Context["executionCtx"]) => Response | Promise<Response>;
};

type PublicContext = Context<{ Bindings: Env }>;

// The status page's id: an API id, or a legacy id, which moves to the API id.
const STATUS_ID = "(?:[0-9]{1,19}|[0-9a-f-]{36})";

type PageStatus = 200 | 404 | 410;

function publicPage(c: PublicContext, status: PageStatus, body: Parameters<PublicContext["html"]>[0]) {
  return c.html(<>{body}</>, status, PUBLIC_HEADERS);
}

// Only a page that loads the L1 bundle links it and names it in its CSP (L1_SCRIPT); its 404 and 410 stay script-free.
function l1Page(c: PublicContext, domain: string, body: Parameters<PublicContext["html"]>[0]) {
  return c.html(<L1Context.Provider value={true}>{body}</L1Context.Provider>, 200, l1Headers(domain));
}

// A 404 or 410 under a URL Mastodon answers with its web app's shell is `noindex`, as that shell is; any other is
// Mastodon's error page, which sends no robots meta (Robots, mastodonShell).
function notFound(c: PublicContext, site: Site) {
  return publicPage(c, 404, <ErrorView chrome={site} status={404} shell={mastodonShell(c)} />);
}

// Mastodon answers a suspended account's pages with 410 Gone.
function gone(c: PublicContext, site: Site) {
  return publicPage(
    c,
    410,
    <MessagePage
      chrome={site}
      title={STRINGS.errors.goneTitle}
      message={STRINGS.errors.gone}
      shell={mastodonShell(c)}
    />,
  );
}

// WEB-6, by the page read's site facts; before setup the page answers 503.
function onDomain(c: PublicContext, page: PageAnswer<object>): void {
  if (!("site" in page)) {
    return;
  }
  const away = offDomain(c.req.raw, page.site.domain);
  if (away !== null) {
    throw new HTTPException(away.status === 301 ? 301 : 421, { res: away });
  }
}

function withVary(response: Response): Response {
  const copy = new Response(response.body, response);
  copy.headers.append("vary", "Accept");
  return copy;
}

// Mastodon 4.7.5's account and status routes (config/routes.rb:160-177), as Rails matches them.
const MASTODON_ACCOUNT_ROUTES: readonly RegExp[] = [
  "@NAME", // accounts#show
  // accounts#show (featured, collections, with_replies, media), following_accounts#index, follower_accounts#index, and
  // statuses#show for any other segment: `/@username/interact` is a status id there.
  "@NAME/SEGMENT",
  "@NAME/tagged/SEGMENT", // accounts#show
  "@NAME/SEGMENT/embed", // statuses#embed
  "@NAME/wrapstodon/SEGMENT/SEGMENT", // wrapstodon#show
].map(
  (route) => new RegExp(`^/${route.replaceAll("NAME", "[^@/.]+").replaceAll("SEGMENT", "[^/.?]+")}(?:\\.[^/.?]+)?$`),
);

// Whether Mastodon 4.7.5 answers the URL with its web app's shell: a `/@…` path none of its account routes takes
// reaches home#index (config/routes.rb:179). The path is squeezed and loses a trailing `/` first, as Rails' router
// does.
function mastodonShell(c: PublicContext): boolean {
  const path = new URL(c.req.url).pathname.replace(/\/{2,}/g, "/").replace(/(.)\/$/, "$1");
  return /^\/@[^/]/.test(path) && !MASTODON_ACCOUNT_ROUTES.some((route) => route.test(path));
}

export function publicPageRoutes(deps: PublicDeps): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  const pageGet = <P extends string>(path: P, handler: Handler<{ Bindings: Env }, P>) =>
    app.get(path, decidesHost(handler));
  const pageCall = async <F extends (store: StoreStub, build: string) => Promise<PageAnswer<object>>>(
    c: PublicContext,
    call: F,
  ) => {
    const page = await storeCall(c, deps, call);
    onDomain(c, page);
    return page;
  };

  const forward = (c: PublicContext, path: string) =>
    deps.dispatch(new Request(new URL(path, c.req.url), c.req.raw), c.env, c.executionCtx);

  // 302, so a home page can replace it; its relative redirect lands on /about, which decides the host (WEB-6).
  app.get(
    "/",
    decidesHost(
      () => new Response(null, { status: 302, headers: { location: "/about", "cache-control": "public, max-age=60" } }),
    ),
  );

  pageGet("/about", async (c) => {
    const page = await pageCall(c, (s, b) => s.webAbout(b));
    if (page.status === "not_set_up") {
      return notSetUp(c);
    }
    const { about, contact, site } = page;
    return publicPage(
      c,
      200,
      <AboutPage
        title={about.title ?? site.domain}
        site={site}
        description={about.description ?? ""}
        contactEmail={about.contactEmail ?? ""}
        contact={contact}
        software={{ version: PACKAGE_VERSION, repository: SOFTWARE_REPOSITORY }}
        rules={about.rules}
        extendedDescription={about.extendedDescription}
      />,
    );
  });

  // A /:date matches the stored effective date exactly, as GET /api/v1/instance/terms_of_service/:date.
  const documentPage = async (c: PublicContext, name: "privacy_policy" | "terms_of_service", date?: string) => {
    const page = await pageCall(c, (s, b) => s.webDocument(b, { name }));
    if (page.status === "not_set_up") {
      return notSetUp(c);
    }
    const { document, site } = page;
    if (document === null || (date !== undefined && date !== document.effectiveDate)) {
      return notFound(c, site);
    }
    return publicPage(
      c,
      200,
      <DocumentPage
        title={name === "privacy_policy" ? STRINGS.documents.privacyPolicy : STRINGS.documents.termsOfService}
        site={site}
        path={
          name === "privacy_policy" ? "/privacy-policy" : `/terms-of-service${date === undefined ? "" : `/${date}`}`
        }
        html={document.text}
        updatedAt={document.updatedAt}
        effectiveDate={document.effectiveDate}
      />,
    );
  };
  pageGet("/privacy-policy", (c) => documentPage(c, "privacy_policy"));
  pageGet("/terms-of-service", (c) => documentPage(c, "terms_of_service"));
  pageGet("/terms-of-service/:date", (c) => documentPage(c, "terms_of_service", c.req.param("date")));

  const profile = async (c: PublicContext, tab: ProfileTab) => {
    const handle = c.req.param("handle") ?? "";
    if (tab.kind === "posts" && wantsActivityPub(c.req.header("accept"))) {
      return profileActor(c, handle);
    }
    const cursor = pageCursor(c.req.query("max_id"), c.req.query("min_id"));
    const page = await pageCall(c, (s, b) => s.webProfilePage(b, { handle, tab, cursor, now: deps.now() }));
    switch (page.status) {
      case "not_set_up":
        return notSetUp(c);
      case "not_found":
        return notFound(c, page.site);
      case "redirect":
        return new Response(null, { status: 302, headers: { location: page.location } });
      case "suspended":
        return gone(c, page.site);
    }
    const { site } = page;
    return l1Page(
      c,
      site.domain,
      <ProfilePage
        account={page.account}
        tab={tab}
        pins={page.pins}
        statuses={page.statuses}
        stub={page.stub}
        parents={page.parents}
        cursor={cursor}
        paging={page.paging}
        site={site}
        actorUri={`https://${site.domain}/ap/users/${page.account.username}`}
        shell={mastodonShell(c)}
      />,
    );
  };

  // The account first, case-insensitively: the actor endpoint answers only its stored spelling.
  const profileActor = async (c: PublicContext, handle: string) => {
    const gate = await pageCall(c, (s, b) => s.webSite(b));
    if (gate.status === "not_set_up") {
      return notSetUp(c);
    }
    const username = localUsername(handle, gate.site.domain);
    if (username === null || username === "") {
      return notFound(c, gate.site);
    }
    const found = await storeCall(c, deps, (s, b) =>
      s.lookupAccount(b, { username, domain: null, present: present(c), credential: null, route: true }),
    );
    const account = found.status === "ok" ? found.value : null;
    return account === null
      ? withVary(new Response("Not Found", { status: 404 }))
      : withVary(await forward(c, `/ap/users/${encodeURIComponent(account.username)}`));
  };

  pageGet("/:handle{@[^/]+}", (c) => profile(c, { kind: "posts" }));
  pageGet("/:handle{@[^/]+}/with_replies", (c) => profile(c, { kind: "with_replies" }));
  pageGet("/:handle{@[^/]+}/media", (c) => profile(c, { kind: "media" }));
  // Mastodon's short_account_tag_url. A remote account's moves to its profile on its own server.
  pageGet("/:handle{@[^/]+}/tagged/:tag", (c) => profile(c, { kind: "tagged", tag: c.req.param("tag") }));

  const follows = async (c: PublicContext, direction: FollowDirection) => {
    const handle = c.req.param("handle") ?? "";
    const cursor = pageCursor(c.req.query("max_id"), c.req.query("min_id"));
    const page = await pageCall(c, (s, b) => s.webFollowsPage(b, { handle, direction, cursor, now: deps.now() }));
    switch (page.status) {
      case "not_set_up":
        return notSetUp(c);
      case "not_found":
        return notFound(c, page.site);
      case "suspended":
        return gone(c, page.site);
    }
    return publicPage(
      c,
      200,
      <FollowsPage
        account={page.account}
        direction={direction}
        hidden={page.hidden}
        accounts={page.accounts}
        cursor={cursor}
        paging={page.paging}
        site={page.site}
      />,
    );
  };
  pageGet("/:handle{@[^/]+}/followers", (c) => follows(c, "followers"));
  pageGet("/:handle{@[^/]+}/following", (c) => follows(c, "following"));

  pageGet("/:handle{@[^/]+}/featured", async (c) => {
    const cursor = pageCursor(c.req.query("max_id"), c.req.query("min_id"));
    const page = await pageCall(c, (s, b) => s.webFeaturedPage(b, { handle: c.req.param("handle") ?? "", cursor }));
    switch (page.status) {
      case "not_set_up":
        return notSetUp(c);
      case "not_found":
        return notFound(c, page.site);
      case "suspended":
        return gone(c, page.site);
    }
    return publicPage(
      c,
      200,
      <FeaturedPage
        account={page.account}
        tags={page.tags}
        accounts={page.accounts}
        cursor={cursor}
        paging={page.paging}
        site={page.site}
        shell={mastodonShell(c)}
      />,
    );
  });

  // Mastodon's CollectionsController#show; the FeaturedCollection endpoint applies R45 again.
  pageGet("/collections/:id{[0-9]{1,19}}", async (c) => {
    const id = collectionPageId(new URL(c.req.url));
    if (id === null) {
      return missing(c);
    }
    const activityPub = wantsActivityPub(c.req.header("accept"));
    const page = await pageCall(c, (s, b) =>
      s.webCollectionPage(b, { id, ...(activityPub ? { document: true } : {}) }),
    );
    switch (page.status) {
      case "not_set_up":
        return notSetUp(c);
      case "not_found":
        return activityPub ? withVary(new Response("Not Found", { status: 404 })) : notFound(c, page.site);
      case "suspended":
        return gone(c, page.site);
      case "document":
        return withVary(await forward(c, page.path));
    }
    return publicPage(
      c,
      200,
      <CollectionPage
        collection={page.collection}
        owner={page.owner}
        tag={page.tag}
        accounts={page.accounts}
        site={page.site}
      />,
    );
  });

  // VIS-4: a status an anonymous viewer may see, or 404 for anything else, alike.
  const status = async (c: PublicContext, kind: StatusTabKind) => {
    const cursor = pageCursor(c.req.query("max_id"), c.req.query("min_id"));
    const activityPub = kind === "replies" && wantsActivityPub(c.req.header("accept"));
    const tab = activityPub ? null : { kind, cursor };
    const page = await pageCall(c, (s, b) =>
      s.webStatusPage(b, { handle: c.req.param("handle") ?? "", id: c.req.param("id") ?? "", now: deps.now(), tab }),
    );
    switch (page.status) {
      case "not_set_up":
        return notSetUp(c);
      case "not_found":
        return activityPub ? withVary(new Response("Not Found", { status: 404 })) : notFound(c, page.site);
      case "moved":
        // A legacy id moves to the status's id for good, under the stored username (never the request's text).
        return new Response(null, {
          status: 301,
          headers: {
            location: `/@${page.username}/${page.id}${kind === "replies" ? "" : `/${kind}`}`,
            vary: "Accept",
            "cache-control": "public, max-age=60",
          },
        });
    }
    if (activityPub) {
      // The object endpoint serves the Note and applies VIS-4 again.
      return withVary(await forward(c, new URL(page.value.uri).pathname));
    }
    return l1Page(
      c,
      page.site.domain,
      <StatusPage
        status={page.value}
        parent={page.parent}
        history={page.history}
        site={page.site}
        embed={embedHtml(page.value, page.site.domain)}
        thread={page.thread === null ? undefined : { ...page.thread, cursor }}
        shell={mastodonShell(c)}
      />,
    );
  };
  pageGet(`/:handle{@[^/]+}/:id{${STATUS_ID}}`, (c) => status(c, "replies"));
  pageGet(`/:handle{@[^/]+}/:id{${STATUS_ID}}/reblogs`, (c) => status(c, "reblogs"));
  pageGet(`/:handle{@[^/]+}/:id{${STATUS_ID}}/favourites`, (c) => status(c, "favourites"));
  pageGet(`/:handle{@[^/]+}/:id{${STATUS_ID}}/quotes`, (c) => status(c, "quotes"));

  // VIS-4: Mastodon's embed_short_account_status_url, which the oEmbed HTML names.
  pageGet(`/:handle{@[^/]+}/:id{${STATUS_ID}}/embed`, async (c) => {
    const page = await pageCall(c, (s, b) =>
      s.webStatusPage(b, { handle: c.req.param("handle"), id: c.req.param("id"), now: deps.now(), tab: null }),
    );
    switch (page.status) {
      case "not_set_up":
        return notSetUp(c);
      case "not_found":
        return notFound(c, page.site);
      case "moved":
        return new Response(null, {
          status: 301,
          headers: { location: `/@${page.username}/${page.id}/embed`, "cache-control": "public, max-age=60" },
        });
    }
    const { domain } = page.site;
    return c.html(<EmbedPage status={page.value} domain={domain} />, 200, embedHeaders(domain));
  });

  // HTML only, also for an ActivityPub client (docs/mastodon-deviations.md). A spelling that tagPageName admits serves
  // its normalized name's page, named as canonical, without a redirect.
  pageGet("/tags/:name", async (c) => {
    const cursor = pageCursor(c.req.query("max_id"), c.req.query("min_id"));
    const page = await pageCall(c, (s, b) => s.webTagPage(b, { name: c.req.param("name"), cursor, now: deps.now() }));
    switch (page.status) {
      case "not_set_up":
        return notSetUp(c);
      case "not_found":
        return notFound(c, page.site);
    }
    return l1Page(
      c,
      page.site.domain,
      <TagPage
        tag={page.tag}
        statuses={page.statuses}
        stub={page.stub}
        parents={page.parents}
        cursor={cursor}
        paging={page.paging}
        site={page.site}
      />,
    );
  });

  // VIS-4: one Store call reads the target as its page does. A refused `server` is the same form with its refusal, the
  // same bytes whatever was given; nothing is fetched, stored or redirected, and no session is read.
  const interact = async (c: PublicContext, id: string | null) => {
    const page = await pageCall(c, (s, b) =>
      s.webInteractTarget(b, { handle: c.req.param("handle") ?? "", id, now: deps.now() }),
    );
    if (page.status === "not_set_up") {
      return notSetUp(c);
    }
    const { site } = page;
    if (page.status === "not_found") {
      return notFound(c, site);
    }
    const allowance = emojiAllowance();
    const target = page.status === "account" ? accountTarget(page.account, site.domain, allowance) : statusTarget(page);
    const server = c.req.query("server");
    if (server === undefined) {
      return c.html(<HandoffFormPage site={site} target={target} problem={false} />, 200, HANDOFF_HEADERS);
    }
    const host = serverDomain(server);
    return host === null
      ? c.html(<HandoffFormPage site={site} target={target} problem />, 400, HANDOFF_HEADERS)
      : c.html(
          <HandoffPage
            site={site}
            target={target}
            preview={
              page.status === "account"
                ? accountPreview(page.account, site.domain, target)
                : statusPreview(page.post, site.domain, allowance)
            }
            host={host}
          />,
          200,
          HANDOFF_HEADERS,
        );
  };
  pageGet("/:handle{@[^/]+}/interact", (c) => interact(c, null));
  // An API id only: the dialog's form names the status by it, and a legacy id has no handoff of its own.
  pageGet("/:handle{@[^/]+}/:id{[0-9]{1,19}}/interact", (c) => interact(c, c.req.param("id")));

  const missing = async (c: PublicContext) => {
    const gate = await pageCall(c, (s, b) => s.webSite(b));
    return gate.status === "not_set_up" ? notSetUp(c) : notFound(c, gate.site);
  };
  pageGet("/@*", missing);
  pageGet("/tags/*", missing);
  pageGet("/collections/*", missing);

  return app;
}

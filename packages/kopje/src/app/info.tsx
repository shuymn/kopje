import type { Hono } from "hono";
import type { FC } from "hono/jsx";

import type { InstanceRow } from "../core/model";
import { coreStore } from "../db/core-store";
import { presentAccount } from "../mastodon/presenters";
import type { InstanceRule } from "../mastodon/types";
import { PACKAGE_VERSION, SOFTWARE_REPOSITORY } from "../platform/package-version";
import { errorPage } from "../web/error-pages";
import { PUBLIC_HEADERS } from "../web/headers";
import { AboutPage } from "../web/pages/about";
import { DocumentPage, type DocumentView } from "../web/pages/document";
import { useUi } from "../web/ui";
import { page, siteOf, type Web } from "./context";

// The server's own public pages: /about and the operator's two legal documents (404 until written).

type DocumentKind = "privacyPolicy" | "termsOfService";

const Document: FC<Omit<DocumentView, "title"> & { kind: DocumentKind }> = ({ kind, ...view }) => {
  const { m } = useUi();
  return <DocumentPage title={m.documents[kind]} {...view} />;
};

const isoOf = (time: number | null) => (time === null ? null : new Date(time).toISOString());

const DOCUMENTS = [
  {
    path: "/privacy-policy",
    kind: "privacyPolicy",
    read: (config: InstanceRow) => ({
      html: config.privacy_policy_html,
      updatedAt: isoOf(config.privacy_updated_at),
      effectiveDate: null,
    }),
  },
  {
    path: "/terms-of-service",
    kind: "termsOfService",
    read: (config: InstanceRow) => ({
      html: config.terms_html,
      updatedAt: isoOf(config.terms_updated_at),
      effectiveDate: config.terms_effective_date,
    }),
  },
] as const;

export function registerInfoPages(app: Hono<Web>): void {
  app.get("/about", async (c) => {
    const { config, admin } = await coreStore(c.env).instance();
    const site = siteOf(config, c.req.url);
    return page(
      c,
      <AboutPage
        title={config.title}
        site={site}
        description={config.short_description}
        contactEmail={config.contact_email}
        contact={admin === null ? null : presentAccount(admin, site.domain)}
        rules={JSON.parse(config.rules_json) as InstanceRule[]}
        software={{ version: PACKAGE_VERSION, repository: SOFTWARE_REPOSITORY }}
        extendedDescription={config.extended_description === "" ? null : config.extended_description}
      />,
      200,
      PUBLIC_HEADERS,
    );
  });

  for (const document of DOCUMENTS) {
    app.get(document.path, async (c) => {
      const { config } = await coreStore(c.env).instance();
      const content = document.read(config);
      return content.html === ""
        ? errorPage(c, 404)
        : page(
            c,
            <Document kind={document.kind} site={siteOf(config, c.req.url)} path={document.path} {...content} />,
            200,
            PUBLIC_HEADERS,
          );
    });
  }
}

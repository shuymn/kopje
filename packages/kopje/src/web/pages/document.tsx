import type { FC } from "hono/jsx";

import type { Site } from "../../domain/web-pages/site";
import { Card, DateTime, Rich } from "../components/basics";
import { Layout } from "../components/layout";
import { utcDate } from "../format";
import { sanitizedDocument } from "../safe-html";
import { useUi } from "../ui";

export type DocumentView = {
  title: string;
  site: Site;
  path: string;
  // HTML-1.
  html: string;
  updatedAt: string | null;
  effectiveDate: string | null;
};

// Mastodon's paths (config/routes.rb:230-232).
export const DocumentPage: FC<DocumentView> = ({ title, site, path, html, updatedAt, effectiveDate }) => {
  const { m, f } = useUi();
  return (
    <Layout title={title} chrome={site} head={<link rel="canonical" href={`https://${site.domain}${path}`} />}>
      <h1>{title}</h1>
      <Card as="article" class="pad">
        {effectiveDate === null ? null : (
          <p class="hint">
            {m.documents.effectiveFrom}{" "}
            <DateTime iso={effectiveDate} text={f.calendarDate(effectiveDate)} local={false} />
          </p>
        )}
        {updatedAt === null ? null : (
          <p class="hint">
            {m.documents.lastUpdated}{" "}
            <DateTime iso={utcDate(updatedAt)} text={f.calendarDate(utcDate(updatedAt))} local={false} />
          </p>
        )}
        <Rich class="body document" html={sanitizedDocument(html)} />
      </Card>
    </Layout>
  );
};

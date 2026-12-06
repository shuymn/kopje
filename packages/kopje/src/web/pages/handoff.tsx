import type { FC } from "hono/jsx";

import type { Site } from "../../domain/web-pages/site";
import { BackLink } from "../components/basics";
import { Layout, Robots } from "../components/layout";
import { InlineText, Who } from "../components/post";
import { Panel, RemoteChoice, remoteTitle, SearchField } from "../components/remote";
import { useUi } from "../ui";
import { authorizeInteraction, type RemoteTarget, type TargetPreview } from "../view/remote";

// The handoff pages: script-free, never cached as shared, and they never redirect, fetch, store or sign in. Neither is
// indexed: Mastodon 4.7.5 serves its web app's shell at the status's path and a 404 at the account's
// (config/routes.rb:174, :179).

export const HandoffFormPage: FC<{ site: Site; target: RemoteTarget; problem: boolean }> = ({
  site,
  target,
  problem,
}) => {
  const { m } = useUi();
  const { title, heading } = remoteTitle(target, m);
  return (
    <Layout title={title} chrome={site} head={<Robots shell paged={false} />}>
      <Panel title={heading}>
        <RemoteChoice target={target} field="server" autofocus={false} problem={problem} />
      </Panel>
    </Layout>
  );
};

export const HandoffPage: FC<{ site: Site; target: RemoteTarget; preview: TargetPreview; host: string }> = ({
  site,
  target,
  preview,
  host,
}) => {
  const { m } = useUi();
  const title = m.remote.continueTo(host);
  return (
    <Layout title={title} chrome={site} head={<Robots shell paged={false} />}>
      <BackLink href={target.path} label={m.remote.back} />
      <Panel title={title} oneLine>
        <Who account={preview.author} size={40} />
        {preview.text === null ? null : (
          <p class="clamp" lang={preview.lang}>
            <InlineText text={preview.text} />
          </p>
        )}
        {/* The whole host under the link, wrapping, so the viewer sees where it goes (the heading cuts it). */}
        <div class="group">
          <p class="actions">
            <a class="btn primary" href={authorizeInteraction(host, target.uri)} rel="nofollow noopener">
              {m.remote.continue}
            </a>
          </p>
          <p class="hint host">{host}</p>
        </div>
        <SearchField target={target} hint={m.remote.ifLinkFails} />
      </Panel>
    </Layout>
  );
};

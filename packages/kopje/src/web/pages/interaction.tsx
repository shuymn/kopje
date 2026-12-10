import type { FC } from "hono/jsx";

import type { InteractionTarget } from "../../domain/interaction";
import type { Site } from "../../domain/web-pages/site";
import { BackLink, Card, Csrf } from "../components/basics";
import { Icon } from "../components/icon";
import { Layout } from "../components/layout";
import { PostCard } from "../components/post";
import { ProfileCard } from "../components/profile";
import { useUi } from "../ui";
import { accountView, address, displayName } from "../view/account";
import { emojiAllowance } from "../view/emoji";
import { postView } from "../view/post";

// /authorize_interaction's pages (WEB-4).

const LOOK_UP = "/authorize_interaction";
const FOLLOW = "/authorize_interaction/follow";
const TARGET_HINT = "interaction-target-hint";

export const InteractionPage: FC<{ site: Site; uri: string; csrf: string | null }> = ({ site, uri, csrf }) => {
  const { m } = useUi();
  return (
    <Layout title={m.interact.title} chrome={site}>
      <h1>{m.interact.title}</h1>
      <Card as="section" class="pad">
        <p>{m.interact.lookUpPrompt}</p>
        <form method="post" action={LOOK_UP}>
          <Csrf token={csrf} />
          <div class="field">
            <label>
              {m.interact.target}
              <input
                type="text"
                name="uri"
                value={uri}
                required
                inputmode="url"
                spellcheck={false}
                aria-describedby={TARGET_HINT}
              />
            </label>
            <p class="hint" id={TARGET_HINT}>
              {m.interact.targetHint}
            </p>
          </div>
          <button type="submit" class="btn primary">
            {m.interact.lookUp}
          </button>
        </form>
      </Card>
    </Layout>
  );
};

// A session that has to sign in again comes back to `uri`.
const FollowForm: FC<{ accountId: string; uri: string; csrf: string; label: string }> = ({
  accountId,
  uri,
  csrf,
  label,
}) => (
  <form method="post" action={FOLLOW} class="inline">
    <Csrf token={csrf} />
    <input type="hidden" name="account_id" value={accountId} />
    <input type="hidden" name="uri" value={uri} />
    <button type="submit" class="btn primary">
      <Icon name="follow" size={18} decorative />
      {label}
    </button>
  </form>
);

// VIS-4.
export const InteractionResultPage: FC<{
  site: Site;
  target: Exclude<InteractionTarget, { kind: "not_found" }>;
  uri: string;
  csrf: string;
}> = ({ site, target, uri, csrf }) => {
  const { m } = useUi();
  const { domain } = site;
  const account = target.kind === "account" ? target.account : target.status.account;
  const name = displayName(account);
  const post = target.kind === "account" ? null : postView(target.status, null, domain, emojiAllowance());
  const follow = <FollowForm accountId={account.id} uri={uri} csrf={csrf} label={m.interact.follow} />;
  return (
    <Layout title={m.profile.title(name, address(account, domain))} chrome={site}>
      <BackLink href={LOOK_UP} label={m.interact.lookUpAnother} />
      {post === null ? (
        <ProfileCard account={accountView(account, domain, emojiAllowance())} action={follow} />
      ) : (
        // This page's CSP allows no media: video and audio are links here.
        <PostCard post={post} variant="focal" playback={false} action={follow} />
      )}
    </Layout>
  );
};

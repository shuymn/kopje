import type { Child, FC } from "hono/jsx";

import { Card, LinkButton } from "../components/basics";
import { type Chrome, Layout, Robots } from "../components/layout";
import { useUi } from "../ui";

// A page with one message; a public page's 404 is the same bytes for every hidden case of a page shape.
export const MessagePage: FC<{
  chrome: Chrome | null;
  title: string;
  message: Child;
  link?: { href: string; text: string } | undefined;
  actions?: Child;
  shell?: boolean;
}> = ({ chrome, title, message, link, actions, shell = false }) => (
  <Layout title={title} chrome={chrome} head={<Robots shell={shell} paged={false} />}>
    <h1>{title}</h1>
    <Card as="section" class="pad">
      <p>{message}</p>
      {link === undefined ? null : (
        <p>
          <LinkButton href={link.href}>{link.text}</LinkButton>
        </p>
      )}
      {actions}
    </Card>
  </Layout>
);

export type ErrorStatus = 404 | 500 | 503;

// The public pages' 404 and the Store-free error pages look the same apart from the chrome.
export const ErrorView: FC<{ chrome: Chrome | null; status: ErrorStatus; shell?: boolean }> = ({
  chrome,
  status,
  shell = false,
}) => {
  const { m } = useUi();
  const texts: Record<ErrorStatus, [string, string]> = {
    404: [m.errors.notFoundTitle, m.errors.notFound],
    500: [m.errors.serverErrorTitle, m.errors.serverError],
    503: [m.errors.unavailableTitle, m.errors.unavailable],
  };
  const [title, message] = texts[status];
  return (
    <MessagePage
      chrome={chrome}
      title={title}
      message={message}
      shell={shell}
      actions={
        status === 404 ? undefined : (
          <p class="actions">
            {/* An empty href is the page's own URL. */}
            <LinkButton href="" variant="primary">
              {m.errors.retry}
            </LinkButton>
          </p>
        )
      }
    />
  );
};

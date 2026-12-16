import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Child, FC } from "hono/jsx";

import type { InstanceRow, StoredAccount } from "../core/model";
import { coreStore } from "../db/core-store";
import { sha256Hex } from "../security/tokens";
import { onHost } from "../web/components/layout";
import { PRIVATE_HEADERS } from "../web/headers";
import { MessagePage } from "../web/pages/message";
import { csrfMatches, sameOrigin, SESSION_COOKIE } from "../web/session";
import type { Site } from "../web/types";
import { useUi } from "../web/ui";

// Shared Web HTTP controller primitives: __Host- session cookies, SSR HTML responses, and status message pages.

export type Web = { Bindings: Env };

export const SESSION_LIFETIME_S = 14 * 24 * 60 * 60;

export type WebSession = { token: string; hash: string; account: StoredAccount };

type SameSite = "Lax" | "Strict";

// __Host-: Secure, Path=/ and no Domain, so no other host can set or shadow it.
export function setHostCookie(c: Context, name: string, value: string, maxAge: number, sameSite: SameSite): void {
  setCookie(c, name, value, { prefix: "host", path: "/", secure: true, httpOnly: true, sameSite, maxAge });
}

export function hostCookie(c: Context, name: string): string | undefined {
  return getCookie(c, name, "host");
}

export function clearHostCookie(c: Context, name: string): void {
  deleteCookie(c, name, { prefix: "host", path: "/", secure: true });
}

export async function sessionOf(c: Context<Web>): Promise<WebSession | null> {
  const token = hostCookie(c, SESSION_COOKIE);
  if (token === undefined) {
    return null;
  }
  const hash = await sha256Hex(token);
  const account = (await coreStore(c.env).authenticate("session", hash))?.account ?? null;
  return account === null ? null : { token, hash, account };
}

// A form's text fields; a file or a repeated name's earlier values are not read (so Rails-style hidden+checkbox pairs work).
export async function formOf(c: Context): Promise<Record<string, string>> {
  const body = await c.req.parseBody().catch(() => ({}));
  return Object.fromEntries(
    Object.entries(body).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

export function siteOf(config: InstanceRow, requestUrl: string): Site {
  return {
    domain: config.domain ?? new URL(requestUrl).host,
    documents: { privacyPolicy: config.privacy_policy_html !== "", termsOfService: config.terms_html !== "" },
  };
}

export function page(
  c: Context,
  element: Child,
  status: 200 | 400 | 401 | 403 | 404 | 422 | 429,
  headers: Record<string, string>,
) {
  return c.html(onHost(c.req.url, element), status, headers);
}

const MESSAGE_STATUS = {
  busy: 429,
  failed: 403,
  forbidden: 403,
  invalid: 400,
  signedOut: 200,
  cancelled: 200,
} as const;

export type MessageKind = keyof typeof MESSAGE_STATUS;

const Message: FC<{ kind: MessageKind }> = ({ kind }) => {
  const { m } = useUi();
  const texts: Record<MessageKind, [string, string]> = {
    busy: [m.signIn.busyTitle, m.signIn.busy],
    failed: [m.signIn.failedTitle, m.signIn.failed],
    forbidden: [m.errors.forbiddenTitle, m.errors.forbidden],
    invalid: [m.errors.invalidFormTitle, m.errors.invalidForm],
    signedOut: [m.signIn.signedOutTitle, m.signIn.signedOut],
    cancelled: [m.signIn.cancelledTitle, m.signIn.cancelled],
  };
  const link = kind === "signedOut" || kind === "failed" ? { href: "/login", text: m.signIn.signInAgain } : undefined;
  return <MessagePage chrome={null} title={texts[kind][0]} message={texts[kind][1]} link={link} />;
};

export function message(c: Context, kind: MessageKind) {
  return page(c, <Message kind={kind} />, MESSAGE_STATUS[kind], PRIVATE_HEADERS);
}

// A signed-in account's form post from this origin with the session's CSRF token (WEB-1, WEB-4), or the refusal.
export async function signedInPost(
  c: Context<Web>,
): Promise<{ session: WebSession; form: Record<string, string> } | Response> {
  const [session, form] = await Promise.all([sessionOf(c), formOf(c)]);
  if (session === null || !sameOrigin(c.req.raw) || !(await csrfMatches(session.token, form.csrf))) {
    return message(c, "forbidden");
  }
  return { session, form };
}

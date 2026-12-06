import type { Context } from "hono";

import { MAINTENANCE_RETRY_AFTER_SECONDS } from "../mastodon/errors";
import { onHost } from "../web/components/layout";
import { type ErrorStatus, ErrorView } from "../web/pages/message";
import { PRIVATE_HEADERS, PUBLIC_HEADERS } from "./web-headers";

// The error pages for a browser's page request. Each reads nothing of the Store, which may be what failed.

export type { ErrorStatus };

export function ErrorPage({ status }: { status: ErrorStatus }) {
  return <ErrorView chrome={null} status={status} />;
}

// 404 is the public pages' ordinary one; 500 and 503 are never kept. Each varies with Accept.
const FAILED = { ...PRIVATE_HEADERS, vary: "Accept" };
const HEADERS = {
  404: PUBLIC_HEADERS,
  500: FAILED,
  503: { ...FAILED, "retry-after": String(MAINTENANCE_RETRY_AFTER_SECONDS) },
};

export function errorPage(c: Context, status: ErrorStatus): Response | Promise<Response> {
  return c.html(onHost(c.req.url, <ErrorPage status={status} />), status, HEADERS[status]);
}

import type { Context } from "hono";

import { onHost } from "./components/layout";
import { PRIVATE_HEADERS, PUBLIC_HEADERS } from "./headers";
import { type ErrorStatus, ErrorView } from "./pages/message";

export type { ErrorStatus };

const MAINTENANCE_RETRY_AFTER_SECONDS = 300;
const FAILED = { ...PRIVATE_HEADERS, vary: "Accept" };

const HEADERS = {
  404: PUBLIC_HEADERS,
  500: FAILED,
  503: { ...FAILED, "retry-after": String(MAINTENANCE_RETRY_AFTER_SECONDS) },
};

export function ErrorPage({ status }: { status: ErrorStatus }) {
  return <ErrorView chrome={null} status={status} />;
}

export function errorPage(c: Context, status: ErrorStatus): Response | Promise<Response> {
  return c.html(onHost(c.req.url, <ErrorPage status={status} />), status, HEADERS[status]);
}

import { type ApiHandler, authorized, storeCall, userCredential } from "./context";
import { mastodonError } from "./errors";

// Mastodon 4.7.5's Api::V1Alpha::AsyncRefreshesController#show, as AsyncRefresh#to_json shows a replies refresh.
export const show: ApiHandler = async (c, deps) => {
  const input = { credential: userCredential(c, deps), id: c.req.param("id") ?? "" };
  const refresh = authorized(await storeCall(c, deps, (s, b) => s.getAsyncRefresh(b, input)));
  if (refresh === null) {
    return mastodonError(404, "Not Found");
  }
  return c.json({ async_refresh: { id: refresh.id, status: refresh.status, result_count: refresh.resultCount } });
};

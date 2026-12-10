import { type ApiHandler, authorized, credential, present, storeCall, userCredential } from "./context";
import { mastodonError, recordNotFound, validationFailed } from "./errors";

// Announcements (domain/announcements.ts): Api::V1::AnnouncementsController and
// Api::V1::Announcements::ReactionsController. Each answers 404 "Record not found" for an announcement that is not
// published (Announcement.published.find), an id that is not one included.

// require_user! with no scope: an app token answers 422. with_dismissed is ignored, as Mastodon 4.5 ignores it.
export const listAnnouncements: ApiHandler = async (c, deps) => {
  const input = { credential: credential(c, deps), origin: present(c).origin };
  return c.json(authorized(await storeCall(c, deps, (s, b) => s.listAnnouncements(b, input))));
};

export const dismissAnnouncement: ApiHandler = async (c, deps) => {
  const input = { credential: userCredential(c, deps), id: c.req.param("id") ?? "" };
  const result = authorized(await storeCall(c, deps, (s, b) => s.dismissAnnouncement(b, input)));
  return result === "ok" ? c.json({}) : recordNotFound();
};

// The reaction named by the path's last segment as decoded (Rails' params[:id]).
export const reactToAnnouncement: ApiHandler = async (c, deps) => {
  const input = {
    credential: userCredential(c, deps),
    id: c.req.param("announcement_id") ?? "",
    name: c.req.param("id") ?? "",
  };
  const result = authorized(await storeCall(c, deps, (s, b) => s.reactToAnnouncement(b, input)));
  if (result === "ok") {
    return c.json({});
  }
  if (result === "not-found") {
    return recordNotFound();
  }
  return result === "duplicate" ? mastodonError(422, "Duplicate record") : validationFailed(result.errors);
};

// DELETE /api/v1/announcements/:announcement_id/reactions/:id: 404 unless the account reacted with that name.
export const unreactToAnnouncement: ApiHandler = async (c, deps) => {
  const input = {
    credential: userCredential(c, deps),
    id: c.req.param("announcement_id") ?? "",
    name: c.req.param("id") ?? "",
  };
  const result = authorized(await storeCall(c, deps, (s, b) => s.unreactToAnnouncement(b, input)));
  return result === "ok" ? c.json({}) : recordNotFound();
};

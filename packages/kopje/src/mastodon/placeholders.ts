import { grantsAny } from "../security/scopes";
import {
  type ApiContext,
  type ApiDeps,
  type ApiHandler,
  authorized,
  credential,
  optionalTokenCredential,
  present,
  storeCall,
} from "./context";
import { mastodonError, recordNotFound } from "./errors";

// Features Kopje has no data for (translation, e-mail confirmation), answered as Mastodon answers with the feature off,
// because a missing route can stop a client (MD-1, MD-3).

// Mastodon's not_found (ApplicationController#not_found, Api::BaseController#respond_with_error), as opposed to the
// "Record not found" of an ActiveRecord::RecordNotFound.
const NOT_FOUND = () => mastodonError(404, "Not Found");

async function signedIn(c: ApiContext, deps: ApiDeps): Promise<void> {
  const value = credential(c, deps);
  const viewer = authorized(await storeCall(c, deps, (s, b) => s.checkCredential(b, value)));
  if (viewer.accountId === null) {
    authorized({ status: "user_required" });
  }
}

const forUser =
  (answer: (c: ApiContext) => Response): ApiHandler =>
  async (c, deps) => {
    await signedIn(c, deps);
    return answer(c);
  };

// Api::V1::Statuses::TranslationsController rescues TranslationService::NotConfiguredError with not_found, and a status
// the viewer cannot see answers the same, so the status is not looked up.
export const translateStatus = forUser(NOT_FOUND);

// ConfirmationsController#require_user_owned_by_application!: no Kopje user signed up through an application, so every
// token with write:accounts is refused. write:accounts is checked here, since the route takes app tokens.
export const resendConfirmation: ApiHandler = async (c, deps) => {
  const value = credential(c, deps);
  const viewer = authorized(await storeCall(c, deps, (s, b) => s.checkCredential(b, value)));
  if (!grantsAny(viewer.scopes, "write:accounts")) {
    authorized({ status: "insufficient_scope" });
  }
  return mastodonError(403, "This method is only available to the application the user originally signed-up with");
};

// Kopje's users have no unconfirmed e-mail.
export const checkConfirmation = forUser((c) => c.json(true));

// DonationCampaignsController with no campaign source answers 204 to any user, 422 without one, and 403 to a suspended
// user's token (AUTH-1's order). Any other token past its expiry, revoked or of an earlier epoch reads as none (MD-3,
// AUTH-2's exception).
export const donationCampaigns: ApiHandler = async (c, deps) => {
  const value = optionalTokenCredential(c, deps);
  const check = value === null ? null : await storeCall(c, deps, (s, b) => s.checkCredential(b, value));
  if (check?.status === "suspended") {
    authorized(check);
  }
  if (check?.status !== "ok" || check.value.accountId === null) {
    authorized({ status: "user_required" });
  }
  return c.body(null, 204);
};

// EmailSubscriptionsController with the feature off: 403 to a suspended user's token, Record not found for an id that
// names no local account, and an empty 404 otherwise (MD-3).
export const emailSubscription: ApiHandler = async (c, deps) => {
  const value = optionalTokenCredential(c, deps);
  const id = c.req.param("id") ?? "";
  const target = await storeCall(c, deps, (s, b) => s.emailSubscriptionTarget(b, { credential: value, id }));
  if (target === "suspended") {
    authorized({ status: "suspended" });
  }
  return target === "missing" ? recordNotFound() : new Response(null, { status: 404 });
};

const emptyAccountList: ApiHandler = async (c, deps) => {
  const id = c.req.param("id") ?? "";
  const account = authorized(
    await storeCall(c, deps, (s, b) => s.getAccount(b, { id, present: present(c), credential: null })),
  );
  return account === null ? recordNotFound() : c.json([]);
};

// Mastodon's deprecated Accounts::IdentityProofsController: [] to a user token.
export const identityProofs: ApiHandler = async (c, deps) => {
  await signedIn(c, deps);
  return emptyAccountList(c, deps);
};

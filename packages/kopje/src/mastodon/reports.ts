import {
  type ApiContext,
  type ApiHandler,
  authorized,
  present,
  storeCall,
  userCredential,
  withParams,
} from "./context";
import { recordNotFound, validationFailed } from "./errors";
import { parseBoolean } from "./params";

// Mastodon 4.5's Api::V1::ReportsController; the Store does the work (domain/reports.ts).

// report_params, Mastodon 4.7.5's reports_controller.rb:24-26.
export const createReport: ApiHandler = withParams(async (c, deps, p) => {
  const input = {
    credential: userCredential(c, deps),
    account: p.get("account_id") ?? "",
    statusIds: p.getAll("status_ids"),
    collectionIds: p.getAll("collection_ids"),
    comment: p.get("comment"),
    category: p.get("category"),
    ruleIds: p.getAll("rule_ids"),
    forward: parseBoolean(p.get("forward")) === true,
    forwardToDomains: p.has("forward_to_domains") ? p.getAll("forward_to_domains") : null,
    present: present(c),
    now: deps.now(),
  };
  return reportResponse(authorized(await storeCall(c, deps, (s, b) => s.createReport(b, input))), c);
});

type ReportAnswer =
  | { status: "ok"; report: object }
  | { status: "not_found" }
  | { status: "invalid"; errors: string[] };

export function reportResponse(result: ReportAnswer, c: ApiContext): Response {
  switch (result.status) {
    case "ok":
      return c.json(result.report);
    case "not_found":
      return recordNotFound();
    case "invalid":
      return validationFailed(result.errors);
  }
}

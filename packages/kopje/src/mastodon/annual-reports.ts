import { requestedId } from "../domain/ids";
import { type ApiContext, type ApiHandler, authorized, present, storeCall, userCredential } from "./context";
import { recordNotFound } from "./errors";

// Annual reports (Mastodon 4.7.5's Api::V1::AnnualReportsController); the Store does the work
// (domain/annual-reports.ts). The year is the path's id as Ruby's to_i reads it (params[:id]&.to_i); one that names
// no report (not 1 to 9999) is a year without one.

function yearOf(c: ApiContext): string {
  return requestedId(c.req.param("id") ?? "");
}

export const index: ApiHandler = async (c, deps) => {
  const input = { credential: userCredential(c, deps), present: present(c) };
  return c.json(authorized(await storeCall(c, deps, (s, b) => s.annualReports(b, input))));
};

// set_annual_report's find_by! answers Record not found for a year without one.
export const show: ApiHandler = async (c, deps) => {
  const input = { credential: userCredential(c, deps), year: yearOf(c), present: present(c) };
  const reports = authorized(await storeCall(c, deps, (s, b) => s.annualReport(b, input)));
  return reports === null ? recordNotFound() : c.json(reports);
};

export const state: ApiHandler = async (c, deps) => {
  const input = { credential: userCredential(c, deps), year: yearOf(c) };
  return c.json({ state: authorized(await storeCall(c, deps, (s, b) => s.annualReportState(b, input))) });
};

// 200 {} with the report made within the request; no 202 and no Mastodon-Async-Refresh (docs/mastodon-deviations.md,
// "Annual reports").
export const generate: ApiHandler = async (c, deps) => {
  const input = { credential: userCredential(c, deps), year: yearOf(c) };
  authorized(await storeCall(c, deps, (s, b) => s.generateAnnualReport(b, input)));
  return c.json({});
};

// GeneratedAnnualReport#view!.
export const read: ApiHandler = async (c, deps) => {
  const input = { credential: userCredential(c, deps), year: yearOf(c) };
  const marked = authorized(await storeCall(c, deps, (s, b) => s.markAnnualReportRead(b, input)));
  return marked ? c.json({}) : recordNotFound();
};

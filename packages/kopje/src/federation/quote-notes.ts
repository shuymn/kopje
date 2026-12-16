import type { QuoteApprovers, RemoteQuote } from "../core/quotes";
import { httpUrl } from "../platform/http-url";
import { AS_PUBLIC } from "./documents";

const PUBLIC_NAMES: ReadonlySet<string> = new Set([AS_PUBLIC, "as:Public", "Public"]);
const MAX_APPROVERS = 20;

export function idOf(value: unknown): string | null {
  const id = typeof value === "string" ? value : (value as { id?: unknown } | null)?.id;
  return typeof id === "string" ? id : null;
}

export const linkIdOf = (value: unknown) => httpUrl(idOf(value))?.href ?? null;

function approversOf(interactionPolicy: unknown): QuoteApprovers | null {
  const { canQuote } = (interactionPolicy ?? {}) as { canQuote?: { automaticApproval?: unknown } | null };
  if (canQuote === undefined || canQuote === null) {
    return null;
  }
  const listed: unknown = canQuote.automaticApproval;
  const ids = (Array.isArray(listed) ? (listed as unknown[]) : [listed])
    .flatMap((approver) => idOf(approver) ?? [])
    .slice(0, MAX_APPROVERS);
  return {
    everyone: ids.some((id) => PUBLIC_NAMES.has(id)),
    collections: ids.filter((id) => !PUBLIC_NAMES.has(id)),
  };
}

export function remoteQuoteOf(source: unknown): RemoteQuote {
  const note = (source ?? {}) as Record<string, unknown>;
  const named = [note.quote, note.quoteUrl, note._misskey_quote, note.quoteUri].map(linkIdOf);
  const uri = named.find((link) => link !== null) ?? null;
  return {
    uri,
    stampUri: uri === null ? null : linkIdOf(note.quoteAuthorization),
    approvers: approversOf(note.interactionPolicy),
  };
}

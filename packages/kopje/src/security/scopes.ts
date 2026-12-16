// Mastodon's OAuth scopes (4.5) and whether granted scopes cover a required one: a parent covers its children, the
// legacy `follow` covers the relationship scopes it was split into, and nothing else is implied.

const TOP_LEVEL = ["read", "write", "follow", "push", "profile", "admin:read", "admin:write"] as const;

const CHILDREN = [
  "read:accounts",
  "read:blocks",
  "read:bookmarks",
  "read:collections",
  "read:favourites",
  "read:filters",
  "read:follows",
  "read:lists",
  "read:mutes",
  "read:notifications",
  "read:search",
  "read:statuses",
  "write:accounts",
  "write:blocks",
  "write:bookmarks",
  "write:collections",
  "write:conversations",
  "write:favourites",
  "write:filters",
  "write:follows",
  "write:lists",
  "write:media",
  "write:mutes",
  "write:notifications",
  "write:reports",
  "write:statuses",
  "admin:read:accounts",
  "admin:read:reports",
  "admin:read:domain_allows",
  "admin:read:domain_blocks",
  "admin:read:ip_blocks",
  "admin:read:email_domain_blocks",
  "admin:read:canonical_email_blocks",
  "admin:write:accounts",
  "admin:write:reports",
  "admin:write:domain_allows",
  "admin:write:domain_blocks",
  "admin:write:ip_blocks",
  "admin:write:email_domain_blocks",
  "admin:write:canonical_email_blocks",
] as const;

export type Scope = (typeof TOP_LEVEL)[number] | (typeof CHILDREN)[number];

export const SCOPES: readonly Scope[] = [...TOP_LEVEL, ...CHILDREN];

const KNOWN = new Set<string>(SCOPES);

const FOLLOW_EXPANSION = new Set<string>([
  "read:follows",
  "write:follows",
  "read:blocks",
  "write:blocks",
  "read:mutes",
  "write:mutes",
]);

export const DEFAULT_SCOPES = "read";

// The redirect URI of an app that shows the code for the user to copy.
export const OOB_REDIRECT = "urn:ietf:wg:oauth:2.0:oob";

// `+` arrives already decoded to a space from forms and queries.
export function parseScopes(text: string): string[] | null {
  const scopes = [...new Set(text.split(/[\s+]+/).filter((s) => s !== ""))];
  return scopes.length > 0 && scopes.every((s) => KNOWN.has(s)) ? scopes : null;
}

// Mastodon's doorkeeper_authorize! with more than one scope (verify_credentials takes `profile` or `read:accounts`).
export type RequiredScope = Scope | readonly Scope[];

export function grantsAny(granted: readonly string[], required: RequiredScope): boolean {
  return (typeof required === "string" ? [required] : required).some((scope) => grants(granted, scope));
}

export function grants(granted: readonly string[], required: Scope): boolean {
  return granted.some(
    (scope) =>
      scope === required || required.startsWith(`${scope}:`) || (scope === "follow" && FOLLOW_EXPANSION.has(required)),
  );
}

export function withinScopes(requested: readonly string[], registered: readonly string[]): boolean {
  return requested.every((scope) => KNOWN.has(scope) && grants(registered, scope as Scope));
}

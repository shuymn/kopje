// One grouping for the consent page and settings' authorized apps, so the two never disagree (src/security/scopes.ts).

export type ScopeGroup = "read" | "write" | "follow" | "push" | "admin";

const GROUPS: readonly ScopeGroup[] = ["read", "write", "follow", "push", "admin"];

function groupOf(scope: string): ScopeGroup {
  if (scope.startsWith("admin:")) {
    return "admin";
  }
  if (scope === "profile" || scope.startsWith("read")) {
    return "read";
  }
  return scope.startsWith("write") ? "write" : scope === "follow" ? "follow" : "push";
}

export function scopeGroups(scopes: readonly string[]): { group: ScopeGroup; scopes: string[] }[] {
  return GROUPS.map((group) => ({ group, scopes: scopes.filter((scope) => groupOf(scope) === group) })).filter(
    ({ scopes }) => scopes.length > 0,
  );
}

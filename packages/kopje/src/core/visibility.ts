// Single source of truth for post visibility and audience rules.

export type Visibility = "public" | "unlisted" | "private" | "direct";

export const API_VISIBILITIES: readonly Visibility[] = ["public", "unlisted", "private", "direct"];

export function isPubliclyReadable(visibility: Visibility): boolean {
  return visibility === "public" || visibility === "unlisted";
}

export function isDistributable(visibility: Visibility): boolean {
  return visibility === "public" || visibility === "unlisted";
}

export function requiresMention(visibility: Visibility): boolean {
  return visibility === "direct";
}

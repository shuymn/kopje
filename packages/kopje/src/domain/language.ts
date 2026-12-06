// No imports: the cutover's converter runs this module from the sources on Node (cli/lib/cutover/kopje-runtime.js).

// The first tag of contentMap, else nameMap, else summaryMap, as its lowercase primary subtag (stored as for local
// statuses).
export function languageOf(object: Record<string, unknown>): string | null {
  for (const key of ["contentMap", "nameMap", "summaryMap"]) {
    const map = object[key];
    const tag = typeof map === "object" && map !== null && !Array.isArray(map) ? Object.keys(map)[0] : undefined;
    if (tag !== undefined) {
      const primary = tag.split(/[-_]/)[0]?.toLowerCase() ?? "";
      return /^[a-z]{2,3}$/.test(primary) ? primary : null;
    }
  }
  return null;
}

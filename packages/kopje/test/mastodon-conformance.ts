// The comparison logic of the Mastodon conformance checks.

// A known departure from Mastodon: a gap tracked by an issue, or a decided deviation.
export type Exception =
  | { status: "open"; issue: number; note: string }
  | { status: "accepted"; deviation: `MD-${number}` };

export type Exceptions = Record<string, Record<string, Exception>>;

export const open = (issue: number, note: string, ...names: string[]): Record<string, Exception> =>
  Object.fromEntries(names.map((name) => [name, { status: "open", issue, note }]));

export const accepted = (deviation: `MD-${number}`, ...names: string[]): Record<string, Exception> =>
  Object.fromEntries(names.map((name) => [name, { status: "accepted", deviation }]));

export function sameRoute<R extends { method: string; path: string }>(
  routes: readonly R[],
  method: string,
  path: string,
): R | undefined {
  const shape = (p: string) => p.replace(/:\w+/g, ":");
  return routes.find((route) => route.method === method && shape(route.path) === shape(path));
}

export function unroutedFailures(
  release: string,
  theirs: readonly { method: string; path: string; controller: string; action: string }[],
  ours: readonly { method: string; path: string }[],
  exceptions: Readonly<Record<string, Exception>>,
): string[] {
  const failures: string[] = [];
  for (const { method, path, controller, action } of theirs) {
    const routed = sameRoute(ours, method, path) !== undefined;
    if (!routed && exceptions[`${method} ${path}`] === undefined) {
      failures.push(
        `${method} ${path} (${controller}#${action}): Mastodon v${release} serves it and Kopje does not route it ` +
          "(route it, or list it in UNROUTED with its gap issue or MD id)",
      );
    }
  }
  for (const name of Object.keys(exceptions)) {
    const theirsRoute = theirs.find((route) => `${route.method} ${route.path}` === name);
    if (theirsRoute === undefined) {
      failures.push(`${name}: not a route of the fixture; remove its exception`);
    } else if (sameRoute(ours, theirsRoute.method, theirsRoute.path) !== undefined) {
      failures.push(`${name}: routed now; remove its exception`);
    }
  }
  return failures;
}

export type ReadMethod =
  | "get"
  | "integer"
  | "has"
  | "getAll"
  | "getAllIntegers"
  | "list"
  | "objects"
  | "hasObject"
  | "query"
  | "queries"
  | "file";
export type Read = { method: ReadMethod; name: string; fields?: readonly string[] };

export function covers(read: Read, name: string): boolean {
  switch (read.method) {
    case "get":
    case "integer":
    case "query":
    case "queries":
    case "file":
      return name === read.name;
    case "has":
    case "getAll":
    case "getAllIntegers":
      return name === read.name || name === `${read.name}[]`;
    case "list":
      return name === `${read.name}[]`;
    case "objects": {
      const member = /^\[\d*\]\[([^\]]+)\]$/.exec(name.slice(read.name.length))?.[1];
      return name.startsWith(`${read.name}[`) && member !== undefined && (read.fields ?? []).includes(member);
    }
    case "hasObject":
      return false;
  }
}

export type RouteObservation = {
  baseline: { ok: true } | { ok: false; detail: string };
  reads: ReadonlyMap<string, readonly Read[]>;
};

export type ParamEvidence = {
  names: readonly string[];
  unresolved: readonly string[];
  observation: RouteObservation;
  exceptions: Record<string, Exception> | undefined;
  acknowledged: readonly string[] | undefined;
};

export function paramFailures(evidence: ParamEvidence): string[] {
  const { names, unresolved, observation, exceptions = {}, acknowledged } = evidence;
  if (!observation.baseline.ok) {
    return [`setup: the baseline request failed (${observation.baseline.detail})`];
  }
  const failures: string[] = [];
  for (const name of names) {
    const read = (observation.reads.get(name) ?? []).some((r) => covers(r, name));
    const exception = exceptions[name];
    if (!read && exception === undefined) {
      failures.push(`${name}: Mastodon reads it, Kopje does not (read it, or add an exception)`);
    }
    if (read && exception !== undefined) {
      failures.push(`${name}: read now; remove its exception`);
    }
  }
  for (const name of Object.keys(exceptions)) {
    if (!names.includes(name)) {
      failures.push(`${name}: not a parameter of the fixture's route; remove its exception`);
    }
  }
  failures.push(...unresolvedFailures(unresolved, acknowledged));
  return failures;
}

export function unresolvedFailures(
  unresolved: readonly string[],
  acknowledged: readonly string[] | undefined,
): string[] {
  const same =
    acknowledged !== undefined &&
    acknowledged.length === unresolved.length &&
    acknowledged.every((reason, i) => reason === unresolved[i]);
  if (unresolved.length === 0 && acknowledged === undefined) {
    return [];
  }
  if (same) {
    return [];
  }
  return [
    `unresolved extraction ${JSON.stringify(unresolved)} is acknowledged as ${JSON.stringify(acknowledged ?? null)}` +
      " (acknowledge exactly the fixture reasons, or remove the entry)",
  ];
}

export function deviationsCited(...tables: Exceptions[]): string[] {
  return tables.flatMap((table) =>
    Object.values(table).flatMap((byName) =>
      Object.values(byName).flatMap((e) => (e.status === "accepted" ? [e.deviation] : [])),
    ),
  );
}

// docs/mastodon-deviations.md's ids, as its entries define them (`- **MD-1: ...**`).
export const deviationIds = (text: string): string[] => [...text.matchAll(/^- \*\*(MD-\d+):/gm)].map((m) => m[1] ?? "");

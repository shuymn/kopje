// The observation a replay compares after each step, typing CollectionConsent.tla's Observation. The fixtures are
// written by `pnpm --filter kopje spec:fixtures`, never by hand. R owns collection C and L is the local member; r1, r2
// are R's FeatureRequests, I1, I2 their items, a1, a2 the FeatureAuthorizations Kopje issues, row1, row2 their rows.

export type Request = "r1" | "r2";
export type Item = "I1" | "I2";
export type Authorization = "a1" | "a2";

export interface Row {
  name: "row1" | "row2";
  state: "accepted" | "retired";
  authorization: Authorization;
  request: Request;
  listedAs: Item | null;
}

export interface Recorded {
  type: "Accept" | "Reject" | "Delete" | "Block" | "DeleteActor";
  object: Request | Authorization | "R" | "L";
  result: Authorization | null;
  // X is another owner on R's server.
  to: "R" | "X";
  // RES-4: a retraction is never refused at a full delivery backlog.
  class: "ordinary" | "retraction";
  outcome: "queued" | "refused";
}

export type Unspecified = "row.listedAs";

export type AuthorizationGet = { status: 200; collection: "C"; member: "L" } | { status: 404 };

export interface Observation {
  row: Row | null;
  collection: "stored" | "absent";
  authorizationGet: Partial<Record<Authorization, AuthorizationGet>>;
  publicShows: boolean;
  // "refused": the Store refuses a suspended L's credential before it reads the row.
  memberDetail: boolean | "refused";
  inCollections: boolean | "refused";
  notified: boolean;
  response: 202 | 503 | "fetch" | null;
  // L's actor Update on suspension and lifting is outside the specification and left out.
  recorded: Recorded[];
  mayAlsoRecord: Recorded[];
  readRequested: boolean;
  unspecified: Unspecified[];
}

export interface Environment {
  consent: boolean;
  slotsFull: boolean;
  held: "lt10" | "lt50" | "at50";
  backlogFull: boolean;
  retractionCapFull: boolean;
}

export interface Envelope {
  type: "FR" | "Add" | "XAdd" | "Rem" | "Upd" | "RemC" | "DelR" | "Instrument" | "Pages";
  request?: Request;
  item?: Item | "IX";
  authorization?: Authorization;
  listing?: { item: Item | null; authorization: Authorization | null; truncated: boolean };
}

export interface Activity {
  type: Recorded["type"];
  object: Recorded["object"];
  result: Authorization | null;
  to: "R" | "X";
  class: Recorded["class"];
  reason: string | null;
}

export interface Step {
  // K* are Kopje's steps, R* and XAdd R's, Drop the network's, Env the environment's.
  action: string;
  // value: "sameTime", a claim in the same millisecond as the row's last change; "newCredential", L's views read with a
  // credential issued after the lifting; "dropped", the Store's claim drops a suspended L's ordinary activity;
  // "superseded", the Store drops the leased head because a later answer to the same inbox was recorded.
  input: { envelope?: Envelope; activity?: Activity; value?: string };
  environment: Environment;
  observation: Observation;
}

export interface Fixture {
  name: string;
  scenario: string;
  goal: string;
  // "<test file>::<test name>" of the replay.
  replayedBy: string;
  steps: Step[];
}

const RECORDED_KEYS: (keyof Recorded)[] = ["type", "object", "result", "to", "class", "outcome"];
const sortedRecorded = (values: readonly Recorded[]): string[] =>
  values.map((m) => JSON.stringify(RECORDED_KEYS.map((key) => m[key]))).toSorted();
const sortedEntries = (record: object) => Object.entries(record).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

export type Actual = Omit<Observation, "unspecified" | "mayAlsoRecord">;

// recorded is compared as a multiset: expected's activities and any of mayAlsoRecord's, each at most once.
export function compareObservation(expected: Observation, actual: Actual): string[] {
  const skip = new Set<string>(expected.unspecified);
  const differences: string[] = [];
  const compare = (field: string, want: unknown, got: unknown) => {
    if (skip.has(field)) return;
    const w = JSON.stringify(want);
    const g = JSON.stringify(got);
    if (w !== g) differences.push(`${field}: expected ${w}, got ${g}`);
  };
  if (expected.row === null || actual.row === null) compare("row", expected.row, actual.row);
  else
    for (const key of Object.keys(expected.row) as (keyof Row)[])
      compare(`row.${key}`, expected.row[key], actual.row[key]);
  compare("collection", expected.collection, actual.collection);
  compare("authorizationGet", sortedEntries(expected.authorizationGet), sortedEntries(actual.authorizationGet));
  compare("publicShows", expected.publicShows, actual.publicShows);
  compare("memberDetail", expected.memberDetail, actual.memberDetail);
  compare("inCollections", expected.inCollections, actual.inCollections);
  compare("notified", expected.notified, actual.notified);
  compare("response", expected.response, actual.response);
  const required = sortedRecorded(expected.recorded);
  const permitted = new Set(sortedRecorded(expected.mayAlsoRecord));
  const rest = sortedRecorded(actual.recorded);
  const count = (values: string[], value: string) => values.filter((v) => v === value).length;
  for (const m of new Set(rest)) {
    if (permitted.has(m) && count(rest, m) > count(required, m)) rest.splice(rest.indexOf(m), 1);
  }
  compare("recorded", required, rest);
  compare("readRequested", expected.readRequested, actual.readRequested);
  return differences;
}

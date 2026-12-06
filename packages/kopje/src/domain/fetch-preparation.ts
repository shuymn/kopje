import type { Db } from "../db/sql";
import { type FetchSigner, fetchSignerOf, instanceDomainOf } from "./actors";
import type { FollowerSigner } from "./follower-signer";
import { type PolicyTicket, ticketFor } from "./instance-domain-blocks";
import { originOf } from "./remote-actors";

// docs/engineering.md, "How a request talks to the Store"; DATA-7, DATA-1.
export type FetchPreparation = { signer: FetchSigner; ticket: PolicyTicket | null };

// Null for this instance's origin: the paths it serves never fetch one, so no key leaves the Store for it.
export function fetchPreparation(db: Db, by: string | FollowerSigner | null, target: string): FetchPreparation | null {
  const domain = instanceDomainOf(db);
  if (domain !== null && originOf(target) === `https://${domain}`) {
    return null;
  }
  return { signer: fetchSignerOf(db, by), ticket: ticketFor(db, target) };
}

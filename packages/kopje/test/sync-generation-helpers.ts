import { MAX_REMOTE_PINS, MAX_SYNC_ATTEMPTS } from "../src/domain/remote-collections";
import {
  COLLECTION_SYNCS_PER_ROUND,
  COLLECTIONS_CAPS,
  NETWORK_CAPS,
  PART_DOCUMENTS,
} from "../src/federation/collections";
import { MAX_REDIRECTS, REQUEST_MAX_FETCHES } from "../src/federation/loader";

// RES-6: each read claim spends at most one round's budget; a generation has the document part's claims,
// MAX_SYNC_ATTEMPTS per read part and one more (moveOpened), and MAX_SYNC_ATTEMPTS per pin row.
export function generationRequests(network: { documents: number; redirects: number }, sends = 1) {
  const networkRequests = network.documents * (1 + network.redirects) * sends;
  const parts = [
    PART_DOCUMENTS.moved * (1 + MAX_REDIRECTS) * sends,
    PART_DOCUMENTS.featured * (1 + MAX_REDIRECTS) * sends,
    networkRequests,
    PART_DOCUMENTS.tags * (1 + MAX_REDIRECTS) * sends,
    PART_DOCUMENTS.collections * (1 + COLLECTIONS_CAPS.maxRedirects) * sends,
  ];
  const documentClaims = MAX_SYNC_ATTEMPTS;
  const readClaims = parts.length * MAX_SYNC_ATTEMPTS + 1;
  const readRound = Math.min(
    REQUEST_MAX_FETCHES,
    parts.reduce((sum, n) => sum + n, 0),
  );
  const pinClaims = MAX_REMOTE_PINS * MAX_SYNC_ATTEMPTS;
  const networkPerRound = Math.min(REQUEST_MAX_FETCHES, networkRequests);
  return {
    readClaims,
    networkPerRound,
    networkPerGeneration: readClaims * networkPerRound,
    networkHealthy: network.documents,
    perCall: COLLECTION_SYNCS_PER_ROUND * REQUEST_MAX_FETCHES,
    perGeneration: (documentClaims + readClaims) * readRound + pinClaims * REQUEST_MAX_FETCHES,
  };
}

export const NETWORK_READ = { documents: PART_DOCUMENTS.network, redirects: NETWORK_CAPS.maxRedirects };

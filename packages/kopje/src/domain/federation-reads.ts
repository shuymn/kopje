import type { Db } from "../db/sql";
import { instanceDomainOf, type NodeInfoUsage, nodeInfoUsageOf } from "./actors";
import {
  type DocumentRequest,
  featureAuthorizationDocument,
  featuredCollectionDocument,
  featuredCollectionsDocument,
  featuredItemDocument,
} from "./collection-documents";
import type { EmojiTag } from "./custom-emojis";
import { localEmojiObjectOf } from "./local-emojis";
import { readOperation } from "./operation";
import { type QuoteAuthorization, quoteAuthorizationOf } from "./quotes";

// The federation GETs' reads, one Store call each; before setup a read answers not_set_up (SETUP-1).

type NotSetUp = { status: "not_set_up" };

type FederationAnswer<O> = NotSetUp | (O & { status: "ok"; domain: string });

function federationRead<I, O extends object>(run: (db: Db, input: I, domain: string) => O) {
  return readOperation<I, FederationAnswer<O>>((db, input) => {
    const domain = instanceDomainOf(db);
    return domain === null ? { status: "not_set_up" } : { ...run(db, input, domain), status: "ok", domain };
  });
}

export const apSite = federationRead<void, object>(() => ({}));

export const apNodeInfo = federationRead<{ now: number }, { usage: NodeInfoUsage }>((db, { now }) => ({
  usage: nodeInfoUsageOf(db, now),
}));

// A quote stamp (VIS-28).
export const apQuoteAuthorization = federationRead<
  { username: string; authorizationId: string },
  { stamp: QuoteAuthorization | null }
>((db, input) => ({ stamp: quoteAuthorizationOf(db, input) }));

export const apEmoji = federationRead<{ id: string }, { emoji: EmojiTag | null }>((db, { id }, domain) => ({
  emoji: localEmojiObjectOf(db, id, `https://${domain}`),
}));

// Refused to a fetcher the owner (for an authorization, also its member) blocks (VIS-33).
type CollectionDocument = { document: string | null };

const serialized = (document: Record<string, unknown> | null) => ({
  document: document === null ? null : JSON.stringify(document),
});

export const apFeaturedCollections = federationRead<DocumentRequest & { page: string | null }, CollectionDocument>(
  (db, input) => serialized(featuredCollectionsDocument(db, input)),
);

export const apFeaturedCollection = federationRead<DocumentRequest & { id: string }, CollectionDocument>((db, input) =>
  serialized(featuredCollectionDocument(db, input)),
);

export const apFeaturedItem = federationRead<DocumentRequest & { id: string }, CollectionDocument>((db, input) =>
  serialized(featuredItemDocument(db, input)),
);

export const apFeatureAuthorization = federationRead<DocumentRequest & { id: string }, CollectionDocument>(
  (db, input) => serialized(featureAuthorizationDocument(db, input)),
);

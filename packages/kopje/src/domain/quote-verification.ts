import { writeOperation } from "./operation";
import { type QuoteVerification, type QuoteVerified, verifyQuote } from "./quotes";
import { storeRemoteStatus } from "./remote-statuses";

// quotes.ts verifyQuote as a Store operation, with remote-statuses.ts storeRemoteStatus bound in.
export const completeQuote = writeOperation<QuoteVerification, QuoteVerified>((db, input) =>
  verifyQuote(db, input, storeRemoteStatus),
);

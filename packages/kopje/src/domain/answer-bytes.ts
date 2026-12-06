import { INBOX_BODY_LIMIT } from "../platform/body.js";

// RES-3's answer budgets. Imports only platform/body.ts, with .js extensions, so test-node/presented-maxima.test.ts can
// load the values on Node.

// RES-3 (docs/response-inventory.md, docs/threat-model.md "Maxima of presented units").
export const ANSWER_BYTES = 8 * 1024 * 1024;

// RES-3 ("Heap at 8 MiB per answer", derived in test/status-bounds.test.ts).
export const STATUS_ANSWER_BYTES = 7_815_168;

// RES-3
export const OUTBOX_BYTES = ANSWER_BYTES - 64 * 1024;

// RES-3: Kopje's and Mastodon's inboxes accept INBOX_BODY_LIMIT; 64 KiB is left for an admitted status's growth.
export const DELIVERY_BYTES = INBOX_BODY_LIMIT - 64 * 1024;

import { INBOX_BODY_LIMIT } from "../platform/body.js";

// RES-3's answer budgets. Imports only platform/body.ts (which imports nothing), with .js extensions, so
// test-node/presented-maxima.test.ts can load the values on Node; code reads them through answer-budget.ts.

// RES-3: the UTF-8 bytes of one answer's JSON; a composite answer's parts share it (docs/response-inventory.md). Every
// atomic item is within 89% of it (docs/threat-model.md, "Maxima of presented units"), so an answer always admits its
// first item.
export const ANSWER_BYTES = 8 * 1024 * 1024;

// RES-3: the budget of an answer that presents statuses. Below ANSWER_BYTES because the Store's heap model holds each
// admitted byte three times ("Heap at 8 MiB per answer"), and a timeline of statuses with tagged_collections at their
// maxima would otherwise pass it: the largest multiple of 8 KiB that keeps that peak SPARE_FLOOR under half the isolate
// (derived in test/status-bounds.test.ts).
export const STATUS_ANSWER_BYTES = 7_815_168;

// RES-3: an outbox page's serialized activities at most; ANSWER_BYTES less a reserve for the collection page the Worker
// builds around them (local-notes.ts getOutbox).
export const OUTBOX_BYTES = ANSWER_BYTES - 64 * 1024;

// RES-3: an activity's UTF-8 bytes as one inbox receives it (deliveries.ts deliveredBytes) at most; a post, schedule or
// content edit is refused past it. INBOX_BODY_LIMIT (the 1 MiB Kopje's and Mastodon's inboxes accept) less 64 KiB for
// the later growth of an admitted status's activities.
export const DELIVERY_BYTES = INBOX_BODY_LIMIT - 64 * 1024;

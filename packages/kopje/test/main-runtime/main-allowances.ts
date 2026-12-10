// Where a statement of main's flows, by main's statement id, may do more than main's literal text because a later
// change gave it a new meaning; every other statement is compared with main's as it is.

// The rows a run of the statement may read beyond main's (expectBeside's rowAllowances).
// The shape mirrors plan-witness.ts's RowAllowance: the Node witness type-checks this module without Workers types.
export const ROW_ALLOWANCES: Readonly<Record<string, { readonly rows: number; readonly reason: string }>> = {
  ba1325440a987793: {
    rows: 2,
    reason: "#1582 D4: the for_bots key lookup; D5: the for_limited_accounts key lookup of a limited notification",
  },
  "8b44729707a6c0d5": {
    rows: 1,
    reason:
      "#1560: author_media_rejected's and media_rejected's guard (REJECT_MEDIA_BLOCKS_SQL, src/domain/audience.ts), one read of its partial index per statement",
  },
  b07f16bdb57732ff: {
    rows: 1,
    reason:
      "#1560: author_media_rejected's and media_rejected's guard (REJECT_MEDIA_BLOCKS_SQL, src/domain/audience.ts), one read of its partial index per statement",
  },
  "1ac3d537002ad41f": {
    rows: 1,
    reason:
      "#1560: media_rejected's guard (REJECT_MEDIA_BLOCKS_SQL, src/domain/audience.ts), one read of its partial index per statement",
  },
};

export const ADDED_STATEMENTS: Readonly<Record<string, { readonly reason: string }>> = {
  "739e8ddbf2166fdb": {
    reason: "#1589 D16: feature_approval.current_user, one read per chunk of the accounts presented to a viewer",
  },
  "4a803b70c2e5aa07": {
    reason: "#1589 D26: a status's tagged collections, one read per chunk of the statuses an answer presents",
  },
};

export const MAIN_PARAMETERS: Readonly<Record<string, { readonly count: number; readonly reason: string }>> = {
  ba1325440a987793: { count: 5, reason: "#1582 D5: the limited flag ?6" },
  caea065fa6952c2a: { count: 6, reason: "#1589: the collection keys ?7 and ?8 (migration 0107)" },
  b32922276dba79b0: { count: 10, reason: "#1589: the collection keys ?11 and ?12 (migration 0107)" },
  "498ac8adb066550d": { count: 3, reason: "#1589 D26: the page flag ?4, a page's statuses read no tagged collection" },
};

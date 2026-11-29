-- Kopje Store schema 0126: the profile directory's accounts, less those that have moved (#1874). Never edit after
-- release (checksummed).
--
--   accounts_directory_active         replace 0021_directory's indexes of these names, with the same columns, over
--   accounts_directory_local_active   the discoverable accounts (all, or the local ones) whose moved_to_account_id is
--   accounts_directory_new            NULL: Mastodon's Account.discoverable leaves out a moved account, and only an
--   accounts_directory_local_new      index term keeps moved accounts out of the window a directory page reads
--                                     (src/domain/directory.ts, RES-7), so they never take a place in it. The
--                                     directory's read names the same WHERE, which SQLite needs in order to match the
--                                     read to these indexes. A local row never holds a move, so the two local indexes
--                                     hold what they held. No other read uses them.
--
-- Cost: each index reads every accounts row once and holds the discoverable, unmoved ones; nothing else is read or
-- written. A file that drops an index cannot declare foreignKeys: 'unchanged' (test/migration-sql.ts), so its upgrade
-- checks every reference of the Store. Measured on the benchmark store of test/bench/migration-cost.ts (its 1,000,000
-- accounts, seeded discoverable and in part moved for this file) in workerd's local Durable Object SQLite: see the
-- CHANGELOG entry of this file.

DROP INDEX accounts_directory_active;
DROP INDEX accounts_directory_local_active;
DROP INDEX accounts_directory_new;
DROP INDEX accounts_directory_local_new;

-- order=active: the newest status first, accounts without one last (NULL sorts first ascending, so last when the
-- index is read backwards), then the newest account.
CREATE INDEX accounts_directory_active ON accounts (last_status_id, id)
  WHERE discoverable = 1 AND moved_to_account_id IS NULL;
CREATE INDEX accounts_directory_local_active ON accounts (last_status_id, id)
  WHERE discoverable = 1 AND moved_to_account_id IS NULL AND domain IS NULL;
-- order=new: the newest account first.
CREATE INDEX accounts_directory_new ON accounts (id) WHERE discoverable = 1 AND moved_to_account_id IS NULL;
CREATE INDEX accounts_directory_local_new ON accounts (id)
  WHERE discoverable = 1 AND moved_to_account_id IS NULL AND domain IS NULL;

// No imports: the cutover's converter loads this module on Node (cli/lib/cutover/kopje-runtime.js).

export const HANDLE_REFRESH_REQUESTS = `INSERT INTO collection_syncs (account_id, due_at, refresh)
SELECT id, 0, 1 FROM accounts WHERE domain IS NOT NULL AND substr(username, 1, 2) = '! '
ON CONFLICT (account_id) DO UPDATE SET refresh = 1;`;

export function requestHandleRefreshes(db: { exec(sql: string): unknown }): void {
  db.exec(HANDLE_REFRESH_REQUESTS);
}

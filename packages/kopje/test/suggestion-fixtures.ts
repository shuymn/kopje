export const SUGGESTION_BASE = 500_000_000_000_000_000n;

export const suggestionAccount = (i: number) => String(SUGGESTION_BASE + BigInt(i));

// None for 0.
export const numbers = (count: number) =>
  `WITH RECURSIVE n(i) AS (SELECT 0 WHERE ${count} > 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${count} - 1)`;

export function remoteAccountsSql(
  from: number,
  count: number,
  options: { discoverable?: 0 | 1 | null; domain?: string; host?: string } = {},
): string {
  const domain = options.domain ?? "remote.example";
  const host = options.host ?? domain;
  const discoverable = options.discoverable === undefined ? 1 : (options.discoverable ?? "NULL");
  return `${numbers(count)} INSERT INTO accounts (id, uri, username, domain, discoverable)
		SELECT CAST(${SUGGESTION_BASE} + ${from} + i AS TEXT), 'https://${host}/users/r' || (${from} + i),
			'r' || (${from} + i), '${domain}', ${discoverable} FROM n`;
}

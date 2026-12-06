// Imports nothing, so that both the Workers suites and the Node suite (test-node/) read it.
export const normalized = (sql: string) => sql.replace(/\s+/g, " ").trim();

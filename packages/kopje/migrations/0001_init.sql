-- Kopje v0.11.0 baseline schema (single migration file until v0.11.0 GA).
-- Rules: every table is STRICT, uses standard FOREIGN KEY ... ON DELETE CASCADE,
-- defines zero CREATE TRIGGER statements, and contains zero custom job-polling tables.

CREATE TABLE IF NOT EXISTS instance_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

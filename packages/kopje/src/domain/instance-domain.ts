import { type ColumnMap, selectSql } from "../db/columns";
import { type Db, storeDomainRow } from "../db/sql";
import { onDomain } from "../platform/instance-host";

export const INSTANCE_DOMAIN_COLUMNS = { value: "s.value" } as const satisfies ColumnMap;
export const INSTANCE_DOMAIN_FROM = "instance_settings s WHERE s.name = 'domain'";
export const INSTANCE_DOMAIN_SQL = `SELECT ${selectSql(INSTANCE_DOMAIN_COLUMNS)} FROM ${INSTANCE_DOMAIN_FROM}`;

export function instanceDomainOf(db: Db): string | null {
  return db.first<{ value: string }>(INSTANCE_DOMAIN_SQL)?.value ?? null;
}

// Read only from the Store's own SQLite; the private field keeps any other module from making a named one (VIS-33).
let named: (name: string | null) => Configured;
let nameOf: (domain: Configured) => string | null;

class Configured {
  #name: string | null = null;

  static {
    named = (name) => {
      const domain = new Configured();
      domain.#name = name;
      return domain;
    };
    nameOf = (domain) => domain.#name;
  }
}

export type ConfiguredDomain = Configured;

export function configuredDomain(db: Db): ConfiguredDomain {
  const value = storeDomainRow(db)?.value;
  return named(typeof value === "string" ? value : null);
}

export function configuredOrigin(domain: ConfiguredDomain): string | null {
  const name = nameOf(domain);
  return name === null ? null : `https://${name}`;
}

export function onConfiguredDomain(url: URL, domain: ConfiguredDomain): boolean {
  const name = nameOf(domain);
  return name !== null && onDomain(url, name);
}

export function instanceOrigin(db: Db): string | null {
  const domain = instanceDomainOf(db);
  return domain === null ? null : `https://${domain}`;
}

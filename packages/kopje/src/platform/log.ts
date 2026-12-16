// Single structured-JSON logging choke-point for Cloudflare Workers Logs.
// All server-side log output goes through logInfo/logWarn/logError so every entry is valid searchable JSON.

export type LogFields = Readonly<Record<string, string | number | boolean | null | undefined>>;

function serialize(event: string, fields?: LogFields): string {
  return JSON.stringify({ event, ...fields });
}

export function logInfo(event: string, fields?: LogFields): void {
  console.log(serialize(event, fields));
}

export function logWarn(event: string, fields?: LogFields): void {
  console.warn(serialize(event, fields));
}

export function logError(event: string, fields?: LogFields): void {
  console.error(serialize(event, fields));
}

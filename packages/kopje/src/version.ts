// The Workers version id of the running deployment: the Worker and the Durable Objects are one script, so every entry
// point of a deployment sees the same id.
export function buildOf(env: Pick<Env, "CF_VERSION_METADATA">): string {
  return env.CF_VERSION_METADATA.id;
}

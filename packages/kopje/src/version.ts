export { PACKAGE_VERSION } from "./platform/package-version";

// The Workers version id of the running deployment: the Worker and the Store are one script, so both sides of a
// deployment see the same id.
export function buildOf(env: Pick<Env, "CF_VERSION_METADATA">): string {
  return env.CF_VERSION_METADATA.id;
}

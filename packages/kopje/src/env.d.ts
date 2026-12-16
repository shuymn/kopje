// Optional runtime secrets, set with `wrangler secret put` and absent from wrangler.jsonc, so `wrangler types` never
// lists them (docs/setup.md).
declare namespace Cloudflare {
  interface Env {
    SETUP_TOKEN?: string | undefined;
    USER_KEK?: string | undefined;
    VAPID_JWK?: string | undefined;
  }
}
interface Env {
  SETUP_TOKEN?: string | undefined;
  USER_KEK?: string | undefined;
  VAPID_JWK?: string | undefined;
}

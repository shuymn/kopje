# Setting up a Kopje instance

Kopje runs on your own Cloudflare account as one Worker, two Durable Object classes (`CoreStore` for SQLite persistence
and `UserStream` for WebSocket Hibernation streaming), one Cloudflare Queue, and one R2 bucket.

## Before you start

1. **Cloudflare Workers Paid plan**: required for SQLite-backed Durable Objects and Cloudflare Queues.
2. **A custom domain on Cloudflare**: attach the Worker to a custom domain or route on your Cloudflare zone (`workers.dev`
   is disabled).
3. **Cloudflare Zero Trust (Access)**: Kopje delegates sign-in and CLI `/admin/*` authorization to Cloudflare Access
   (Zero Trust free tier covers up to 50 users). Create the Zero Trust organization with a login method, and, for
   `kopje-admin`, a service token. The `/setup` wizard then creates the two Access applications itself, with a
   short-lived API token it uses for that one request and does not keep:
   - one protecting sign-in (`/login`, `/settings`, `/oauth/authorize`), admitting the admin, the local accounts and
     the invited emails;
   - one protecting `/admin`, admitting the admin and the service token.

   `/setup/checklist` lists the API token's permissions and the other manual steps.

4. **Secrets**:
   - `SETUP_TOKEN`: random secret (`>= 32` chars, e.g. `openssl rand -base64 33`) used once to unlock `/setup`. Delete
     `SETUP_TOKEN` after setup completes.
   - `USER_KEK`: random secret (`openssl rand -base64 33`) used to AES-256-GCM wrap local account ActivityPub signing keys.
     Store an offline backup copy safely; wrapped private keys cannot be unwrapped without `USER_KEK`.
   - `VAPID_JWK` (optional): ECDSA P-256 private JWK enabling Web Push notifications to mobile Mastodon clients.

## Running the `/setup` wizard

1. Deploy from the `deploy/` template and set `SETUP_TOKEN` and `USER_KEK`.
2. Open `https://<your-domain>/setup` in your browser and enter `SETUP_TOKEN`.
3. Confirm the instance domain, enter your Zero Trust team name and the API token to create the Access applications,
   run the Images, queue, cron and Bot Fight Mode checks, and create the admin account.
4. Remove `SETUP_TOKEN` (`npx wrangler secret delete SETUP_TOKEN`).

Afterwards `/setup` shows the signed-in admin the instance status, where the checks and the Access applications can be
run again.

## Adding accounts

Kopje has no sign-up. Invite an email with `kopje-admin invitation add <email> <username>`, then update the Access
applications from `/setup` so Access admits it; the first sign-in at `/login` with that email creates the account.

## Running the admin CLI (`kopje-admin`)

In your instance repository (`deploy/`), run `npm run admin -- <command>` with the Cloudflare Access service token set
in your shell environment:

- `KOPJE_ORIGIN`: `https://<your-domain>`
- `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`: the service token permitted by your `/admin/*` Access policy

Run `npm run admin -- --help` to list available commands: `health`, `version`, `invitation list`,
`invitation add <email> <username>`, `invitation remove <email>`, `export [--out <path>]`, and `import <path>`.

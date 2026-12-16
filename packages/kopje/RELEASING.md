# Releasing kopje

A tag `kopje-v<version>` on a commit of `main` releases the `kopje` npm package via
[`.github/workflows/release-kopje.yml`](../../.github/workflows/release-kopje.yml):

1. Checks that the tag matches `kopje-v<semver>`, points at a commit on `main`, and has a matching
   `## [<version>]` section in `packages/kopje/CHANGELOG.md` (which becomes the release notes).
2. Verifies that CI (`.github/workflows/ci.yml`) passed on the tagged commit on `main` (`scripts/kopje-main-ci.mjs`), or
   runs formatting, `oxlint`, `knip`, TypeScript checks, and the test suites directly if no passing `main` run exists.
3. Packs the package with the tag's version (the repository keeps `0.0.0`) and verifies the tarball end-to-end with
   `pnpm run check:kopje-package`: manifest, licenses, source map, bundle size (`<= 1024 KiB` gzipped), `deploy/`
   template dry-run, `workerd` boot (`CoreStore` migration, HTTP, static assets, Cron, Queue), `kopje-admin --help`,
   and public TypeScript declarations.
4. Publishes the verified tarball to npm through OIDC Trusted Publishing with provenance (`scripts/kopje-publish.mjs`):
   pre-release versions (`0.11.0-rc.1`) publish under the `next` dist-tag, and stable versions (`0.11.0`) under
   `latest`.
5. Creates the GitHub Release with the changelog section and attached tarball (`scripts/kopje-github-release.mjs`).

No npm token is stored in GitHub secrets: npm trusts `.github/workflows/release-kopje.yml` via OIDC.

## One-time setup

On npmjs.com, as an owner of the `kopje` package:

1. Open the package -> Settings -> Trusted Publisher, and add a GitHub Actions publisher:
   - organization or user: `shuymn`
   - repository: `kopje`
   - workflow filename: `release-kopje.yml`
   - environment: `npm`
   - allowed actions: also allow **`npm publish`** (direct publishing).
2. Complete the first publish within 2 days of adding a new trusted publisher so it does not expire.
3. Under Publishing access, select "Require two-factor authentication and disallow tokens".

The workflow uses Node.js 26 and checks that npm is `>= 11.5.1`.

On GitHub, in repository settings:

1. **Environments**: create `npm` restricted to the tag pattern `kopje-v*` (optionally with yourself as required
   reviewer).
2. **Rules -> Rulesets**: add a tag ruleset for `kopje-v*` restricting creation, update, and deletion to you.

## Releasing a version

1. On a branch, move the `[Unreleased]` notes in `packages/kopje/CHANGELOG.md` under `## [<version>] - <YYYY-MM-DD>`.
   State whether the version adds `CoreStore` SQLite migrations (`migrations/NNNN_*.sql`) and whether instances must
   update `wrangler.jsonc`. If asset sources (`src/web/kopje.css` or `src/client/*`) changed, ensure
   `pnpm --filter kopje assets` has been run and committed. Merge the PR into `main` and wait for CI to pass.
2. Tag the merged commit on `main` and push the tag:

   ```sh
   (
     set -e
     git fetch --tags origin main
     sha=$(git rev-parse origin/main)
     echo "Tagging $sha as kopje-v<version>"
     git tag -s kopje-v<version> "$sha" -m "kopje <version>"
     git push origin kopje-v<version>
   )
   ```

3. Watch `.github/workflows/release-kopje.yml`. If the `check` job fails before publishing, fix the issue on `main`,
   delete the tag, and tag the new commit.
4. Once published on npm, update `kopje` in `deploy/package.json` and `deploy/package-lock.json` (and
   `deploy/wrangler.jsonc` if bindings or compatibility settings changed) so the "Deploy to Cloudflare" button installs
   the new release.

### If the publish or release job fails mid-run

`scripts/kopje-publish.mjs` checks npm first:

- Not on npm: publishes the tarball.
- Already on npm with identical integrity: succeeds idempotently without republishing.
- Already on npm with different integrity: fails (release a new patch version instead).

After a transient network failure in `publish` or `github-release`, choose **Re-run failed jobs** on the existing
workflow run so it reuses the exact tarball artifact uploaded by `check`.

## Versions

Kopje follows semver. Before `1.0.0`, a minor version (`0.x.0`) may contain breaking changes (accompanied by a
migration guide in `docs/`), while patch versions (`0.x.y`) are backwards-compatible.

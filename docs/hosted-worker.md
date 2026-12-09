# Deploy the Turnkey app

A clean app checkout builds the Cloudflare Worker, browser and versions workspace. The Worker opens the project configured for the deployment. House geometry, review files and photos are loaded for the selected project revision. Application deployments and project revisions are independent.

## Deploy a consolidated Worker from GitHub Actions

The `Check viewer` workflow runs the tests for pull requests, `main`, and release tags. A successful push to `main` also deploys its exact commit to the production Worker. GitHub serializes production deployments and skips queued commits that `main` has superseded. Use the GitHub workflow as the production deploy trigger.

Set up a GitHub Actions `production` environment restricted to `main`. Configure its variables as follows.

- `CLOUDFLARE_ACCOUNT_ID` is the account containing the Worker and the private R2 bucket.
- `TURNKEY_COMPATIBILITY_OBJECT` is the private `s3://bucket/key` URL of the pinned compatibility archive. The archive contains `deployment.json`, `legacy-worker.mjs`, and `legacy-wrangler.json` at its root. The deployment profile references the two files by relative path.
- `TURNKEY_COMPATIBILITY_SHA256` is the SHA-256 digest of that archive.
- `TURNKEY_PRODUCTION_URL` is the public website URL displayed in the deployment record.

Set `TURNKEY_R2_ACCESS_KEY_ID` and `TURNKEY_R2_SECRET_ACCESS_KEY` as environment secrets for a read-only R2 credential scoped to the archive bucket. Set `CLOUDFLARE_API_TOKEN` as an environment secret for a separate token with Editor permission on the production Worker. The deploy command verifies that the uploaded version inherited the earlier version's runtime settings and bindings before promoting it.

To verify a deploy, compare the commit in the GitHub Actions run with the `Git <commit>` annotation on the active version in Cloudflare Workers Deployments. The job also logs the exact deployed version ID.

## Connect Git Builds

1. In the app Worker's Cloudflare Builds settings connect this repo, branch `main`. Bind a deploy credential for that Worker.
2. Use Node 22.12 or newer. Set the build command to `npm test && npm run build:worker`, the production deploy command to `npm run deploy:worker`, and the root to the repository root. Set `TURNKEY_DEPLOYMENT` as a build environment variable containing a JSON deployment profile.
3. For non-production branch previews, use `npx wrangler@4.162.0 versions upload --config dist/hosted/wrangler.json` as their deploy command. It uploads an inactive version.
4. Before attaching a production route, deploy to an isolated Worker and exercise an exact project revision. For an upgrade, retain the previous Worker version for rollback. The Git build only changes app code and its bindings.

The following example uses fictional resource names. Each named Worker, external Durable Object namespace and R2 bucket must already exist. New coordinators can use the packaged `templates/hosted-source/project-worker.mjs` entry. Set its `SOURCE_PROJECT_ID` to the project ID. Set its `PUBLIC_BRANCHES` JSON binding to an explicit array of published branch names; the default permits only members. The coordinator resolves public revisions and render outputs from those branches and their ancestry. Configure preview and production in separate profiles.

```json
{
  "name": "courtyard-app",
  "projectId": "courtyard",
  "projectTitle": "Courtyard",
  "projectCoordinator": {"script":"courtyard-project","className":"ProjectCoordinator"},
  "projectAssets": "courtyard-project-assets",
  "sourceOutputs": "courtyard-model-outputs",
  "sessionDirectory": {"script":"courtyard-identity","className":"Accounts","objectName":"directory"},
  "compatibilityWorker": "courtyard-archive",
  "reviewRooms": {"script":"courtyard-review","className":"ReviewRoom"},
  "identityOrigin": "https://courtyard.example",
  "workersDev": true
}
```

`projectCoordinator` supplies revision selection, public output decisions, the authenticated project API and layout editing. `sessionDirectory` is optional for a public-only deployment. Its `getEditorSession` RPC verifies a hashed session cookie against project membership. To preserve existing collaboration sessions, configure `reviewRooms` with their Durable Object namespace. New room creation checks project revision visibility. Sockets return to the original room object for membership and leases. Set `identityOrigin` to the canonical HTTPS issuer to dispatch MCP, OAuth and editor callbacks directly to the session directory. Alternate hostnames cannot issue tokens or accept sign-in callbacks. The optional compatibility service supplies the sign-in page, formerly deployed routes and older exact revisions. Existing installations can retain those namespaces and archives behind a service binding. An installation without a compatibility service returns a missing response for unsupported historical routes.

`routes` accepts Wrangler's routes list. Configure a production route only after staging passes. Keep the original custom-domain Worker available during a cutover that puts the new app on a zone route. Removing that route returns traffic to the previous custom-domain Worker. Configure a single automatic deploy trigger.

For a local build, run `npm ci` and `npm run build:worker -- --profile /path/to/deployment.json`. The generated config and browser assets are in `dist/hosted`. Wrangler bundles the Worker entry from this checkout. The deployment profile contains resource names and public routing configuration. Supply operational credentials through Cloudflare separately.

The production command uploads with pinned Wrangler, reads the version ID from that invocation's structured output and promotes that exact ID to 100%. The build commit is recorded when available. Worker versions deploy application assets and bindings while preserving externally managed routes. For an existing Worker, run `npm run deploy:worker -- --config /path/to/wrangler.json` to use a locally built profile. [Wrangler version commands](https://developers.cloudflare.com/workers/wrangler/commands/workers/#versions-upload)

## Adopt an existing Worker

Deploy onto the existing Worker to preserve its Durable Object namespaces, secrets, archived assets, and custom domain. Supply the existing Worker module and Wrangler JSON configuration from a pinned project release. Store both files in the project's deployment artifact. The module exports the original `default.fetch` handler and its existing Durable Object classes. Set the profile's `name` to that Worker, use that same name in `sessionDirectory.script` and `reviewRooms.script`, and supply these paths in the profile in place of `compatibilityWorker`.

```json
{
  "localCompatibility": {
    "module": "/path/to/release/worker.mjs",
    "config": "/path/to/release/wrangler.json"
  }
}
```

The legacy Wrangler JSON names the existing Durable Object and R2 bindings. Its `assets.binding` is `ASSETS`. The build resolves the app's Durable Object aliases to the existing bindings and embeds its own browser assets in the generated module. The original router continues serving historical files from the existing `ASSETS` binding. The old classes retain their names on the original Worker, so their migration tags are already applied.

Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`, then run `npm run deploy:worker`. The latest upload must be active so the new version inherits its exact assets. The command bundles with pinned Wrangler, uploads the new code with `keep_assets: true` and the existing binding metadata, and promotes the exact uploaded version. The original asset settings and encrypted bindings stay in Cloudflare. [Cloudflare asset upload metadata](https://developers.cloudflare.com/workers/configuration/multipart-upload-metadata/)

Test production and historical views, sign-in and sign-out, an authenticated exact revision, and existing collaboration rooms before retiring the separate app Worker. If a zone route still points at the separate app Worker, remove that route once the combined version is ready so the existing custom domain serves the combined app. Store the previous versions and route configuration with the deployment record.

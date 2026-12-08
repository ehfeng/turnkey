# Deploy the Turnkey app

A clean app checkout builds the Cloudflare Worker, browser and versions workspace. The Worker opens the project configured for the deployment. House geometry, review files and photos are loaded for the selected project revision. Application deployments and project revisions are independent.

## Connect Git Builds

1. In the app Worker's Cloudflare Builds settings connect this repo, branch `main`. Bind a deploy credential for that Worker.
2. Set the build command to `npm run build:worker`, the deploy command to `npx wrangler@4.162.0 deploy --config dist/hosted/wrangler.json`, and the root to the repository root. Set `TURNKEY_DEPLOYMENT` as a build environment variable containing a JSON deployment profile.
3. Before attaching a production route, deploy to an isolated Worker and exercise an exact project revision. For an upgrade, retain the previous Worker version for rollback. The Git build only changes app code and its bindings.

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
  "workersDev": true
}
```

`projectCoordinator` supplies revision selection, public output decisions, the authenticated project API and layout editing. `sessionDirectory` is optional for a public-only deployment. Its `getEditorSession` RPC verifies a hashed session cookie against project membership. The optional compatibility service supplies previously deployed authentication, shared review sessions and legacy exact revisions. Existing installations can retain those namespaces and archives behind a service binding. An installation without a compatibility service returns a missing response for unsupported historical routes.

`routes` accepts Wrangler's routes list. Configure a production route only after staging passes. Keep the original custom-domain Worker available during a cutover that puts the new app on a zone route. Removing that route returns traffic to the previous custom-domain Worker. Configure a single automatic deploy trigger.

For a local build, run `npm ci` and `npm run build:worker -- --profile /path/to/deployment.json`. The generated config and browser assets are in `dist/hosted`. Wrangler bundles the Worker entry from this checkout. The deployment profile contains resource names and public routing configuration. Supply operational credentials through Cloudflare separately.

# Deploy the Turnkey app

A clean app checkout builds the Cloudflare Worker, browser and versions workspace. The Worker can serve a fixed project or route multiple homes through one account directory. House geometry, review files and photos are loaded for the selected project revision. Application deployments and project revisions are independent.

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

## Enable project URLs and signup

Keep the original project ID, coordinator namespace, asset and output buckets, session directory and compatibility service. The original ID resolves old links such as `/?revision=rev-a&scope=room/study`. The existing session directory continues to serve `/api/mcp` and its issuer. Keep the same identity origin. Use separate resources for staging.

1. Pin the release archive and lockfile in the deployment repository. Upgrade the project coordinator using `templates/hosted-source/project-worker.mjs`. Leave `SOURCE_PROJECT_ID`, `PUBLIC_BRANCHES` and source bindings on the original project. New coordinators persist their own identity and start private. Bind `PROJECTS`, `PROJECT_ASSETS` and `SOURCE_OUTPUTS` to the same resources as the app.
2. Create a SQLite Durable Object namespace for `HomeDirectory` using `templates/hosted-source/home-directory.mjs`. Bind its `PROJECTS` to the coordinator namespace. Set `IDENTITY_ORIGIN`, `GOOGLE_CLIENT_ID` and the secret `GOOGLE_CLIENT_SECRET`. Register the exact HTTPS origin plus `/auth/google/callback` with Google. Bind `HOME_DIRECTORY` and the same `HOME_OBJECT` name to the coordinator and app. Keep directory RPCs private.
3. From a trusted migration Worker, register the original ID once with the existing members' verified Google subjects. Check the original coordinator's publication settings against the registration. Registration only writes directory rows. Repeating the same registration preserves later revocations.

```js
const homes = env.HOME_DIRECTORY.get(env.HOME_DIRECTORY.idFromName(env.HOME_OBJECT));
await homes.registerHome({
  id: 'courtyard', slug: 'courtyard', name: 'Courtyard House',
  publicBranches: ['main'], members: [{subject: verifiedSubject, role: 'owner'}],
});
```

Add these fields to the app profile. Both rollout switches default to false.

```json
{
  "homeDirectory": {"script":"courtyard-homes","className":"HomeDirectory","objectName":"homes"},
  "redirectHome": false,
  "allowCreation": false
}
```

Verify the canonical URL and the original revision and room links first. Enable `redirectHome` to send returning members to their last explicit selection. Then enable `allowCreation` for self-service ownership. To roll back, disable creation and the bare-root redirect independently. Keep the directory binding and both coordinator namespaces online so existing URLs, preferences, revisions and grants remain usable. A directory revocation applies to new project-specific requests. Also revoke original membership in the legacy authority and verify that the room service disconnects existing private sockets. Test both operations in staging before promotion.

## Recover creation and the first preview

A repeated create request with the same account and request ID recovers the successful response. After a tab closes during provisioning, submit the same name and slug under the same account. The pending claim resolves to its original ID. Back up the directory database, each coordinator database, and the corresponding project assets and source outputs together. Restore them under their original IDs and object names.

The setup prompt identifies the project. Connection help provides its `/api/projects/<id>/mcp` resource. Grant write access, use `upload_floor_plan` with a prepared PNG (up to 2,000,000 base64 characters), then call `initialize_project` with the verified asset ID, room mapping, measured state, branch and operation ID. Its revision link opens the saved model once the scene is available. Retry a failed preview from that link. A status check reads the current revision without creating a new one.

Run `node --test tests/home-onboarding.test.mjs tests/home-routing.test.mjs tests/native-preview.test.mjs` for the local acceptance checks. They use synthetic homes, SQLite and simulated Google and cloud bindings. For browser checks, set `PLAYWRIGHT_MODULE=playwright-core` and `CHROMIUM_EXECUTABLE` to the installed Chromium binary and run `node --test tests/onboarding-browser.test.mjs tests/hosted-browser.test.mjs`.

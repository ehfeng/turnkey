# Deploy the Turnkey app

A clean app checkout builds the Cloudflare Worker, browser and versions workspace. The Worker can serve a fixed project or route multiple homes through one account directory. House geometry, review files and photos are loaded for the selected project revision. Application deployments and project revisions are independent.

## Source build options

For 0.68.0, upgrade the compiler and project coordinator together. An older coordinator can still hand off deterministic results. An older compiler ignores the coordinator's request to skip unused captures. Neither case changes the strict validation requirement. No MCP arguments or storage migrations are required.

Set these options only in trusted host configuration. They are optional and independent of design inputs.

| Constructor | Option | Behavior |
| --- | --- | --- |
| `createSourceComputeServer` | `inputAssetCache` | Defaults to independent copies, 512 entries and 256 MiB. Set `maxEntries` and `maxBytes` to tune eviction. Only enable `immutableLinks` when all consumers treat every linked file as read-only. Each link shares the cache's file contents. Both modes verify the digest and enforce the per-file size limit. |
| `createSourceComputeServer` and `createCloudflareSourceHost` | `maxInventoryEntries` | Set the same limit at both ends. The coordinator transfers larger sets individually. Compute rejects an oversized inventory. Omitting this option preserves the existing protocol with no additional count limit. |
| `createCloudflareSourceHost` | `checkoutBaseline` | Defaults to false. Enable for a compute service that accepts an additional baseline commit during negotiated checkout. The exact target commit and runtime must still match. |
| `createCloudflareSourceHost` | `outputListing` | Set positive integer `minFiles` and `maxPages` to keep verified positive sizes from a bounded list scan. Every unresolved output gets a separate metadata check. The default uses complete listings or individual lookups. |
| `createSourceWorkingCopies` | `requireEditChanges` | Defaults to false for repositories that need a second lookup. Enable when `editWithChanges` must return the changed paths together with the commit. |

### Shared compute hosts

For a single project, continue using `SourceCompute`. For a shared namespace, compose a private Worker around `createHostedSourceCompute(ctx, env, host)` from `turnkey/source-container`. Delegate only `fetch` and `alarm`. The named export requires 0.68.1 or later. The host supplies three functions.

- `seedEnvironment(ctx, env)` synchronously returns only the generic OS settings and namespace for an approved seed ID, or `undefined` for an ordinary compiler. The runtime checks the derived seed ID again.
- `allowSeedRequest(request)` must return `true` synchronously to permit a request to the seed. Reject requests carrying project credentials.
- `resolveRequest(ctx, env, request)` authenticates every request, including prewarm and requests joining an active compiler. Return `null` to deny access. On success return `{request, env, scope}` with credentials removed from the request and a minimal environment for the verified project. Use a stable nonempty string covering project, repository and remote, runtime, policy and machine settings as the scope. Only a dedicated single-project fallback may use `null`. A different scope cannot join a running session.

Keep the current scope serialization stable across upgrades to reattach to an existing container. Before promotion, verify a rejected request, authorization during startup, credential removal, reuse on a matching scope and reinitialization after configuration changes. The compute Worker can roll forward independently if its Linux runtime inputs and protocol are unchanged.

## Regional project placement

The account directory supplies a [Cloudflare location hint](https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint) when it first opens a new project's SQLite Durable Object. This covers both blank homes and private copies. Cloudflare chooses the actual location and may use a nearby region. A hint gives no residency guarantee. Existing homes stay in place and pending requests keep their original placement choice.

In 0.66.0, an explicit **Home region** or [`create_home` region](project-api.md#connect-a-chat-client) takes priority. **Automatic** on the website first tries the current browser connection. If that estimate is unavailable or the assistant omits `region`, Turnkey uses the creator’s saved sign-in region. Without either estimate, it requests Western North America (`wnam`), the closest supported hint to US West. The assistant’s network never determines placement.

Both estimates use [Cloudflare request metadata](https://developers.cloudflare.com/workers/runtime-apis/request/#incomingrequestcfproperties). Turnkey uses the continent, splits North America and Europe approximately by longitude and uses the country for parts of Asia. The directory saves the first coarse region available at a successful Google sign-in, including for existing accounts. Subsequent sign-ins leave that code unchanged. See [privacy and retention](privacy-and-retention.md#what-the-timers-mean).

Upgrade the Worker hosting `HomeDirectory` to 0.66.0 before the account app. Both use the existing bindings. The directory maintains `home_regions` for creation requests and `account_regions` for sign-in estimates. SQLite triggers enforce cleanup during a rollback. Project coordinators, R2 buckets, Git and preview workers need no changes. Refresh the account tool catalog and verify `region` on `create_home`, including the template variant when enabled.

Regional forms submit to `/api/homes/regional`. Both the website and account MCP use distinct directory actions for regional requests. Older Workers that do not recognize the route or action reject it before opening a project database. Keep the original details and retry once both Workers support the request.

For a rollback to 0.64, roll the app back first. Leave the directory tables and triggers intact. Pending projects with a region use a temporary starter identifier so an older directory refuses to provision them without their hint. Resume after restoring the compatible services. For blank projects, sign in as the creator and open **Create project** at `/new`. For a private copy, reopen **Make a copy** with the original layout.

Check a disposable project and a private copy on a test installation. Retry an interrupted request with the original region choice. The directory reuses the reserved ID and the first automatic hint even if the browser has changed networks. Compare [project access timings](performance.md#compare-regional-placement) before considering a separate migration. Existing projects have no in-place relocation path.

## Browser access checks

For 0.66.1, upgrade `HomeDirectory`, then every project coordinator, including the original project, then the account app. No new bindings, data migration or browser refresh are required. On rollback, revert the app first.

The directory reads the session and current membership together. A viewer page also gets that account's profile and home menu. The result lasts for one request. A signed-in nonmember cannot gain access through a second editor cookie. Older directories that omit viewer information use separate session, membership and menu lookups.

For account sessions, the app passes the verified session digest separately from layout data to the coordinator. The coordinator rechecks the session, project and edit role after upload. The app rechecks the session and membership after revision selection before joining presence. Older coordinators only recheck membership on saves. Upgrade them before relying on sign-out to stop pending saves. Legacy editor sessions retain their existing authorization path.

## First project on the account connector

Deploy the native home coordinator supporting geometry-only initialization, spatial queries and required clearance checks, then the account directory with `supportsAgentSetup`, then the app Worker. A combined backend updates the first two together. Older directories retain project-based tool discovery.

Verify the published catalog with an empty, creation-enabled test account. Follow [first model setup](project-api.md#save-an-agent-authored-model) without refreshing the tool list, inspect the pinned viewer and verify another authorized editor can read and edit the revision. Check that the first catalog lists `query_geometry`, `evaluate_project_edits` and both constraint edits. Evaluate the initial state, verify the same queries after saving, and test a required clearance against conflicting edits on a disposable home. Check the published connector separately from the Worker. See [plugin rollout](chatgpt-plugin.md).

## Permit history

For 0.61.0, upgrade the existing `HomeDirectory` first, then all project coordinators and the account app. The shared directory and projects initialize additive SQLite tables on open. Use the existing `HOME_DIRECTORY` and `HOME_OBJECT` bindings and project alarm. No extra Durable Object, queue service or preview build is required. A custom service without the optional `workHistory` adapter supports private cases only.

Refresh the client catalog. Check [permit history](project-api.md#permit-history-and-review-times) through both project and account MCP. Verify the five tools, the two documentation topics, a private report on a disposable home, a read-only session, and the default disabled sharing setting. Use an isolated test directory for aggregate and removal checks. Keep synthetic observations out of real benchmarks.

## Renovation planner

Deploy the 0.57.0 project coordinators first, including the original project backend and the self-service backend where separate. These supply project tools, SQLite plan storage and the private `productionRenovation` and `productionCalendar` bindings. The account app supplies the combined tool catalog, browser routes and viewer. Deploy it next. Use the existing role-aware home directory for editor-managed calendar subscriptions. The preview compiler needs no changes. Saving a task does not build a scene.

Refresh client discovery and check the account and project catalog versions independently. On a disposable home, verify [the five planning tools and the renovation topic](project-api.md#renovation-planning), confirm a reviewer can read but cannot edit, and verify a saved delivery changes the timeline and calendar. Verify that `preview_site_update` leaves the version unchanged, `record_site_update` returns the new finish, and **Compare dates** matches the saved report. Set a target and a delivery window. Verify that a reviewer can call `show_finish_ranges` and that tightening the window can change the odds without moving the scheduled date. Check `resources/read` for the versioned forecast resource at both MCP endpoints and test inline rendering in a connected chat. Revoke the test link and verify it returns 404. Treat calendar URLs as secrets and exclude query strings from request logs.

## Public homepage and MCP guide

With `homeDirectory` configured and `redirectHome` enabled, signed-out visitors to the identity origin see the homepage at `/`. Returning members still open their selected home. The public setup guide at `/docs/mcp` explains how to connect an assistant to the authenticated account endpoint at `/mcp`. See [Connect a chat client](project-api.md#connect-a-chat-client) for the OAuth flow.

The homepage and `/demo/apartment` show a compact preview of Mallorn House. Share `/projects/mallorn-house` to open the full, read-only project with **Measure distance** and **Fit view**. The link can include the layout, scope and view. For example, `/projects/mallorn-house?layout=table-for-eight&scope=level/main&view=plan` opens the living floor plan with eight chairs.

The Worker build validates both layouts and bundles their synthetic model and catalog in `/app/sample-apartment.json`. Both pages use this bundle without accessing a home or requiring sign-in. Mallorn House has no account project ID or MCP access. If WebGL is unavailable, visitors can switch between stills in the homepage preview.

With `allowCreation` enabled, **Make a copy** carries the selected layout through sign-in. Confirming the form creates a private home with its own project ID, retained geometry, furniture catalog and editable main revision. **Furniture** lets members rearrange items from the catalog and save layouts. The public project stays read-only. The [account connector](project-api.md#connect-a-chat-client) also supports copying the template.

Deploy the native project coordinator with `provisionMallornProject` first, then the directory with `pendingMallorn` and the copy actions, then the app Worker. The combined home backend updates the first two together. An interrupted copy stays private and pending. Reopen **Make a copy** with the same layout and account to finish it. In staging, verify that changing a chair survives reload, the public house stays unchanged and another account cannot open the copy.

After deployment, check `/robots.txt`, `/sitemap.xml` and `/llms.txt` on the canonical HTTPS origin. The sitemap should list `/`, `/projects/mallorn-house` and `/docs/mcp`. Verify the public demo, Mallorn House project, guide and discovery files are identical with and without a session, and keep private home names, links and IDs out of public examples. Submit the sitemap in Google Search Console and Bing Webmaster Tools.

These optional settings serve verification files on the HTTPS identity origin. Set them for the production build and deploy before verifying the property. Keep the values out of source control and leave the files available for repeat checks.

- For a [Google Search Console URL-prefix property](https://support.google.com/webmasters/answer/9008080), set the environment variable `TURNKEY_GOOGLE_VERIFICATION_FILE` to the supplied filename (`google`, 16 lowercase hex digits and `.html`). Check the file at the root and select **Verify** in the owner's account.
- For [IndexNow](https://www.indexnow.org/documentation), generate 16 random bytes as 32 lowercase hex digits. Store them as the production secret `TURNKEY_INDEXNOW_KEY`. Confirm the matching root-level text file serves that key, then submit only changed public URLs. The build embeds the proof in the server-side Worker. Keep the filename out of public links and logs.
- For [OpenAI plugin domain verification](https://developers.openai.com/plugins/deploy/submission#domain-verification-details), set the production GitHub Actions variable `TURNKEY_OPENAI_APPS_CHALLENGE` to the exact token supplied by the portal. After deployment, check that `/.well-known/openai-apps-challenge` returns only that token as plain text on the verified host. If another plugin already uses this path, keep its token and select a different eligible origin in the portal.

### MCP Registry

The hosted [registry manifest](https://github.com/ehfeng/turnkey/blob/main/server.json) describes the account endpoint. Check the guide, icon, OAuth challenge and endpoint before publishing. Registry versions are immutable. Review the name, version and metadata on `main`, then run **Publish to MCP Registry** manually on that branch in the upstream repository. The [publisher](https://modelcontextprotocol.io/registry/github-actions) authenticates with GitHub OIDC. Check the [registry entry](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.ehfeng%2Fturnkey/versions/latest) after the run. A viewer release alone does not require a new listing.

## Enable design requests

1. Upgrade the project coordinator first. Configure its private `DESIGN_REQUEST_OWNERS` JSON binding with one verified account subject per protected project, for example `{"courtyard":"example-owner-subject"}`. Use the same stable subject for browser and MCP authentication. Check membership in the account directory. The designated account manages public design requests. With a home directory, every current project owner with write access can update protected `main`, including direct writes, merges, restores and furniture saves. The coordinator checks `membership(subject, projectId)` on the private directory binding. Without a directory, only the designated account can update protected `main`. Projects omitted from this binding keep their existing permissions.
2. On a host with an account directory, add `"designRequestProjects":["courtyard"]` to the application profile. The app build also accepts the JSON array through the environment variable `TURNKEY_DESIGN_REQUEST_PROJECTS`. Omitting both leaves the public routes disabled. A host wrapping a coordinator can forward its private `productionDesignRequest(name,input,identity)` method to `productionDesignRequest(runtime,env,name,input,identity)` from `turnkey/project-app-coordinator`. The app supplies the verified subject and current membership flag on the private binding.
3. Open **Proposals** in the viewer. **Publish design** copies the current main plan into a new public snapshot. Share the resulting `/design-requests?projectId=courtyard` URL. It exposes names, IDs, room dimensions, walls, openings and placed furniture including product labels. Project records, history, source files, detailed meshes and photo attachments stay outside the copy. Existing branch publication through `PUBLIC_BRANCHES` is independent. Unpublishing withdraws the snapshot from new visits and forks. Existing private copies and their requests remain available.

Check the [account MCP workflow](project-api.md#design-requests) with an account that has no memberships. Use `preview_fork_proposal` and `submit_fork_proposal` for selected changes. Confirm that the contributor can read feedback through `get_fork_proposal` and cannot read the private decision history. The designated owner can decline through `review_fork_proposal` or prepare and accept the latest reviewed candidate with `prepare_fork_merge` and `accept_fork_proposal`. Check that decision summaries, rationales, choices and replacement IDs stay private in both cases.

Upgrade the coordinator and account app together. Verify the authenticated tool list includes `accept_proposal` and `decline_proposal` for [private branch proposals](project-api.md#private-proposals-and-decisions). Check `list_decisions` for both branch and fork outcomes. Start a new creation-enabled account and call `tools/list` once before creating a home. Check that the first catalog advertises `choices` and both replacement arrays, plus the four filters on `list_decisions`. Create a measured room, accept two choices, replace just one and inspect the room and a new proposal for `relatedDecisions`, all without relisting. Clients holding a pre-upgrade catalog may need to refresh.

### Enable MCP Events

1. Upgrade the home directory and then each coordinator serving design requests, including any separate source backend. Bind the same private `HOME_DIRECTORY` and `HOME_OBJECT` on those coordinators. The directory checks the OAuth grant and current membership during delivery. A custom coordinator wrapper must expose private `productionDesignEvent(input)` forwarding to `productionDesignEvent(runtime,input)` from `turnkey/project-app-coordinator` and forward its alarm handler.
2. Keep the owner configuration above. Mirror the app's `designRequestProjects` array as `DESIGN_REQUEST_PROJECTS` in the private directory to enforce the list on active account subscriptions. Removing a project from the app alone stops new account subscriptions. Remove it from the directory list too to stop ongoing account delivery. If the directory binding is absent, existing grants and the coordinator's owner configuration govern delivery. Project-scoped subscriptions always require membership.
3. Push works with the above configuration. For webhooks, set `MCP_EVENT_WEBHOOK_ORIGINS` on each participating coordinator and `mcpEventWebhookOrigins` in the app profile (or `TURNKEY_MCP_EVENT_WEBHOOK_ORIGINS` in CI). Use the same JSON array of trusted HTTPS origins, such as `["https://receiver.example"]`. Use exact origins without paths or trailing slashes. The coordinator enforces its list on every POST, including verification, and refuses redirects. Protect the private coordinator database and backups, which contain callback URLs and signing secrets. Hosts outside Cloudflare Workers must supply a `sendEventWebhook(request)` transport that blocks nonpublic destinations at connection time.
4. Deploy the app last and refresh client discovery. Check [design request events](project-api.md#design-request-events) on a disposable project. Subscribe before submitting a proposal, verify that both deliveries share one event ID, then revoke the grant and confirm delivery stops. Check app and coordinator catalog versions independently.

### Script access in 0.64

Upgrade the project coordinators and the account Worker to the same package. The coordinators supply layout evaluation, edit guards and result schemas. The shared account app serves `/api/v1/` on `IDENTITY_ORIGIN` with `HOME_DIRECTORY`. Existing account OAuth grants retain their scopes. The API uses the same project permissions and private coordinator routing as the account connector. No new database tables or build service are needed. Fixed single-project installations continue to offer their existing project connector.

For [turnkey login](cli-api.md), configure the directory callback below and tell users the port. After upgrading, refresh MCP discovery and check the app version and the selected home's coordinator version independently. Confirm `turnkey api openapi --project-id ID` lists `evaluate_layouts`, then run the [read-only comparison](public-api.md#compare-50-layouts) on a disposable native fixture.

For a local CLI, optionally set `MCP_LOCAL_CALLBACK_PORT` on the OAuth directory to an integer from 1024 through 65535. This adds exactly `http://localhost:<port>/callback` alongside the hosted redirects. With [Claude Code's fixed callback port](https://code.claude.com/docs/en/mcp#use-a-fixed-oauth-callback-port), for example, use `claude mcp add --transport http --callback-port 41551 turnkey https://courtyard.example/mcp` with port 41551 configured on the server. Enable MCP Events in the client and check discovery after signing in.

### ChatGPT directory sign-in

Check the [production OAuth redirect URI](https://developers.openai.com/plugins/build/auth#redirect-url) in the listing's MCP settings. The shared ChatGPT callback works without extra configuration. If the dashboard shows `https://chatgpt.com/connector/oauth/<id>`, copy that exact URL into `MCP_CHATGPT_CALLBACK` on the private home directory. Use the production listing's ID. Leave the setting absent on hosts without a listing.

Deploy the directory and connect the account endpoint in the dashboard. Check that the consent screen names ChatGPT and grants access only to the intended account. Confirm tool discovery after authorization. Changing the setting requires a new registration for the new callback. Keep the existing value while that listing is in use. This setting does not add a callback to any project issuer.

Keep sending the exact account MCP URL as `resource` during authorization and code exchange. If the registered client for this exact callback omits the field, the account issuer uses its single `/mcp` endpoint as the [default resource](https://www.rfc-editor.org/rfc/rfc8707.html#section-2). Explicit values must match exactly. The consent form always submits the resolved URL. Project issuers and clients registered with the shared ChatGPT callback still require the parameter.

## Browser caching

Each visit resolves the requested branch, checkpoint or revision on the server. The HTML stays uncached and preloads published scenes and available review information. In 3D, measured floors and walls can appear before detailed models and lighting controls. Plan and wall links wait for the project's measurement units and wall labels.

The browser can reuse published geometry for 90 days, subject to eviction. The URL includes the project, projection version, logical asset ID and digest of the retained file. On a miss the viewer sends the selected output in the `X-Turnkey-Output` header. The Worker verifies publication and checks the asset against that output's projected scene and file manifest. A new revision that moves a chair can reuse the chair's geometry. Replacing its geometry requests a new file. A previously public file may remain in that browser's cache after publication changes.

The viewer keeps the default center, radius and faded wall IDs for up to 32 recently opened public 3D views in local storage for 90 days. Each entry matches one project, published output and view (house, level or room). It recalculates camera distance for the current viewport and only reuses wall visibility at the same aspect ratio. Manual camera positions, private views, incomplete loads and unsaved edits are excluded.

A new output or unavailable storage starts with the measured walls and floors. When the detailed geometry needs a different fit, the viewer shows the details immediately and eases the camera into place over 200 ms. Reduced motion skips the animation. Orbiting or zooming during loading takes precedence over automatic framing.

On each private reload the Worker checks membership and resolves the selected revision and output before returning the page. The viewer uses a cache key scoped to the current sessions, member, project, revision, output and projection version. With that key in `X-Turnkey-View`, it can read previously verified scene and geometry responses from the browser's HTTP cache using `force-cache`. A matching archived review page uses the same policy for its original scene and direct blob requests. Unrecognized archives keep their existing behavior.

Viewer responses vary by cookie and request headers and have zero freshness lifetime. Ordinary reads revalidate. The key grants no access at the server. Every network request still needs authorization for the exact revision and output, and the Worker verifies the model against the retained manifest. A matching ETag can return 304. Unverified archive fallbacks, unpublished drafts, source files and evidence stay out of this cache. The browser still builds the 3D scene on each load.

Successful account and editor sign-outs send [`Clear-Site-Data: "cache"`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Clear-Site-Data#cache). On HTTPS, supporting browsers clear the origin's HTTP cache, including public models, scripts and styles. This leaves local drafts and the other session's cookies alone. An already open tab can still display what it loaded. The server requires fresh authorization even if a browser ignores the header.

The consolidated Worker gives content-versioned viewer scripts and styles a 90-day lifetime.

The v6 browser projection packs large floating-point mesh attributes as base64-encoded Float32 buffers. The viewer unpacks them before constructing the Three.js scene. The v5 route remains available to open tabs. Direct blob reads, stored projections and project files retain ordinary Three.js arrays. The browser can decode compatible texture images as bitmaps and falls back to the Three.js image loader when needed.

When changing the geometry projection, bump `RENDER_VERSION` in `hosted/browser-geometry.mjs` and review the stored projection version in `hosted/worker-storage.mjs`. To verify a release, leave browser caching enabled and open two successive revisions. Check that the new scene loads, unchanged published files come from the browser cache and changed files draw correctly. The viewer Worker supplies this behavior. The project coordinators and preview compiler need no upgrade. MCP clients continue to resolve revisions through the existing tools.

## Deploy a pinned package

The public `Check viewer` workflow tests pull requests, pushes to `main` and release tags. A successful `main` run uploads one tested package, `turnkey-<version>.tgz`, in the `turnkey-core` artifact. A release tag such as `v0.59.0` publishes the same kind of package under `viewer-v0.59.0`. CI installs the archive in a clean host project, builds a synthetic Worker and exercises its request handler before upload. The run records the exact source commit. Production credentials and deployment jobs belong in the hosting repository.

The managed service uses the private `turnkey.place` repository. You can run your own service from the public package with your own accounts, storage and domain. Keep a copy of the tested archive, its source commit and digest with your deployment. Pin it in your lockfile and install with Node 22.12 or newer. For example, in a clean hosting repository with a `package.json`, the [deployment profile](#connect-git-builds) and an archive under `vendor/`, run

```sh
npm install --save-exact ./vendor/turnkey-0.59.0.tgz
node node_modules/turnkey/hosted/build-worker.mjs --profile ./deployment.json --output ./dist/hosted
```

Use `npm ci` for later builds. Run from the directory containing the profile if it uses relative compatibility paths. Keep the installed package available until deployment because the generated configuration references its Worker modules. Use the [hosted backend templates](../templates/hosted-source/) from the same package. Follow the [release notes](../CHANGELOG.md) for the upgrade order.

Test the build on an isolated Worker with a synthetic project. In the deployment step, set `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` and the full tested commit in `WORKERS_CI_COMMIT_SHA`. To upload and promote that version, run

```sh
node node_modules/turnkey/hosted/deploy-worker.mjs --config ./dist/hosted/wrangler.json
```

Record the returned Worker version and compare the active version's Git annotation with the tested commit. For a first release, check the site, login, an exact project revision and MCP discovery before directing users to the app. For upgrades, retain the previous version for rollback. When adopting an existing Worker, follow the [compatibility instructions](#adopt-an-existing-worker) to preserve bindings, storage and assets.

### Optional application entry

Pass `--host-entry ./application.mjs` to the build command to wrap the standard Worker with trusted routing code. Resolve this path from the build directory. Keep the file outside the output directory. Only the deployment operator should supply it. A project snapshot or a customer's branch must never control this path.

A standalone build calls `createApplication()` and supplies its configured bindings at request time. A [consolidated build](#adopt-an-existing-worker) calls `createApplication(compatibilityFetch, appAssets, forkBindings)` for each request. The third argument contains only the existing `FORK_BUILDS` and `FORK_HOSTS` bindings when present. The ordinary `fetch` environment retains the profile's variables and aliases. Only the legacy handler receives its original bindings. Omit the option to use the standard Worker directly.

An operator can use the entry point to [group MCP catalogs](project-api.md#read-and-edit-project-extensions) by the capabilities of each home.

```js
import { createHostedWorker } from 'turnkey/hosted-worker';

export function createApplication(compatibilityFetch, appAssets) {
  const homeToolGroup = projectId => projectId === 'courtyard' ? 'lighting' : 'standard';
  return createHostedWorker(compatibilityFetch, appAssets, { homeToolGroup });
}
```

## Connect Git Builds

If you prefer a source checkout, connect your own Turnkey repository and deployment branch to the app Worker's Cloudflare Builds settings. Configure only one automatic deploy trigger for a given Worker.

1. Use Node 22.12 or newer. Set the build command to `npm test && npm run build:worker`, the production deploy command to `npm run deploy:worker`, and the root to the repository root. Set `TURNKEY_DEPLOYMENT` as a build environment variable containing a JSON deployment profile.
2. For non-production branch previews, use `npx wrangler@4.162.0 versions upload --config dist/hosted/wrangler.json` as their deploy command. It uploads an inactive version.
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
  "reviewRooms": {"script":"courtyard-review","className":"ReviewRoom"},
  "identityOrigin": "https://courtyard.example",
  "workersDev": true
}
```

`projectCoordinator` supplies revision selection, public output decisions, the authenticated project API and layout editing. `sessionDirectory` is optional for a public-only deployment. Its `getEditorSession` RPC verifies a hashed session cookie against project membership. To preserve existing collaboration sessions, configure `reviewRooms` with their Durable Object namespace. New room creation checks project revision visibility. Sockets return to the original room object for membership and leases. Set `identityOrigin` to the canonical HTTPS issuer to dispatch MCP, OAuth and editor callbacks directly to the session directory. Alternate hostnames cannot issue tokens or accept sign-in callbacks. The optional compatibility service supplies the sign-in page, formerly deployed routes and older exact revisions. Existing installations can retain those namespaces and archives behind a service binding. An installation without a compatibility service returns a missing response for unsupported historical routes.

`routes` accepts Wrangler's routes list. Configure a production route only after staging passes. Keep the original custom-domain Worker available during a cutover that puts the new app on a zone route. Removing that route returns traffic to the previous custom-domain Worker. Configure a single automatic deploy trigger.

For a local build, run `npm ci` and `npm run build:worker -- --profile /path/to/deployment.json`. The generated config and browser assets are in `dist/hosted`. Wrangler bundles the Worker entry from this checkout. The deployment profile contains resource names and public routing configuration. Supply operational credentials through Cloudflare separately.

The production command uploads with pinned Wrangler, reads the version ID from that invocation's structured output and promotes that exact ID to 100%. The build commit is recorded when available. Worker versions deploy application assets and bindings while preserving externally managed routes. For an existing Worker, run `npm run deploy:worker -- --config /path/to/wrangler.json` to use a locally built profile. [Wrangler version commands](https://developers.cloudflare.com/workers/wrangler/commands/workers/#versions-upload)

## Enable Browser Run for 3D stills

Set `"browserRun": true` in the deployment profile to give the hosted app a [Cloudflare Browser Run binding](https://developers.cloudflare.com/browser-run/script/) named `BROWSER`. Leave this field out or set it to `false` to disable the integration. The renderer uses the binding directly and needs no Cloudflare API token in the Worker. The app build includes a standalone renderer at `/app/render-page.js`.

For a consolidated Worker, provision the `BROWSER` binding on the active Worker first. The retained uploader checks the binding name and type before uploading and verifies the inherited settings before promotion. Update the pinned profile in your hosting repository and verify any compatibility archive against its recorded checksum. For rollback, turn off `browserRun` in the profile. The app stops using the binding and the uploader preserves it on the Worker.

Test on an isolated deployment with a synthetic model. Verify an authenticated request returns a JPEG and that unauthorized requests cannot retrieve private renders. Check the viewer with WebGL disabled and check `render_view` in the authenticated account MCP tool catalog. Local Wrangler mode needs a remote browser binding to exercise `script()`. A dry run alone cannot verify a render.

A request must identify a saved revision with retained model output. The app checks project access and resolves that revision before reading a cached JPEG. The renderer receives projected geometry and a trusted app bundle. It has no project credentials. Only members can request 3D stills. Visitors with access to published designs can still use the plan.

Browser Run sessions can be reused for camera changes in the same Worker isolate and expire after 30 seconds of inactivity. The app writes private JPEGs under `turnkey-source/<projectId>/renders/v1/` in the existing `SOURCE_OUTPUTS` bucket. The cache key includes the project, immutable output, renderer bundle, scope, resolution, angle and zoom. Treat only this image prefix as disposable. Configure a lifecycle rule for this prefix if desired. Browser time and object storage count toward your Cloudflare usage.

The renderer sends at most 48 MiB of compressed geometry per view, split into batches for Browser Run. If a view is too large or incomplete, try a single room or the measured plan. A failed render leaves the saved model intact.

Before rollout, verify the browser and both MCP paths on a staging project. Open an exact revision with WebGL 2 disabled, rotate the room, and confirm a second request for the original angle returns the same image. Check that a signed-out request and a request from a different origin cannot read the cache. Using a read-only MCP grant, check `tools/list`, `get_model_documentation` with topic `render_view`, and an actual image for that room. Repeat with the authenticated production connector after promotion. Project coordinators still supply model selection and existing tools. The hosted app adds the new tool, while the source compute service continues building private drafts independently.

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

When the configured `reviewRooms` class belongs to this Worker, the build also enables automatic presence for signed-in members. Each project has a separate named object in the same namespace. The app verifies the origin, account, project membership and selected revision before upgrading `/api/projects/<id>/presence`. The socket shares the member’s display name, selected collaborator icon and a temporary ID. It relays camera samples only to a member following that camera on the same revision. Presence has no saved state. Connections renew after 15 minutes through a fresh access check. Hiding the viewer closes its connection. Existing invitation objects keep their original handler. A remote review service or missing binding leaves automatic presence off.

Test production and historical views, sign-in and sign-out, an authenticated exact revision, and existing collaboration rooms before retiring the separate app Worker. If a zone route still points at the separate app Worker, remove that route once the combined version is ready so the existing custom domain serves the combined app. Store the previous versions and route configuration with the deployment record.

## Enable project URLs and signup

Keep the original project ID, coordinator namespace, asset and output buckets, session directory and compatibility handler. The original ID resolves old links such as `/?revision=rev-a&scope=room/study`. On a host with a home directory, connect clients to `https://<project-domain>/mcp` for the signed-in account. This uses a separate issuer at `/oauth/account`. Anyone who used `/mcp` before the upgrade must reconnect and approve the new scope. No single-home grant acquires access to additional homes. The existing session directory continues to serve `/api/mcp` and its issuer. Existing project-scoped connections also keep their URLs.

For a new directory installation, provision the directory and native project coordinators before the app. When upgrading a 0.70.0 host to 0.72.0, deploy the account app and verify its room card first. Then upgrade the coordinators, refresh catalog discovery and check the selected project's room tools. The combined private entry is `templates/hosted-source/home-backend.mjs`. Retain the SQLite namespaces, Google credentials, buckets and origin. The app calls the directory’s private `authorizeAccount` method on each request, then passes the verified subject and write permission to the selected coordinator’s private `productionMcp` method. Keep both methods off public HTTP routes. The legacy original coordinator must support this method on its internal `/api/mcp` URL. A host without a directory keeps its single-project behavior.

To check the rollout, request `/mcp` without a token on the canonical host. Expect a 401 Bearer challenge pointing to `/.well-known/oauth-protected-resource/mcp`. That document's `resource` must be the full HTTPS URL ending in `/mcp`. Verify the previous connector still works and complete a new sign-in before changing client settings. Keep the same identity origin. Use separate resources for staging.

1. Pin the release archive and lockfile in the deployment repository. Use `templates/hosted-source/project-worker.mjs` for self-service coordinators. An existing deployment can keep its current coordinator and supply a separate `newProjectCoordinator` for new homes. Set `originalConnector` to `"legacy"` when the original coordinator accepts grants only through the existing `/api/mcp` issuer. Other homes use project-scoped issuers. Omit the option when the original coordinator also supports project-scoped grants. Leave `SOURCE_PROJECT_ID`, `PUBLIC_BRANCHES` and source bindings on the original project. New coordinators persist their own identity and start private. Bind `PROJECTS`, `PROJECT_ASSETS` and `SOURCE_OUTPUTS` to the same resources as the app.
2. Create a SQLite Durable Object namespace for `HomeDirectory` using `templates/hosted-source/home-directory.mjs`. Bind its `PROJECTS` to the coordinator namespace that provisions new homes. Set `IDENTITY_ORIGIN`, `GOOGLE_CLIENT_ID` and the secret `GOOGLE_CLIENT_SECRET`. Register the exact HTTPS origin plus `/auth/google/callback` with Google. Bind `HOME_DIRECTORY` and the same `HOME_OBJECT` name to the coordinator and app. Keep directory RPCs private.
3. From a trusted migration Worker, register the original ID once with the existing members' verified Google subjects. Check the original coordinator's publication settings against the registration. Registration only writes directory rows. For an invited member who has not signed in, include their intended role and the SHA-256 digest of their trimmed, lowercase email address in `invitations`. The first Google login with that verified email claims the invitation once. Repeating the same registration preserves later revocations.

```js
const homes = env.HOME_DIRECTORY.get(env.HOME_DIRECTORY.idFromName(env.HOME_OBJECT));
await homes.registerHome({
  id: 'courtyard', slug: 'courtyard', name: 'Courtyard House',
  publicBranches: ['main'], members: [{subject: verifiedSubject, role: 'owner'}],
  invitations: [{emailHash: pendingMemberEmailHash, role: 'editor'}],
});
```

Add the directory to the app profile. When new homes use a separate namespace, set `newProjectCoordinator` as shown below. Otherwise they use `projectCoordinator`. Both rollout switches default to false.

For a consolidated Worker, provision the external directory and any separate coordinator binding on the active Worker before deploying this profile. The retained deployment checks the existing bindings before upload. Historical assets, original room objects and the original project coordinator keep their existing identities. If the existing room service authenticates only original-project editors, set `originalOnly: true` on its `reviewRooms` profile. New homes then omit the room control and keep their room endpoints closed. Deployments with a project-aware room service can share it across homes.

The account flow uses the `__Host-turnkey-account` cookie. The existing editor keeps `__Host-turnkey-editor`. Signing out of the account revokes its directory session and preserves the original editor session. Accounts signed in on version 0.9.1 can continue using their previous token until it expires or they sign out.

```json
{
  "homeDirectory": {"script":"courtyard-homes","className":"HomeDirectory","objectName":"homes"},
  "newProjectCoordinator": {"script":"courtyard-new-homes","className":"ProjectCoordinator"},
  "originalConnector": "legacy",
  "redirectHome": false,
  "allowCreation": false
}
```

Verify the canonical URL and the original revision and room links first. Enable `redirectHome` to send returning members to their last explicit selection. Then enable `allowCreation` for self-service ownership on the website and account MCP. Upgrade the home directory before the app for `create_home`. The account catalog omits this tool while the directory lacks support or creation is disabled. With an account write grant, verify `tools/list` and create a private test home on a staging host. Check that `list_homes` includes its ID and the previous browser selection stays in place. To roll back, disable creation and the bare-root redirect independently. Keep the directory binding and both coordinator namespaces online so existing URLs, preferences, revisions and grants remain usable. A directory revocation applies to new project-specific requests. Also revoke original membership in the legacy authority and verify that the room service disconnects existing private sockets. Test both operations in staging before promotion.

## Private project members

Pin the account app, home directory and native project coordinator to 0.48.0 or later. Deploy the directory and coordinator first, then move all app traffic to the matching version before issuing invitations. Earlier viewers interpret existing members as editors. Keep the role-aware app and directory in place once a project has reviewers. Directory-backed project OAuth checks the current role on every request. The account app passes the selected home's write permission to the coordinator over the existing private `productionMcp` binding. The build service has no membership operations.

On a disposable home, create an invitation through **Project members** or the [account MCP](project-api.md#manage-private-project-members). Verify the catalog producer and version, then verify that an unrelated account cannot open the home and that the invited Google account can. Exercise a read and an attempted write on both MCP routes. Remove the reviewer and repeat the requests with the existing credentials. Existing room and presence sockets authorize at connection time and can stay open after a member is removed.

For original projects with an independent editor issuer, set `ORIGINAL_CONNECTOR=legacy` and `PROJECT_ID` on the private home directory as well as the app. Manage original legacy editors through that issuer. The membership invitation grants access through the current directory-backed surfaces. Legacy archives and separately issued credentials follow the policies of their own services.

## Saved view sharing

Pin the native project coordinators, home directory and account app to 0.55.0 or later and upgrade in that order. Keep the existing SQLite namespace. The directory creates its sharing tables on startup. The account app serves the Share dialog, `/s/<id>` and the account MCP catalog. Keep these paths and `/api/sharing` out of caches. Redact link IDs and query strings from logs. Original project and build services retain their own permissions.

When the original project has its own coordinator namespace, pass that namespace as `ORIGINAL_PROJECTS` and its exact ID as `PROJECT_ID` to `HomeDirectory`. Keep `PROJECTS` pointed at the native home coordinators. Only saved-view revision checks for that ID use the separate namespace. Without `ORIGINAL_PROJECTS`, the directory uses `PROJECTS` for every home. Keep the existing connector settings.

For notifications, configure [Cloudflare Email Service](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/) on the **private home directory Worker**. Check [recipient restrictions and domain setup](https://developers.cloudflare.com/email-service/platform/limits/) for the sending account. Merge these entries into its Wrangler configuration, replacing the example address with an authorized sender.

```jsonc
{
  "send_email": [{ "name": "EMAIL" }],
  "vars": { "SHARE_EMAIL_FROM": "share@example.org" }
}
```

The directory uses its Durable Object alarm to send invitations, requests and decisions. It rechecks outstanding events before delivery, limits each account to 60 notifications per hour and retries failures with exponential backoff. A queued message is not a delivery receipt. Check for exhausted retries in Worker logs. Without either setting, private link copying, public images and manual member invitations remain available. Email invitations and new requests are disabled.

Each account can create 120 new links per hour. Reusing an existing view does not count toward that limit. Each home can have up to 20 active public images. Sharing lists the 100 most recent views and all active public images. Older links still work.

Have an owner sign in again to register a verified address. Requests go to the first owner by join date with an address. All owners can review them. Reconnect the account MCP for sharing consent and verify its catalog separately from the viewer and coordinators. On a disposable staging home, copy a private room link and open it twice as a nonmember. Confirm one pending request and one owner email, approve once, then check the decision email opens the same revision and camera. Test decline, revoked invitations and removed access with the same credentials. Check that a signed-out visitor sees no private preview. Publish an image and revoke it, then check that both its page and JPEG return 404. Existing downloads and third-party previews can remain.

## Home management

As of 0.38.0, deploy the directory and native coordinator before moving all public app traffic to the matching release. After the first [account deletion](privacy-and-retention.md#deleting-an-account), the directory requires current write credentials from the app. Older versions of the app will fail to save profiles and create or select homes. Keep that protection in any rollback.

Pin the same release for the self-service project coordinator, home directory and account app. Upgrade them in that order. The coordinator supplies the current revision link, accepts private render cache writes and verifies and purges native storage. The directory verifies owner roles, holds confirmations and manages project access. The app supplies the account MCP catalog and routes. The viewer and source compiler need no new controls. Refresh the client's tools and reconnect the account to approve home management. Existing grants retain their design permissions. The creation switch only controls new homes.

Use a disposable staging home and the [owner workflow](project-api.md#manage-a-home-as-its-owner) to test rename, archive, restore and confirmed deletion. Verify the account catalog version and the selected coordinator version separately. Check that a read-only grant and an editor cannot manage the home. With an older directory the app hides management tools. An incompatible coordinator blocks deletion at preparation. After using archive or deletion, keep all three services on compatible versions. Older directories can expose inactive memberships and older apps can bypass archive checks on legacy routes.

Archiving blocks new access through Turnkey and suspends project credentials. Restoring may resume unexpired grants and public links. Scoped clients can still revoke their grant during an archive. Already authorized requests, existing downloads, open review sockets and separately operated legacy services have their own lifetimes. For immediate disconnection, close active sessions in the affected room service.

Permanent deletion is available for self-service homes with verified native storage. It removes the coordinator’s SQLite data, scheduled alarm, project uploads, retained assets, saved previews and render cache, along with directory records and project-specific OAuth credentials. It keeps opaque ID and retry records to prevent accidental recreation. Account grants, other homes and shared assets remain intact. Externally registered homes and separate source repositories require their operator's storage workflow. Independent backups, provider recovery history and copies already delivered to clients are outside the purge.

Both storage bindings need list, put and delete access. Check the binding identities before enabling deletion. The coordinator checks a registered upload, retained blob and preview manifest when available. The coordinator writes persistent markers under `turnkey-purge/<projectId>/` before the first native storage mutation in each bucket. Exclude these markers from lifecycle cleanup. They are removed during deletion. For older homes it checks available storage evidence before creating markers. A legacy revision without a manifest requires a successful preview retry using the original output files. If no files can be verified, stop and investigate the original storage bindings. See the [retention review](privacy-and-retention.md).

If cleanup fails the home stays inaccessible. Check the coordinator deployment and bucket permissions, then resume the deletion through MCP. Do not restore a partially purged home. If the last owner was revoked while the home was inactive, a trusted operator can use the directory module’s internal `addMember(subject, id, 'owner')` after verifying ownership. This leaves the home inactive. No MCP or web route can assign ownership.

## Recover creation and the first preview

A repeated create request with the same account and request ID recovers the successful response. After a tab closes during provisioning, submit the same name and slug under the same account. The pending claim resolves to its original ID. Back up the directory database, each coordinator database, and the corresponding project assets and source outputs together. Restore them under their original IDs and object names.

The account connector combines tool catalogs from the original and self-service coordinators. Calls use the selected home’s coordinator. Upgrade both before relying on new tools. If the legacy coordinator is embedded in the compatibility archive, rebuild and repin that archive. The hosted app provides `render_view` separately, and source compute builds previews for drafts.

On a synthetic home, verify `tools/list` and `get_model_documentation` through both `/mcp` and the project endpoint. Check `find_model_objects`, `measure_geometry` and the native `render_room` camera options with read access. Confirm `upload_project_image` requires write access. Verify `search_working_files` on a home with source authoring and bounded file reads. Repeat discovery after deployment, refreshing clients that cached an older catalog.

The setup prompt identifies the project. Connection help shows `/mcp` for all homes. Use `list_homes` to match the name or URL to a project ID and pass that ID to every project tool. Grant write access, read the `setup` documentation example and use `upload_project_image` with a PNG attachment or `imageBase64` (up to 2,000,000 base64 characters), then call `initialize_project` with the verified asset ID, room mapping, measured state, branch and operation ID. Its revision link opens the saved model once the scene is available. Retry a failed preview from that link. A status check reads the current revision without creating a new one.

Run `node --test tests/account-connector.test.mjs tests/hosted-connector.test.mjs tests/home-onboarding.test.mjs tests/home-routing.test.mjs tests/native-preview.test.mjs` for the local acceptance checks. They use synthetic homes, SQLite and simulated Google and cloud bindings. For browser checks, set `PLAYWRIGHT_MODULE=playwright-core` and `CHROMIUM_EXECUTABLE` to the installed Chromium binary and run `node --test tests/onboarding-browser.test.mjs tests/hosted-browser.test.mjs`.

## Investigate slow edits, previews and viewer loads

Use the [agent query and interpretation guide](performance.md) for aggregate Workers Logs queries, deployment checks and measurement boundaries. The public app and project coordinators can have different logging settings.

## Inspect MCP usage

Enable persistent application logs on the public Turnkey Worker or a standalone project Worker serving the connector. In [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/), filter on `event = mcp_tool_call`, then group by `tool`, `scope`, or `outcome`. Use `version` to compare logging Worker releases and `reviewer` to identify authenticated account reviewer traffic. Invocation logs and traces can stay off. To check the rollout, call `list_homes` once through the account connector and `list_branches` once through a scoped connector on a disposable home. Each should emit one event. An account call forwarded to a project is counted at the public boundary.

An event records the tool name, connector scope, Turnkey version, MCP protocol version, elapsed milliseconds and outcome. Use `success`, `tool_error`, `rpc_error` and `http_error` to distinguish MCP results from transport failures. Forwarded streams or large responses can be `unclassified` and still count as usage. Unrecognized and custom tool names are grouped as `unknown`. Arguments, response contents, URLs, credentials and user or project identifiers are omitted. Discovery, notifications and MCP event delivery are outside these counts.

## Diagnose a preview status error

For a "Preview status unavailable" page, note the time and the response's `CF-Ray` header. In the viewer's [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/), filter on `event = preview_unavailable` and match `rayId` or the project and time. Enable persistent application logs on the Worker with query redaction. Invocation logging and traces can stay off.

Check `stage` to locate the failed operation. Selection and status resolve the revision and its output. Inventory reads the pinned review information, visibility checks public access, and model verifies the stored manifest and scene. Archive and page cover compatibility and viewer rendering. A missing file and a digest mismatch have distinct reasons. For an exception, check `errorType`, `upstreamStatus`, `retryable`, `overloaded` and elapsed time when available. The event omits exception text, stacks, cookies, user identity and the request URL. A public request may receive a 404 for the same underlying failure.

## Browser origins

Run `rejectHostedRequest(request, {application:true})` from `turnkey/hosted-request` before dispatching custom routes on the identity host. Return its response if present. The hosted worker already runs this check. Use the default options for API-only entry points. Validate the destination host against your deployment configuration separately.

A sibling host is a different origin even when the browser sends same-site cookies. Browser writes and upgrades with a session need an exact Origin. Normal page navigations, provider callbacks with their own state checks and anonymous published renderer assets have narrow exceptions. Native MCP and HTTP clients may still omit browser headers and must supply the usual credentials. Origin checks never grant access to a project.

Set `IDENTITY_ORIGIN` on the signed preview worker to restrict embedding to the editor. Keep previews on a separate origin. Anonymous sandbox requests still need a valid preview grant.

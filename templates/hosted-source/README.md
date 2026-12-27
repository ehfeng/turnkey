# Hosted source deployment

The project Worker authenticates each API operation with a private membership service. The site service handles the deployment's existing routes. Bind the source factory directly to the existing coordinator when the site already owns its membership, sessions and migration routes. Its source working copies and accepted revisions must share the coordinator's SQLite database.

The project Worker template enables persistent application logs with query redaction. Confirm retention and access for this deployment. Existing coordinators need their own logging configuration. See the [performance guide](../../docs/performance.md) for event definitions and aggregate queries.

1. Create a private Artifacts repository and record the namespace, name, stable repository ID, HTTPS Git remote and initial commit. Keep the published source binding and any captured historical design pins with the project migration.
2. Create private R2 buckets for immutable outputs and the trusted Turnkey runtime. Keep public R2 access disabled. From a Turnkey checkout with its release lockfile, run `node pack-runtime.mjs /path/to/turnkey runtime.tgz`. Put the archive at `runtime/<printed-sha256>.tgz` in the runtime bucket.
3. In the compute configuration, set `SOURCE_PROJECT_ID`, `SOURCE_RUNTIME_SHA256`, `SOURCE_REPOSITORY_ID` and `SOURCE_REPOSITORY_REMOTE`. Deploy the compute Worker with its private Durable Object namespace. The Cloudflare-managed Debian image uses the bundled production dependencies and installs Git if needed. For stills and browser builders, set `SOURCE_BROWSER_RUNTIME` to `chromium`. [Prepare the OS](#compiler-startup) before enabling the project Worker.
4. Give the isolated preview Worker its output bucket, the dedicated HTTPS `SOURCE_PREVIEW_ORIGIN` and a random `SOURCE_PREVIEW_SECRET` of at least 32 characters. Configure its sole route on that origin, separate from editor cookies. The app and preview Worker need the same secret. A signed output capability expires after 15 minutes.
5. Pin the same `SOURCE_RUNTIME_SHA256` on the project Worker and compute Worker. A build from another release is rejected. Configure the project Worker with `SOURCE_PROJECT_ID`, `SOURCE_REPOSITORY_NAME`, `SOURCE_REPOSITORY_ID`, `SOURCE_INITIAL_COMMIT`, `SOURCE_PREVIEW_ORIGIN`, the preview secret and optional JSON array `SOURCE_ENTRYPOINTS`. Bind the private membership service, project asset and output buckets, private compute namespace and private Artifacts namespace. Mount the project routes on the existing authenticated host. Existing deployments can call `sourceHostFromBindings({env,projectId,retained})` from their coordinator and retain the site's original identity flow and legacy URL routing.
6. Confirm an authorized user can edit a source file, build and review an exact version, load its preview and publish to a staging branch. Check that a second account cannot read the first account's unpublished draft and an unauthenticated client cannot open the preview URL on the editor origin.

On a single-project host, connect to `https://<project-domain>/mcp`. Route `/mcp` to the project Worker and configure the identity service for that OAuth resource. The Worker forwards MCP requests internally to the configured `SOURCE_PROJECT_ID`. Existing `/api/projects/<projectId>/mcp` URLs still work. With `HOME_DIRECTORY` bound, the site app handles `/mcp` for the account. Use `home-backend.mjs` to run the directory and native home coordinators together in a private Worker. Bind `HOME_DIRECTORY` and `PROJECTS` to their SQLite namespaces. See the [hosted Worker guide](../../docs/hosted-worker.md#enable-project-urls-and-signup) for the rollout order and required bindings. The Worker always leaves `/api/mcp` with the existing site.

The membership service accepts `POST /project-membership` over the private binding. The request has the original Authorization or Cookie header and a JSON body containing projectId, action and tool. Verify that credential and its resource, membership and required scope. On success return a grant with the stable actor object the existing project uses. Any non-2xx response denies the operation. For OAuth discovery, serve `/.well-known/oauth-protected-resource/mcp` on the site and include its public HTTPS URL in the Bearer challenge. The Worker forwards the `WWW-Authenticate` Bearer challenge from a 401 or 403 response.

For a migrated native model, `turnkey prepare-source` writes `migration.json`, `source-bindings.json` and a bare repository. Import its baseline commit into the private source repository, hash the exact bytes of `source-bindings.json`, and store them at `turnkey-source/<projectId>/bindings/<sha256>` in the private output bucket. Configure `SOURCE_REVISION_BINDINGS` as a JSON object mapping the exact historical design revision ID to that SHA-256. The first working copy reads that verified mapping and carries it through review into the accepted state. A local host can read the two migration files alongside its `source.git` and project database.

## Runtime and preview reuse

The packer uses a fresh production install from the lockfile, with lifecycle scripts disabled. The default target is Linux x64 with glibc. An optional last argument selects `linux-arm64`, `host` for local tests, or `source-only` for the smaller legacy archive. Use a current npm with the target platform packages available. Repack when the lockfile, runtime code or builder policy changes. Never include project files in the trusted runtime.

Startup verifies the archive digest before extraction. Older archives, incompatible platforms and unavailable native bindings use the locked install path. Git and optional Chromium still come from the operating system when absent. Compare archive download time with installation savings on the target host before promoting the runtime.

Roll out the private compute service with its matching coordinator. The coordinator may request an image by an authorized output ID. A warm compute process can render from memory (up to four scenes and 128 MiB total). Across outputs for the same editor and repository, the coordinator sends only the unique file digests missing from these scenes and compute verifies the restored bytes. A cold process receives the complete bundle and renders without accessing Git. An older compute service can fall back to a combined build. Rendering does not produce validation evidence.

The input cache stores up to 512 verified files and 256 MiB per compute process. Entries are scoped to the runtime, repository and project editor. The host checks current project membership of every file even on a hit. Missing or corrupt entries are transferred again. Older hosts send all inputs. Attachments and clean builds bypass input reuse.

### Prepack retained inputs

Set `SOURCE_ASSET_PACKS` to boolean `true` on the project Worker to reuse small inputs across compiler restarts. The template enables this. Direct hosts can set `assetPacksEnabled:false` to opt out. Existing projects fill packs during the first negotiated upload when all inputs are missing. To avoid that first-use cost, run the following in the trusted importer after storing and registering the project's original blobs. Supply the project's retained store and accepted revision state.

```js
import {prepackSourceInputs} from 'turnkey/source-cloudflare';
const counts = await prepackSourceInputs({retained, state});
```

Each pack holds up to 16 nonempty blobs of at most 64 KiB each. The private project bucket stores these derived objects under `projects/<encoded-project-id>/source-packets/`. A pack can survive a runtime change. The coordinator checks project registration, original object sizes and each packed digest before uploading. A damaged or missing pack falls back to originals. Storage writes are best effort. Keep original blobs, and apply an expiry rule to the packet prefix if needed to bound storage. Removing packs only forfeits reuse.

Partial hits, clean builds and legacy compute use the existing transfer paths. Custom stores without packet methods or a complete verified inventory also fall back. Large objects continue to stream. The optimization reduces storage reads. It does not reduce bytes sent to an empty compiler cache.

For standalone signed previews, update the isolated preview Worker to support geometry revalidation. The viewer sends the current signed path in `X-Turnkey-Preview` on a same-origin geometry request. Treat it as a credential and exclude it from logs. The server verifies the grant, expiry, cache scope and output inventory before answering a conditional request. Older preview Workers keep serving the original relative URLs.

For background validation, use the [fast preview option](../../docs/hosted-authoring.md) with the project coordinator. Custom hosts should pass their request lifetime hook as `waitUntil` and long-running local servers can await `drainValidations()` on shutdown. If a host stops mid-check, explicit review resumes validation of the pinned version.

## Room drafts

Set `SOURCE_ROOM_DRAFTS` to the boolean `true` on the project Worker to opt into partial room previews. Enable it only when room builders can run without side effects from skipped builders. Include room assignments on meshes and instances, and scope shared assets through the project's room bindings. Level builders that can supply selected features still run. Omit the flag to retain complete previews.

The optional `SOURCE_DRAFT_DETAIL` object maps mesh IDs to display settings. For example, `{"wardrobe":{"clothingNames":["Shirts"],"clothingSuffixes":["-hooks"]},"tile-wall":{"maxTextureSize":384}}` selects clothing by exact node name or suffix and bounds the long edge of supported embedded PNGs in pixels. Unsupported meshes and images retain their original data. Pin a new runtime digest when changing the configuration. The equivalent options on `createCloudflareSourceHost` and local `sourceAuthoring` are `roomDrafts` and `draftDetail`.

Room drafts can read verified cached parts. They never populate the strict cache or supply a publishable build. See [the MCP workflow](../../docs/hosted-authoring.md) for full previews and review.

## Incremental builds

For a QuickJS room or asset that can run independently, add `export const turnkeyIncremental = 'geometry-v1';` to the module exporting `buildRoom` or `buildAsset`. The room and asset templates include this declaration. Destructure only the inputs you need, such as `{ THREE, roomId, option, furniture }`. Remove the declaration if the builder needs project state, side effects from other builders or shared module state. No Worker setting is required for these builders. Changes to the entry, its imported modules or resolved import paths, the runtime, the job identity, the requested option or the parsed furniture schedule invalidate that builder's cache entry.

For captured projects, the compute Worker accepts `SOURCE_INCREMENTAL_RETAINED` as a JSON array of up to 128 lowercase SHA-256 digests for audited retained source graphs. When the variable is absent or the list is empty, retained builders use the shared runtime. Pin the runtime archive on both Workers. Use a new archive digest when changing policy to invalidate saved previews.

To audit a graph, call `inspectRetainedUnit` in the trusted release's `server/source-part-plan.mjs` with the entry job, exact imported files, aliases and auxiliary inputs. Review the complete graph before adding its `sourceDigest`. A nonempty policy also enables builders that explicitly export `const turnkeyIncremental = 'retained-document-v1'` and pass graph inspection.

Start with independent parts that have the largest `inputBytes` in `profile.builderTimings`. Even a small material change can require copying a large mesh through QuickJS. A retained builder may use `{...material, uuid: THREE.MathUtils.generateUUID()}` to clone a resource. Use the ID only to link resources inside the document. The isolated runtime seeds the sequence per part and the compiler normalizes document-owned IDs. Compare a warm preview with a clean build before expanding the policy.

Retained modules may define a flat palette such as `const paint = Object.freeze({ color: 0x704121, opacity: 0.5 });` at module scope. Use the built-in `Object.freeze` directly on a new object or array of literal numbers, strings, booleans or null. A palette edit invalidates the part and changes the graph digest. Re-audit an undeclared builder after any such change.

Eligible QuickJS builders must depend only on their part arguments and pinned modules. They get an isolated context and no project state. All other builders run together on every compile. The cache is private to the compute process, repository, runtime and editor. The first build after a restart repopulates it. Only successful builds that pass full validation can add entries to the strict cache. Private draft results can seed later drafts in the same preview scope. See [the MCP workflow](../../docs/hosted-authoring.md) for verification.

### Rank expensive rebuilds locally

Save the JSON `profile` or MCP result from one fresh, successful preview in a private location. A saved preview can repeat its original timings. Run the [audit script](../../bin/audit-source-profile.mjs) from the Turnkey package root. It reads only standard input and leaves the project and policy unchanged.

```sh
node bin/audit-source-profile.mjs < private-profile.json
node bin/audit-source-profile.mjs --sort elapsedMs --paths < private-profile.json
```

The first command ranks rebuilt jobs by input bytes and identifies them by selection index. The second prints private source paths and identifiers, so keep its output local. Look for large `shared` jobs to audit and repeated `isolated` misses to investigate for input changes. Builder time excludes input transfer and output serialization. The report counts the last completed attempt per job. Check `omittedBuilderTimings` before comparing totals across builds.

### Reuse across jobs and restarts

The compiler can pass a deferred whole-house preview's raw builder results to one strict successor on the same compute process. This requires the same editor, repository, draft, version, commit, runtime, policy, ordered state and input inventory. The handoff expires after two minutes, with at most four pending entries and 64 MiB total. Isolated QuickJS jobs and shared groups of direct deterministic JSON edits can qualify. A shared group that only assigns literal material values and returns its document can leave large buffer geometry on the host. Unsupported jobs run normally. No draft supplies a strict receipt.

The coordinator and compute service negotiate private persistence during job setup. Compute returns the keys and sizes of strictly validated parts. The coordinator signs an index of up to 128 entries and 32 KiB per editor under the project's private output prefix. The index points only to existing immutable geometry files and unchanged markers. It contains no guest code, placement analyses or draft results. Keep this bucket private. A custom adapter must forward `PUT /jobs/:id/parts` only from the authenticated coordinator. Do not log job bodies, grants or response manifests.

On first use for that editor and policy, a new process can restore those parts, prioritizing larger files. Restore has a three-second budget and writing the index has a one-second budget. A miss, invalid signature, missing file or wrong digest leaves work for the compiler. Secret rotation, a policy change or a new runtime invalidates the index. Clean builds never request or update it. Expiring the index in storage is safe.

## Compiler startup

Upgrade the private compute Worker and its pinned Linux runtime together, then the project coordinator. Keep the two runtime digests in sync. Rebuild any custom private adapter with the new lifecycle code and preserve its project authorization and repository allowlist. The stock template uses one private deployment configuration. Do not replace a shared authenticated adapter with this template.

### Prepare the base

The compute template enables [Cloudflare Container snapshots](https://developers.cloudflare.com/containers/guides/snapshots/) using the `durable_object` scheduling policy, the private `SOURCE_COMPUTE` binding and `SOURCE_OS_SNAPSHOT` set to `"v1"`. The default instance remains `standard-1`. Set `SOURCE_COMPUTE_CPU` to the string `"1"` to use one vCPU with 4,096 MiB memory and 8,000 MB disk.

1. Deploy the compute template with the required browser setting. Use a unique workflow name per deployment.
2. Run `npx wrangler workflows trigger turnkey-prepare-source-os --config compute.wrangler.jsonc` and check that the instance completes with a snapshot ID. The workflow can be retried. A matching base returns the same ID. Without priming, the first request waits for package installation and snapshot creation.
3. From a disposable project, check the first source edit and a still preview against the pinned release. Confirm the compiler rejects a wrong digest before accepting work.

Only a dedicated private Durable Object creates the snapshot. Its clean filesystem contains Git, CA certificates and optional Chromium. It never receives the Turnkey archive, Git credentials, project checkout or user inputs. Each compiler independently downloads, hashes and unpacks the pinned runtime and starts it as an unprivileged user. An unavailable or invalid snapshot falls back to a fresh OS before work begins. On that path one package installer runs alongside archive extraction. A runtime integrity failure stops startup.

Snapshots are in public beta and expire after 30 days without a restore. Change the revision and prime again for base-image or security updates. Browser and Git-only profiles use separate bases. A failed restore invalidates the matching handle. A failed creation backs off for five minutes. To disable snapshots remove `SOURCE_OS_SNAPSHOT` and skip the preparation workflow.

### Start work early

Set the project Worker variable `SOURCE_PREWARM` to boolean `true` after upgrading compute. The new project template enables it. Remove it to disable hints. Hosts using `createCloudflareSourceHost` directly can pass `prewarmEnabled:false`. Custom coordinators can pass a background `waitUntil` callback to the working-copy service. Without the callback or the optional `prewarm` hook the service starts on demand.

Opening a working copy, resuming an unvalidated draft, submitting a file edit or committing draft changes to the model, design or catalog can start the compiler in the background. A validation status poll with a pending or completed result skips the hint. Each coordinator coalesces starts and waits at least one minute between hints. Uncached builds and requested stills can overlap readiness with metadata reads. An unused compiler sleeps after two minutes. Ordinary requests share the in-progress startup and renew the twenty-minute idle timeout. Repeated speculative requests do not renew it. Unused starts can consume billable resources. No new MCP tools or arguments are required.

To prepare for an immediate preview after a release, set `SOURCE_PROJECT_ID` and `SOURCE_RUNTIME_SHA256` on the compute Worker to match the project Worker. After deployment, run `npx wrangler workflows trigger turnkey-prewarm-source-runtime --config compute.wrangler.jsonc`. Wait for the private workflow to complete and check its returned digest before trying the first preview. The workflow ignores trigger payloads and uses the configured private binding. It starts the actual compiler, whereas the separate OS workflow prepares only a clean system image. Skipping this step leaves startup on demand or on an editor hint.

A matching coordinator and compiler can check out the pinned commit while missing assets transfer. An older peer uses the existing build request. Git access remains job-scoped. A fresh blank browser can open while a combined still build compiles or a retained scene transfers. Navigation waits for verified files. Shared draft scene builds continue to serve image and non-image requests independently.

# Changelog

## 0.73.0 (unreleased)

The optional [room designer client](docs/project-api.md#preview-and-approve-a-room-design) supports finish previews, measured cabinet runs, fitted furniture, corrections with retained clearance limits and exact preview approval. It passes tabular room facts and follow-up changes to the agent. The host can acknowledge a verified edit directly.

Native MCP clients can discover `set_wall_finish` in the project edit tools. Single-wall comparisons automatically face the repainted wall unless the caller chose a camera. This release requires upgrading the account tool catalog and project coordinators, refreshing the client tools and verifying a disposable native project before enabling the new client. Upgrade comparison renderers separately for automatic framing. The source preview compiler and working-copy edit vocabulary are unchanged.

## 0.72.0

The optional [room agent client](docs/project-api.md#send-a-smaller-room-to-the-agent) shares repeated room facts, reuses verified geometry across follow-ups and can display a checked result without a second model response. It supports native furniture moves, rotations and static gap checks. The existing session API still works.

Direct MCP clients can request `receiptOnly: true` for one-off edits. On eligible successes the card receives the room through result metadata. The default still returns the room in full. Upgrade the account MCP service and its card first, then the project coordinators. Refresh tool and resource catalogs and confirm the selected project supports the option before enabling it. Pinned viewers, the preview compiler and public v1 HTTP operations are unchanged.

Hosts can stage availability by passing the same optional `roomEditProjects` list of project IDs to `createHostedWorker`, `createProjectAppCoordinator` and any direct `createProjectService` wrappers. An empty list disables the new tools. Omit the option for general availability. Project membership and write access are checked independently. In a mixed account, verify support with `get_model_documentation` on the selected project before calling a room tool.

## 0.71.1

MCP Apps clients can show a [room plan and clearance results](docs/project-api.md#show-room-edits-before-the-agent-replies) when a room edit returns. The card distinguishes saved layouts, hypothetical previews and unchanged rooms. For an explicit save, hosts can optionally show a checked preview while the write is pending.

Upgrade the account MCP service first so it can serve the new card. Then upgrade the project coordinators and refresh both tool and resource catalogs. The card draws locally from the authorized tool response. Pinned viewer pages, the preview compiler and public v1 HTTP operations are unchanged.

## 0.71.0

MCP clients can [preload the selected room](docs/project-api.md#preload-a-room-for-conversational-editing) with `get_room_edit_context` or the `turnkey/room-edit-session` helper. On native designs, try ordered furniture moves, rotations and clearance checks with `evaluate_room_edit`. For an explicit save, `apply_room_edit` checks the final layout and saves a passing change in one revision. Responses include the room for the next turn. Source drafts retain their preview and review workflow.

Upgrade the project coordinators and the account MCP service, refresh the client's catalog and wire preloading into room selection. The viewer, public v1 API and preview compiler require no changes.

## 0.70.0

Saved comparisons now show two matched still images in chat. Scroll over the image or switch A/B below it. Select the image to open interactive 3D in a side panel or full screen where supported. Otherwise the image opens the private Turnkey viewer when available. The selected design and camera carry over into 3D and into copied comparison links.

Upgrade the hosted viewer and its public renderer first, then the workspace and project coordinators. Refresh the MCP tool and resource catalogs. The `compare_revisions` arguments, preview compiler and standalone camera controls are unchanged.

## 0.69.1

The embedded A/B comparison lets you scroll the chat over the room and switch designs immediately. Choose **Explore 3D** to rotate, pan or zoom. **Done**, Escape or moving focus back to the chat restores scrolling and keeps your angle.

This change is limited to the MCP card. Upgrade the hosted viewer bundle before refreshing the card resource and client catalog. The `compare_revisions` arguments and standalone viewer controls are unchanged.

## 0.69.0

In **Versions → Compare options**, choose **A/B comparison** to flip between two saved designs at the same camera. Space switches sides while the switch has focus. Copying the link preserves both revisions even after a branch advances. Opening it requires existing access to the home.

The read-only MCP tool [`compare_revisions`](docs/project-api.md#compare-two-saved-designs) now returns a private viewer link and a 3D comparison card for compatible designs. Drag to rotate, pinch or scroll to zoom and switch between designs without losing your angle. Its optional `roomId` focuses the preview. The full design diff remains available in every client.

Upgrade the app and workspace first, including the public `/app/render-page.js` bundle, followed by the project coordinators. Refresh the client’s tool and resource catalogs. The preview compiler is unchanged.

## 0.68.2

Turnkey checks browser origins before routing requests to hosted and local APIs, including WebSocket upgrades. Signed previews still load in a sandbox. Hosted adapters can use [the same check](docs/hosted-worker.md#browser-origins) before custom routes. The MCP catalog, project format and permissions are unchanged.

## 0.68.1

Shared compute hosts can authorize each request and select an isolated compiler through `createHostedSourceCompute`. The host can now bundle the same container lifecycle as a single-project deployment without patching its source. The Linux compiler, viewer controls and MCP contract are unchanged. See [source build options](docs/hosted-worker.md#source-build-options).

## 0.68.0

Hosted compilers can now use the same verified input cache for independent copies and read-only hard links. A fast preview skips all builder handoffs when its review is already covered. Custom coordinators can configure checkout, output lookup and edit receipts without rewriting package source.

MCP arguments are unchanged. Hosted edits may report Git reuse and fetched bytes. Refresh the source authoring documentation for the optional profile fields. See [host options and upgrade order](docs/hosted-worker.md#source-build-options).

## 0.67.1

Fast whole-house previews skip pairing when a strict check is pending or complete. The legacy path can still save isolated and deterministic results. Upgrade the project coordinator. The 0.67.0 compiler and MCP arguments stay the same.

## 0.67.0

After a fast whole-house preview, strict review can validate the same builder output even when several builders share imports or module state. This avoids running them twice. Placement and surface checks still run. A clean review always rebuilds.

Upgrade the compiler and project coordinator together. MCP arguments are unchanged. Refresh model documentation for the [handoff counters and fallback rules](docs/hosted-authoring.md).

## 0.66.1

Opening a home or the workspace now takes one shared directory call for a signed-in account. Layout saves and live joins take two. Turnkey checks the session and project access again after reading the upload or selecting the revision, so signing out during either step stops it.

This change is limited to browser requests. MCP tools and arguments are unchanged. [Upgrade the directory and project coordinators before the app](docs/hosted-worker.md#browser-access-checks).

## 0.66.0

New hosted projects and private copies use the chosen home region first, then the current browser's estimate, then the first region available at successful Google sign-in. With no estimate, Turnkey requests Western North America (`wnam`) as the US West fallback. Account MCP skips the browser estimate and ignores the assistant's network. Existing homes and pending creation requests keep their original placement.

The account stores only a coarse region code until account deletion. [Upgrade the directory first](docs/hosted-worker.md#regional-project-placement) and refresh MCP discovery for the updated `create_home` guidance.

## 0.65.1

Regional project creation now checks compatibility before reserving a URL. The directory waits for a matching project ID before granting ownership. SQLite enforces region cleanup during rollbacks, and a missing timing measurement no longer blocks project access.

On the website, reopen **Create project** to finish interrupted blank projects. The account MCP tool keeps the same arguments. Retry with the same request ID and region after an interruption. [Upgrade the directory before the app](docs/hosted-worker.md#regional-project-placement).

## 0.65.0

New homes and private copies can request a nearby project database. Choose **Home region** on the website or pass the optional `region` code to `create_home` on account MCP. The website defaults to an approximate region from the browser connection. Cloudflare makes the final placement decision. Existing homes, file storage and the shared account database stay in place.

[Upgrade the directory before the app](docs/hosted-worker.md#regional-project-placement), then refresh MCP discovery. [Project access timings](docs/performance.md#compare-regional-placement) group successful opens, layout saves and presence connections by how placement was requested.

## 0.64.0

The [hosted design API](docs/public-api.md) supports authenticated JSON requests and per-home OpenAPI discovery. [Sign in from the CLI](docs/cli-api.md) with read access by default. Saved logins refresh automatically for API and account worktree commands.

Use `evaluate_layouts` through HTTP or MCP to measure 50 independent alternatives on one native revision and preview up to three with a shared camera. The [agent skill](skills/turnkey-design/SKILL.md) includes a runnable comparison. Setting `expectedHeadRevisionId` on `apply_project_edits` now prevents intervening changes from altering a reviewed choice. Existing callers can omit the guard.

[Upgrade the coordinators and account app](docs/hosted-worker.md#script-access-in-064) and refresh discovery for the new operation, optional argument and shared output schemas. CLI sign-in needs a fixed localhost callback on the OAuth directory. The viewer and source review requirements are unchanged.

## 0.63.0

The compiler transfers large position, normal and color arrays to QuickJS as binary data when that reduces the payload. Each job still sees an independent, writable JavaScript array. Clean builds use the original JSON transfer. When a retained edit changes geometry, assembly can skip encoding the old document if the change survives UUID normalization.

Fast whole-house previews can pass eligible QuickJS results to the strict build of the same draft. Review still checks the geometry, placements and surfaces. Clean builds bypass all of these caches. Independent retained builders with simple frozen material palettes can qualify under the existing policy. Direct material assignments can leave large vertex arrays outside QuickJS on an isolated cache miss or alongside other recognized direct edits.

After a restart, private compute can recover strictly validated parts from existing output blobs. The project coordinator writes one signed index per editor in the private output bucket. A missing or invalid entry falls back to compilation. No drafts, credentials or validation reports are stored in that index.

The existing MCP preview and review tools expose optional compiler work and reuse counts. No arguments changed. See [performance measurements](docs/performance.md) and the [local audit tool](templates/hosted-source/README.md#incremental-builds). Upgrade private compute and its pinned archive, then the project coordinator with the matching digest and the app. Earlier services continue without persistent reuse. Custom private adapters must forward the negotiated parts route to restore geometry.

## 0.60.1

Project history now fetches one page and one extra revision to check for a next page. Branches, nearby revisions, comparisons and revision-specific documentation read less data. Built-in edit batches on the current head copy each affected component once before final validation. The account app checks home roles together and processes forwarded MCP documentation in one pass.

Working copies use fewer repository requests for edits, searches and file batches. The preview service overlaps input checks with job setup and avoids writing a second copy of unchanged output meshes. Clean builds can send small originals together while still reading and verifying every input independently.

HTTP and MCP arguments are unchanged. Upgrade the private compute runtime and the project coordinators with matching runtime digests, then the home directory and account app. Older compute services keep separate Git comparisons and individual clean uploads. The first project open adds a partial SQLite index on initialization events. History checks more distant ancestry as the client pages through it.

## 0.61.0

Agents can [record permit milestones and correct reports](docs/project-api.md#permit-history-and-review-times) in the project’s private history. Hosted projects can estimate the remaining time to a first agency response from comparable reviews in the same installation. Owners can opt into sharing historical and future review timing. Sharing starts off. At least five homes with completed responses must qualify for an estimate.

This release adds five MCP tools and additive SQLite tables in existing coordinators and the shared directory. [Upgrade the directory, coordinators and account app](docs/hosted-worker.md#permit-history) and refresh discovery. Local stores support the two private history tools. The feature leaves the viewer, schedule and calendar unchanged and never submits an application.

## 0.60.0

Agents see [relevant decisions](docs/project-api.md#recording-and-revisiting-choices) when they inspect a room or review a proposal. Both accepted and declined choices appear. Each choice can have its own summary, optional rationale and affected rooms or objects. Without explicit choices, Turnkey derives the decision's scope from the changes. Replace a specific choice or several decisions together. Filter history by room, object, target branch and outcome.

The project viewer shows individual choices in decision history and matching choices during branch review. Agents record choices through MCP or HTTP. Upgrade project coordinators and the account app together. An empty creation-enabled account gets the new arguments on its first tool listing. A client caching an older catalog may need to refresh it.

## 0.59.0

Each successful push to `main` publishes the tested `turnkey-core` archive. The private `turnkey.place` repository owns production deployment. Self-hosters can [deploy the same package](docs/hosted-worker.md#deploy-a-pinned-package) with their own Worker profile and credentials. The optional [application entry](docs/hosted-worker.md#optional-application-entry) lets a trusted host wrap routing and group MCP catalogs. It adds no MCP tools or storage migrations.

Native projects can store [versioned extensions](docs/project-extensions.md) in the existing SQLite history. Install trusted definitions per project to enable extension edits. In MCP, read the `extensions` topic with `get_model_documentation`, then use `evaluate_project_edits` and `apply_project_edits`. Refresh discovery after updating project and account Workers. The merge dialog and MCP accept whole source or target entries for extension conflicts.

Full-state writes preserve omitted extensions and legacy components. New top-level project components require core support. Builds without a compatible handler block changes to an extension and its declared dependencies. Upgrade every writer before enabling extensions. Source-backed projects retain the data through edits. Builders and public viewers omit the payload.

This release also checks revision versions, preserves imported provenance, validates furniture fields and room associations, and strengthens patch and backup verification. Rehearse upgrades on a restored copy. Project routing and membership are unchanged.

## 0.58.0

Branch reviews and public design requests are now [proposals](docs/project-api.md#private-proposals-and-decisions). Acceptance records a project decision alongside the merge. Declining records a decision and leaves the model unchanged. Both require a short summary. Include a rationale whenever you know the reason. It is optional. Ordinary edits, including direct saves to main, work as before.

Agents can discover the review tools on a new creation-enabled account, discuss a proposal, revise it and read the project's decision history. Use `accept_proposal` in place of `commit_merge`. The old merge names also require a summary. Existing fork links and event names still work. Prepare older branch plans again before deciding. Past revisions stay intact and receive no inferred decisions.

Upgrade project coordinators before the account connector and viewer. Refresh clients that cached an older tool catalog. Project decision history is separate from room records saved by `record_decision`.

## 0.57.0

Plan renovation work, permits and deliveries in the shared project. Ask a connected assistant to preview or record a site report and explain what changes for move-in. Select a task in chat or **Renovation plan** to inspect the measurements, dependencies and distribution behind the forecast. The read-only `show_finish_ranges` tool shows the current plan without logging a report.

Editors can set a target, record supplier windows or enter timing offsets. With two or more comparable measurements, the forecast can learn a labor range. [Model assumptions](docs/project-api.md#finish-ranges) apply to both views. Calendar downloads and revocable subscription links are viewer-only. Turnkey does not submit permit applications, book crews or place orders.

Deploy the [project coordinators and account app](docs/hosted-worker.md#renovation-planner) and refresh MCP discovery.

## 0.56.0

Hosted editors can start the compiler while resuming an unvalidated draft or preparing changes. The private runtime workflow can also warm a pinned release before the first preview. Small retained inputs can share verified packets across compiler restarts.

Upgrade the [compute and project Workers](templates/hosted-source/README.md#start-work-early) together. The existing MCP `preview_working_copy` and `review_working_copy` tools can return startup, transfer and input-cache counters under `profile.host`. See `get_model_documentation` with topic `source_authoring`. No new MCP arguments are required.

## 0.55.0

**Share** copies a private link to the current revision, room and camera or plan. Owners can email invitations, approve or decline requests, manage access and publish a revocable image of a saved view. Can view and Can edit apply to the whole project. Can edit allows design changes without membership administration. Existing admins and legacy editors keep their permissions.

Account MCP adds [saved links and sharing management](docs/project-api.md#share-a-saved-view). Accepting invitations, requesting access and capturing public images use the viewer. Upgrade the native coordinators, private directory and app, [configure email](docs/hosted-worker.md#saved-view-sharing) and sign in again. Reconnect the account connector to approve sharing and refresh its catalog.

## 0.54.0

The first account tool list now covers model setup, evaluation, object lookup, measurement, editing and preview. Agents can check and save a 3D room from measurements alone. An attached PNG is optional.

On native models, `query_geometry` measures furniture gaps and wall spans and lists wall relationships. `evaluate_project_edits` checks initial geometry or an edit batch without saving. [Clearance rules](docs/project-api.md#check-geometry-and-save-clearance-rules) can warn or block changes, including concurrent saves and merges. Doorway checks cover the threshold only. Source projects retain their working-copy review workflow.

[Upgrade the project coordinator, directory and app Worker](docs/hosted-worker.md#first-project-on-the-account-connector) in that order. Update the published connector catalog separately. A client caching a pre-upgrade catalog may need to reconnect once.

## 0.53.0

After a whole-house preview, `preview_working_copy` can render a room image from that same scene. Set `view.reuseHouseScene` and `view.includeStill` to true, supply `view.roomId` and keep the same background validation setting. Hosts without a compatible scene fall back to the usual room preview. Existing calls keep their current behavior.

Drafts can reuse verified document checks from successful strict builds. Independent retained builders that clone materials using a Three.js resource UUID can opt into incremental compilation. Review and enable each eligible project builder separately.

Upgrade the compute runtime and the project coordinator, pin the same runtime digest on both and refresh the MCP catalog. Existing project files and saved scenes remain usable.

## 0.52.0

Signed-in project viewers report how long a design takes to open and how often animation frames stall. Hosted coordinators log edit times, geometry reuse, preview waits and build phases. See [production performance](docs/performance.md) for a read-only Cloudflare query and rollout checks.

Update the app Worker for viewer measurements and each project coordinator for edit and build measurements. Enable persistent application logs on the emitting Workers with query redaction. No compute upgrade is needed. These are operational measurements. The design MCP tools and permissions are unchanged.

## 0.51.2

In dollhouse view, zooming or orbiting past a recessed room keeps its far wall and attached fixtures visible. Walls with a known exterior side fade only when viewed from outside. This viewer-only fix leaves project files and MCP tools unchanged.

## 0.51.1

Every current project owner with write access can now save to protected `main` and merge alternatives in directory-backed projects. Admins, editors and reviewers cannot update protected `main`. The designated account still manages public design requests. Standalone projects retain their designated owner check.

Upgrade the project coordinator for both viewer and MCP writes. Check `list_branches` with `includeAccess: true` to see the current grant. No schema or storage changes are required.

## 0.51.0

Open a private draft while Turnkey validates the complete design. Use `turnkey worktree preview --fast` or pass `view.backgroundValidation: true` to `preview_working_copy`. Check `validation.status` with `get_working_copy` and use `review_working_copy` for the full result and required report ID. Existing preview calls keep their placement checks.

The room and asset starters now reuse unchanged geometry across revisions. Existing independent QuickJS builders can [opt in](templates/hosted-source/README.md#incremental-builds). Signed previews revalidate cached meshes, and hosted still renders transfer only missing files from recent scenes.

For hosted use, update the isolated preview Worker, private compute runtime and project coordinator. Pin the same runtime digest on compute and the coordinator. The coordinator supplies the source tools and edits. Refresh the account MCP catalog after upgrading. Existing project files and saved outputs remain usable.

## 0.50.2

Saving an edit, comparing versions and merging a draft take less time. Preparing a merge no longer runs more database queries as a project's history grows. Moving furniture uploads only the changed scene to a native preview and reuses its geometry files. Following someone's camera draws each view once. Closing comparison panes frees their graphics memory, so the main 3D view stays available after many comparisons.

Features, permissions, saved history and MCP tools are unchanged.

The app Worker supplies the viewer and page changes. Update the project coordinators for faster saves, merges and native previews. Bindings and stored data are unchanged, so they can be updated in either order.

## 0.50.1

Furniture changes saved in the browser now pass through the same project service and write authorization as MCP edits. Permissions, saved history and the editor's messages are unchanged. This change is internal to the browser editor. MCP tools are unchanged.

Update the project coordinators to apply it. The private binding between the app and its coordinators is unchanged, so they can be updated in either order.

## 0.50.0

Hosted projects open with a full-window 3D view. Select the project name to navigate the house, edit furniture, review versions or share a session. Open **View controls** in the lower right for 3D, Plan, measurements, walkthroughs and Fit view. Live participants remain visible. Escape closes the active menu before it changes the view.

When `main` changes during a review, members see **New design available** and can choose **View latest**. Other branches offer a quieter **Latest main** link. The viewer stays on the selected revision until you switch.

This is a viewer-only change. MCP tools and permissions are unchanged. Embedded viewers retain their existing navigation unless they supply the optional `navigationMenu` elements.

## 0.49.0

Share the address from the browser while walking through a design. The URL fragment updates with the camera, and opening the address restores the saved view. History and Previews keep the walkthrough fragment. This change is viewer-only.

## 0.48.0

Open **Project members** to invite someone to a private home. Owners manage admins and reviewers. Admins can edit the design and manage reviewers. Reviewers can open private versions and ask their connected assistant about the design. Recipients claim their invitation by signing in with the invited Google address.

On the account MCP, use `invite_home_member` to create an invitation and share its link. Owners and admins can also list members and manage access according to their roles. Reconnect the account to approve the membership permissions, then refresh tool discovery. See the [rollout steps](docs/hosted-worker.md#private-project-members).

## 0.47.1

Opening or switching review History and Previews keeps the walkthrough link in the address bar. Going back or forward between those panels keeps your current camera. This fix is viewer-only.

## 0.47.0

Use **Copy walkthrough link** to share your position, viewing direction and zoom. Opening the link starts a walkthrough from that view in the selected design. The camera pose lives in the URL fragment. This feature is viewer-only.

Hosted `/edit` responses send `X-Robots-Tag: noindex` so search engines can crawl the sign-in URL and exclude it from search results.

## 0.46.0

Choose **Make a copy** on the public Mallorn House project to start a private project with the layout you’re viewing. Open **Furniture** to move pieces, save changes or try an alternative. Each copy includes all three levels and furniture from both layouts. The public house stays read-only.

On supported account hosts, MCP clients can use `create_home` with `template` set to `mallorn-house` and an optional `layout` of `fireside` or `table-for-eight`. The returned project is already initialized. Update the native project coordinator, then the home directory, then the app Worker. Refresh the account tool list after rollout.
## 0.45.1

Open the public Mallorn House project from the homepage to measure distances and fit the view. The link keeps the selected furniture layout, floor and view. The project is read-only and runs in the viewer without sign-in or MCP access.

## 0.45.0

Choose one of twelve line-drawn animal faces in **Account**. Your selection saves to your account and appears in live collaborator bubbles and shared reviews. Choose **Initials** to reset it. The account menu gives **Save name** a filled button.

This feature is viewer-only. Update the home directory before the hosted viewer and project presence service. Invitation services that advertise live icon updates apply changes during the review. With an older invitation service, rejoin to share the new icon.

## 0.44.5

The homepage now introduces Mallorn House with “One room to seat them all.” The new copy highlights how to try furniture layouts in 3D. This viewer-only change leaves MCP tools unchanged.

## 0.44.4

The homepage demo, Mallorn House, wraps three pale timber pavilions around a sectioned trunk. Select a floor to lift its roof and inspect the layout around the trunk. Choose **Make room for the Fellowship** to swap the fireside seating for a round table set for eight. The public demo runs in the browser without MCP or project access.

## 0.44.3

Dollhouse cutaway follows exterior wall spans around outdoor rooms, stairs and recessed spaces. Interior spans stay opaque. Finishes, windows and mounted fixtures follow their host. Reload the updated hosted viewer. Retained source previews pick up the cutaway when rebuilt with this package.

Optional wall `classification` and room `outdoor` fields override inference. The coordinator exposes them through the existing wall and room operations and model documentation. Update the coordinator and refresh MCP discovery to use those overrides from an MCP client.

## 0.44.2

`get_model_documentation` groups available MCP tools by workflow. The overview points agents to home selection, inspection, the applicable edit path, and review or publication. Individual tool schemas stay at their existing topic names.

The hosted MCP endpoints emit one structured usage event per named call with the tool, scope, package and protocol versions, elapsed time, outcome and reviewer flag. The event omits arguments and private project data. Deploy the public Worker for telemetry and update the project coordinators for their workflow guides. See [Inspect MCP usage](docs/hosted-worker.md#inspect-mcp-usage).

## 0.44.1

Explore a compact elven treehouse on the homepage. Select the living floor, loft or lookout deck, and use **Move the sofa** beside the layout comparison. Exterior walls fade when they block the view into a room. The public demo runs in the browser without MCP or project access.

## 0.44.0

Focus the interactive dollhouse and use the arrow keys to orbit. Left and right rotate around the model, and up and down change the viewing angle. This is a viewer-only shortcut.

Reload the hosted viewer to use the shortcut. Retained source previews pick it up when rebuilt with this package.

## 0.43.0

The hosted interactive viewer automatically shows other signed-in members looking at the same project. Select someone on the same revision to follow their camera. Public visitors stay private. Shared cursors, presentations and furniture drafts still require an invited review.

This is a viewer-only feature. Deploy the consolidated app with its local review room binding and reload both viewers. External invitation services keep their existing behavior. MCP tools, the project coordinators and preview builds are unchanged.

## 0.42.0

Live participants appear as colored initials at the top right of the header in shared reviews and project walkthroughs. Select another person to follow their camera. An eye icon and the leader’s name sit on the matching top border of the viewport. On phones, the review header groups project actions below the title and participants. Camera tools share a compact toolbar at the bottom of the view. Select the same bubble or the name on the border to stop. Room-wide steering still works independently.

This feature is viewer-only. Both participants need an updated viewer. Review rooms use the existing targeted relay. Project walkthroughs retain their two-person, same-room scope. MCP tools and permissions are unchanged.

## 0.41.2

The account MCP instructions now explain that Turnkey can plan furniture layouts but cannot place orders, arrange delivery, handle payments, book contractors or control devices. Assistants should never collect payment or shipping details for Turnkey. Deploy the account app and rescan the directory listing. Tool schemas, permissions and the project coordinators are unchanged.

## 0.41.1

The signed-out homepage introduces renovation planning with an interactive sample apartment. **Move the sofa** switches layouts and **Put it back** restores the original. This change is browser-only. The demo has no MCP access.

## 0.41.0

The [reviewer login](docs/reviewer-setup.md) can grant the configured ChatGPT listing a separate Maple House copy for each connection. Reviewers can use `create_branch` and `apply_project_edits` on alternatives. The main plan stays read-only. Copies reset after 24 hours. Existing grants and personal accounts are unchanged.

Deploy the account app before the home directory and native coordinators. No change to the viewer or compute service is required.

## 0.40.0

In walkthroughs, ↑ and ↓ now tilt the view up and down. Use ← and → to turn and WASD to move at the same speed as before. This change is viewer-only and leaves MCP tools unchanged.

## 0.39.2

If the [configured ChatGPT directory client](docs/hosted-worker.md#chatgpt-directory-sign-in) omits the OAuth resource when starting sign-in or exchanging a code, the home directory uses its single account MCP endpoint. Empty, repeated and incorrect targets still fail. The consent form includes the resolved resource. Other clients, project issuers, permissions, tools and the viewer are unchanged. Upgrade the home directory to enable this behavior.

## 0.39.1

The account MCP server can accept the [exact ChatGPT callback for a directory listing](docs/hosted-worker.md#chatgpt-directory-sign-in). Upgrade the home directory and set `MCP_CHATGPT_CALLBACK` if the dashboard supplies a per-app address. Existing clients keep their original callbacks. Project logins, MCP tools and the viewer are unchanged.

## 0.39.0

An optional [reviewer sign-in](docs/reviewer-setup.md) gives independent reviewers read-only access to a synthetic Maple House. They use the same account OAuth and MCP endpoints. Their grants cannot reach other homes, manage accounts, access shared design requests or subscribe to events. The sample link opens an authenticated summary with measurements from the saved project. Normal Google sign-in and existing MCP permissions remain available.

Deploy the account app before enabling the reviewer credential on the updated home directory. Keep it disabled when rolling back. No new MCP tool, keyboard shortcut or viewer deployment is required.

## 0.38.0

Signed-in users can delete their Turnkey account from the account menu. This browser-only action requires a separate confirmation. Resolve sole ownership first, including archived homes. Shared homes and their history stay available to other members. Accounts tied to the original external project may need operator help.

Deploy the home directory and project coordinator before the web app. Account deletion revokes directory sessions and grants. It adds no MCP tool or keyboard shortcut. A deployment can now show a separate support address in the public connector guide and terms.

The public account site can serve approved privacy and terms pages. They stay disabled until the operator supplies reviewed settings. The reviewer setup script creates and verifies a synthetic Maple House on a dedicated empty account. The same test runs against the packaged MCP service.

Managed home deletion now checks storage identity for interrupted writes. Unverified storage can block deletion. Preserve the original storage bindings when upgrading the project coordinator. Read the [retention and rollout notes](docs/privacy-and-retention.md). The MCP tool names, permissions and input schemas are unchanged.

The [ChatGPT directory package](docs/chatgpt-plugin.md) uses the hosted account MCP with OAuth. CI prepares a versioned ZIP for review. The public guide explains directory installation and custom connections. The app Worker can serve an optional OpenAI domain challenge.

MCP annotations now flag public sharing, contributor messages and destructive edits, and distinguish additive changes. Roll out the updated project coordinators and account app, then check the published tool scan. Existing permissions are unchanged. The viewer and preview compiler need no update for these descriptors.

## 0.37.0

A measurement correction can reuse the last accepted geometry even when a newer placement check would flag an unrelated asset. The revision keeps its own records, evidence, review and history. Source builders that read changed values, uncertain dependencies and changes to geometry or collision inputs still require a verified build.

Use `update_catalog_asset` in `edit_working_model` or `apply_project_edits` to replace an asset’s `placementEnvelope`. Omit `solids` to use the measured enclosing box. The operation preserves the asset ID, mesh and instance poses. Preview and review source changes to verify the new envelope and contacts.

Upgrade the private source compiler and project coordinator together, including the self-service coordinator for native homes. Refresh the hosted app and MCP tool discovery. See [hosted authoring](docs/hosted-authoring.md#record-only-revisions) for host support and fallback behavior.

## 0.36.0

Home owners can use the account MCP to rename a home, change its URL, archive it or restore it. Call `list_homes` with `includeArchived: true` to see roles and recover archived homes. An archive suspends access while keeping revisions and files.

For a Turnkey-managed home, `prepare_delete_home` issues a ten-minute confirmation. The owner must sign in to Turnkey and enter the exact phrase on the approval page before the assistant can call `delete_home`. Deletion is permanent. Externally registered projects do not support this operation.

Upgrade the self-service coordinator, home directory and hosted app in that order, then refresh MCP discovery. Reconnect the account to approve home creation and management. Earlier grants keep their original permissions. See the [deployment notes](docs/hosted-worker.md#home-management) for storage, recovery and compatibility limits.

## 0.35.0

The account MCP now offers `create_home` on hosts that allow home creation. With write access you can create a separate private home, including your first one. Existing designs and the website’s home selection stay unchanged. Refresh the tool list after creation and use the returned project ID to set up the model.

Upgrade the home directory first and then the hosted app. Project-only connections remain limited to their original home.

## 0.34.0

Hosted draft previews can reopen a matching scene and still across working copies for the same editor. The coordinator verifies retained files and registered inputs. The compiler reuses eligible geometry on edits, runs validation again, and loads a smaller Three.js math module for compatible isolated builders. Draft-only results cannot authorize publication. Small input transfers are batched when both services support it.

Still captures fit the camera before drawing and reuse the standard reflection texture. Interactive navigation is unchanged. Existing MCP preview tools and arguments continue to work. See `source_authoring` for reuse indicators. Upgrade the project coordinator and source compiler with the same pinned runtime to enable all five changes.

## 0.33.1

Set a **Display name** in the hosted **Account** menu. Collaborate uses it as the starting name for new and invited reviews, and you can edit it for an individual review. The name is saved to your account. This setting is available in the browser. Upgrade the home directory before the hosted app to enable it.

## 0.33.0

The viewer shows keyboard hints beside the controls they operate. The first successful use fades that action’s hint away. Hover or focus the control for a reminder, or choose **Show hints** to bring them all back. Touch-first devices start with hints hidden until keyboard use.

This viewer-only release adds no global shortcuts and leaves MCP tools, permissions and project formats unchanged.

## 0.32.2

The public wordmark now reads **turnkey** on phones and desktops. Signed-in headers give the space to the project name and controls. Open **Account** to go **Home**. Saved project files, URLs and tab icons are unchanged.

This viewer-only release leaves the MCP tools and arguments unchanged.

## 0.32.1

Fixed OAuth logout discovery for MCP clients such as Claude Code on hosts that also serve a legacy connector. Account and project clients can now find their own revocation endpoint when starting from the issuer URL. Deploy the hosted app to pick up the fix. Existing grants, MCP tools and arguments are unchanged.

## 0.32.0

Hosted source compilers can restore a clean Debian snapshot with Git, certificates and optional Chromium. Each start still checks the pinned Turnkey archive. The hosted template can start a compiler in the background when an editor opens a working copy. Unused starts expire after two minutes. The first real request switches to the usual twenty-minute idle timeout.

The compiler can fetch the pinned commit during asset uploads, and prepare a fresh sandboxed browser during a build that requests a still or a cold scene transfer. These changes are internal to the coordinator and compiler. Existing MCP tools, arguments, authorizations and project formats are unchanged. See the [hosted source upgrade instructions](templates/hosted-source/README.md#compiler-startup).

## 0.31.4

The hosted viewer and setup pages put **Sign out** in the **Account** menu at the top right. This change applies to the browser UI.

## 0.31.3

Saved previews now use the same Barlow and IBM Plex Mono typography as the workspace when opened with an updated preview host. The viewer applies the fonts to recognized historical stylesheets at display time. Stored designs, revision identifiers and original downloads remain unchanged.

This presentation update leaves the MCP tool catalog and arguments unchanged. Update the isolated preview host as well as the app and compiler to cover both saved and newly created previews.

## 0.31.2

Open the sample apartment at `/demo/apartment` with or without a session. Visiting `/` while signed in still opens your selected project. The sample is viewer-only.

## 0.31.1

Use **Sign out** in the hosted viewer’s project menu or in the header on setup pages without a project. This is a browser-only control for the current session.

## 0.31.0

The homepage, guide, project viewer and design workspace now use Barlow Semi Condensed for headings, Barlow for text and controls, and IBM Plex Mono for dimensions and drawing annotations. The wordmark retains its original lettering. Turnkey serves the [fonts](docs/fonts/README.md) from its own domain. Newly built standalone viewers and source previews carry the fonts in their stylesheets.

This viewer-only change leaves MCP tools, arguments, project formats and permissions unchanged. Existing saved previews retain their original styles.

## 0.30.0

Hosted MCP clients can follow design request submissions, revisions, comments, decisions and merges through a live push stream or a signed webhook. Owners can follow all requests and contributors can follow their own. Use `events/list` to discover delivery modes and `get_design_request` to read the proposal. Both paths share durable event IDs and replay cursors.

The MCP endpoint supports `2026-07-28` discovery alongside the existing 2025 clients. Upgrade the directory and project coordinators before the app. Webhooks require trusted HTTPS origins. Local CLI OAuth requires a fixed callback port. Both are opt-in. See [host setup](docs/hosted-worker.md#enable-mcp-events) and [event delivery](docs/project-api.md#design-request-events).

## 0.29.0

The homepage pairs the furnished apartment with two floor plans that highlight the seating changes. The project viewer and design workspace now use drawing sheets, a light grid and project details in a title block. Plan and inside elevation views show overall dimensions in the project's display units. These annotations describe the outside bounds of the drawing, including wall thickness on plans.

This is a viewer-only release. MCP tools, arguments, permissions and project formats are unchanged. The viewer serves the new interface, and projects built with this package get the updated preview styles. Previously saved preview files are unchanged.

## 0.28.0

MCP now presents one typed editing tool per workflow. Use `apply_project_edits` for native models and `edit_working_model` for private source drafts. Each schema describes the available edit types. Previously listed individual edit calls remain compatible. For PNG plans use `upload_project_image` where available. The `setup` topic includes a complete example for an empty home.

To add a room and a piece of furniture, send `add_room`, `add_catalog_asset` and `place_furniture` in one batch. Native 3D previews show a measured item as a box. A new footprint creates no walls or board regions automatically. Source builds still need matching geometry.

MCP no longer accepts `commit_changes`, `set_working_inputs`, `get_project_session`, `get_branch_snapshot`, `get_branch_changes`, `list_project_events` or `get_event_deliveries`. The authorized HTTP operations remain available for internal clients. Use `list_branches` with `includeAccess: true` for branch permissions, `list_project_history` for history and `get_operation_receipt` to recover a lost response. Complete state or component replacement has no MCP equivalent.

Upgrade both coordinators, the account gateway and the viewer. Refresh the client’s tool list or reconnect after the upgrade.

## 0.27.0

Camera changes in `preview_working_copy` can reuse a compiled scene. The existing `view.includeStill`, `view.roomId` and `view.orbitDeg` arguments continue to work. A failed image can be retried without discarding the scene. Validation and publication still require strict compiler evidence.

Hosted builds reuse verified input files per project editor. The [runtime packer](templates/hosted-source/README.md#runtime-and-preview-reuse) bundles locked production dependencies by default. Upgrade the coordinator and compiler together and pin the same archive digest. Existing hosts can still use the combined build path.

Viewer-only improvements narrow the geometry tested during keyboard walking and wall cutaways. No changes to controls, builder APIs or saved projects are required.

## 0.26.2

Source builds now pass the same option to a room builder and its furniture schedule. A supported `turnkey.source.json` room option wins. If it is missing or unavailable, the builder’s selectable `DEFAULT_OPTION` applies, followed by the base schedule. Builders without declared options or schedule choices still receive explicit source options.

MCP clients can check `get_model_documentation` with topic `source_authoring`, then run `preview_working_copy` with `view.cleanBuild` or `review_working_copy` with `cleanBuild` to regenerate a preview. Upgrade the source compiler and project coordinator together for the new build behavior and documentation. Upgrade the viewer for matching defaults when an empty option is also selectable.

## 0.26.1

The homepage opens a furnished one-bedroom apartment in Turnkey’s project viewer. Switch between two furniture layouts, measure clearances in 3D or Plan, and walk through the apartment. Browsers without WebGL show both layouts as stills captured from the same viewer.

Choosing **Measure distance** during a walkthrough now returns to the floor overview so you can pick both points. On the homepage, Escape only controls the viewer while it has focus.

This viewer-only example uses a synthetic model with no account or project connection. MCP tools, permissions and project formats are unchanged.

## 0.26.0

Agents can pass a saved revision to `get_model_documentation` to check how to edit it. Look up any installed schema with `topic: "tool/<name>"`. The tool catalog identifies the serving package and includes a fingerprint. Source projects support reading up to 16 working files in one call.

`get_room_context` now distinguishes movable furniture from identifiable objects built into the room. It reports source paths when known and flags partial or unavailable geometry. Plan and floor-plan `render_room` previews show read-only bounds for supported objects. Isometric schematics still show only typed geometry. New native scenes preserve sliding panels and their facing. Saving furniture with an unknown catalog reference fails before changing the branch head.

Viewer-only comparison defaults keep the displayed revision and prefer recent alternatives touching the same room. Other versions remain selectable. Agents can request the same metadata with `list_branches({includeComparison:true})`.

Merges avoid pairwise comparisons for compatible record orders. New design-request retries reconstruct the response from the saved publication and changes. Existing receipts remain readable. A downgrade to 0.25.0 needs a compatible reader for new receipts.

Upgrade the home and source coordinators and the viewer. Refresh the MCP tool list after upgrading. Previously generated native previews may need rebuilding to recover omitted door details.

## 0.25.0

MCP clients can now find objects at a saved revision with `find_model_objects`, measure floors, wall faces, openings and planar mesh surfaces with `measure_geometry`, and compare native `render_room` images using the same camera preset and reference revision. Use the existing `add_door` and `add_window` tools to create openings.

With write access, use `upload_project_image` to stage a verified PNG, JPEG or WebP for a board. Floor plans require PNG. On source projects with bounded file reads, `search_working_files` finds literal text at an exact private draft version.

Upgrade each project coordinator that serves MCP tools, including any embedded legacy coordinator. Refresh the client’s tool list and check the selected home’s model documentation.

## 0.24.6

Source builds now check subdivided placement envelopes against the cuboids in the displayed asset. Open frames keep their usable gaps. If the mesh cannot confirm a gap, MCP and editor previews report `unverified_placement_solids` and strict reviews block publication. Supply one closed, axis-aligned cuboid mesh per solid or use a single enclosing box. Upgrade the source compiler and project coordinator together.

## 0.24.5

When a reference changes a source-backed board, `save_pins` now builds and validates the updated project before advancing the branch. A failed build or a moved head leaves the board unchanged. After a lost response, retry the same operation to retrieve the original receipt. The editor, HTTP API and MCP use the same checks. Upgrade the project coordinator that handles edits to enable this behavior.

## 0.24.4

To find the merge base, Turnkey now traverses the shared history of two branches at most once per branch. The existing `prepare_merge` MCP tool finds the same common ancestor with fewer database reads. Its inputs and conflict reporting are unchanged.

## 0.24.3

On hosts serving a single project, opening a private viewer link now returns you to the same branch, revision and wall after sign-in. This viewer-only fix leaves MCP tools and permissions unchanged.

## 0.24.2

The door mark now has a transparent background in the viewer, Versions, homepage and MCP guide. The full wordmark stays dark on parchment even when the browser prefers dark mode. Browser icons still follow the system theme. This viewer-only update leaves MCP tools, permissions and saved designs unchanged.

## 0.24.1

The 3D viewer keeps thin finishes visible on long indoor sightlines. It uses reversed depth when available and checks for nearby geometry before adjusting the clipping distance on other devices. Surface review prioritizes overlaps with different finishes, so a long list of matching joints is less likely to hide a visible conflict.

In hosted projects, a depth-only material change preserves the walls already represented by the standalone room. Update the viewer and the source runtime together.

## 0.24.0

The public homepage, MCP guide, viewer, Versions, design requests and account pages use the turnkey.place door mark and drafting palette. Browser icons follow the system light or dark setting. Compact headers keep the project name beside the door mark.

This is a viewer-only release. Project models, permissions, MCP tools and schemas are unchanged. Account consent pages and newly generated standalone previews pick up the new templates when their respective services upgrade. Saved previews retain their original appearance.

## 0.23.5

Design forks keep the floor you were viewing. Selecting a room or object opens the editor and highlights it on the plan. Choose the changes to share, then preview the exact proposal before sending it. Homeowners see the comparison against current main before the merge controls.

These interaction changes are viewer-only. The [design request MCP workflow](docs/project-api.md#design-requests) already provides selective preview, submission, review and owner-only merge. Tool arguments and permissions are unchanged.

## 0.23.4

The source compute Worker now requests a fresh port for each readiness check, so an early connection failure can recover during the same preview request. It still verifies the compiler runtime before sending work. Redeploy the compute Worker to pick up this change. Project formats and MCP calls are unchanged.

## 0.23.3

The public homepage and MCP guide ask proxies to leave their HTML untouched so injected analytics scripts do not conflict with the site's script policy. Multi-home deployments can serve [search verification files](docs/hosted-worker.md#public-homepage-and-mcp-guide) at their identity origin.

## 0.23.2

Private 3D views [reuse cached models](docs/hosted-worker.md#browser-caching) after the server authorizes the page for the selected revision. A warm reload can skip the separate scene and mesh requests. Signing out still clears the HTTP cache in supporting browsers. This viewer-only update includes compatible archived views. Saved designs, MCP tools, project coordinators and the preview compiler are unchanged.

## 0.23.1

The source compute Worker now allows 33 seconds between its first and last readiness probes. It still checks the runtime digest before forwarding requests. Full-house stills capture the rendered canvas without waiting for additional animation frames.

For hosted projects, deploy the compute Worker and pin the updated runtime on both the coordinator and the compiler. Existing MCP calls, including `preview_working_copy` with `view.includeStill`, and project formats are unchanged.

## 0.23.0

Visitors to the [hosted homepage](docs/hosted-worker.md#public-homepage-and-mcp-guide) can try two furniture layouts in a sample room before signing in. The demo runs in the browser and never opens a real project. Returning members still go straight to their selected home.

The public MCP guide explains how to connect ChatGPT or Claude and check account access with `list_homes`. The sitemap and agent links cover public pages only. Existing MCP tools, project links and permissions are unchanged.

## 0.22.1

The viewer preserves depth precision when the camera pulls back from a house. Local validation and full source builds warn about overlapping opaque surfaces. The [finish guide](docs/surface-finishes.md) explains how to resolve warnings and use `surfaceFinish` for intentional overlays. WebGL tests pan across walls and ceilings and check detail after a distant view.

For hosted projects, update the viewer, project coordinator and source compute runtime. [Pin the same runtime digest on both Workers](templates/hosted-source/README.md) to enable the new builder import and review warnings.

## 0.22.0

Owners can publish an editable plan snapshot and accept [design requests](docs/project-api.md#design-requests). A visitor signs in to create a private fork and chooses which changes to submit. Both sides can compare the plan or schematic 3D view before, after, side by side, overlaid, or with only changes visible. The owner reviews the result against the latest main revision and has exclusive permission to update main.

The account MCP connector supports publication, forks, editing, selective submission, discussion, revision, preview and acceptance. Open `get_model_documentation` with the shared project ID and topic `design_requests`. Camera and display controls are viewer-only. [Host configuration](docs/hosted-worker.md#enable-design-requests)

Furniture and wall checks now look up nearby objects on each level. Source previews batch vertex checks and room reads, and reuse verified geometry when serializing builder inputs and assembling scenes. Existing builders, saved designs and MCP calls keep the same formats.

## 0.21.3

The hosted viewer can [reuse private scenes and geometry](docs/hosted-worker.md#browser-caching) after checking access on each reload. Signing out asks the browser to clear the site's HTTP cache. This viewer-only change leaves saved designs and MCP tools unchanged.

## 0.21.2

The hosted viewer remembers the finished framing and visible walls when you reopen a public model. Details fill in without moving the house, and the toolbar holds its space while controls load. On a first visit, the viewer gently adjusts the framing if the full model extends beyond the walls. This is a viewer-only update. Saved designs, project builders and MCP tools are unchanged.

## 0.21.1

The 3D viewer shows **Loading details…** beside the floor selector while you explore the early view of the walls and floors. It clears when the detailed view draws. If a file is missing, the viewer reports the incomplete view. This change is viewer-only and leaves MCP tools unchanged.

## 0.21.0

The 3D viewer prepares shaders and textures together for the first detailed frame. It decodes supported images as bitmaps. The hosted viewer also [caches large geometry attributes in binary form](docs/hosted-worker.md#browser-caching). The first visit refreshes the geometry cache. These optimizations are viewer-only and leave saved designs, project builders and MCP tools unchanged.

## 0.20.0

The hosted viewer shows measured floors and walls as the house opens. Detailed geometry and review controls load in parallel. Browsers can [reuse unchanged geometry across revisions](docs/hosted-worker.md#browser-caching) for up to 90 days on published projects. Private geometry requires an access check on every reuse. These changes are viewer-only and leave MCP tools and arguments unchanged.

## 0.19.0

In the hosted viewer, **Furniture** opens a browser draft shared with a connected agent in the same tab. Click a library product and press on the room plan. Drag to aim its front, or click to accept the initial angle. Drag a piece to move it or a corner to turn it. **Save layout** submits the final changes together. [Gestures and WebMCP tools](docs/local-preview.md#arrange-furniture-in-the-hosted-viewer)

The page provides `turnkey_preview_state`, `turnkey_preview_apply` and `turnkey_preview_undo` while the panel is open. Each gesture or agent batch is one undo step. Project MCP clients can discover this workflow under `get_model_documentation` with `topic: "local_preview"`. Only a connected browser client can inspect the unsaved layout.

## 0.18.0

Hosts can [enable room drafts](templates/hosted-source/README.md#room-drafts) for projects with independent room builders. Pass `view.roomId` to `preview_working_copy` to compile the room and shared geometry it needs. A room draft can use lighter clothing meshes and smaller textures. Review and publication always use the complete design at original detail.

## 0.17.0

Hosted previews can reuse normalized geometry and placement measurements for unchanged parts. The compiler still verifies asset bytes and checks the complete design. MCP clients can use [`profile.geometry`](docs/hosted-authoring.md) to compare decoding and assembly costs with the amount of geometry each room loads. No new arguments are required.

## 0.16.0

Hosted QuickJS builds can reuse verified parts even when other builders need to run together. A new preview still checks the complete scene. MCP clients can see how many parts ran in `profile.incremental` and compare the result with a clean build. See [host configuration](templates/hosted-source/README.md#incremental-builds).

## 0.15.0

For source edits, `review_working_copy` can reuse a preview that passed every strict check. An unchanged working copy can reopen its published scene. New revisions include the IDs of rooms with changed geometry in `affectedObjectIds`.

In a standalone room preview, choose **Opposite side** to see behind an object or **Fit view** to restore the default camera. Chat clients can pass `view.roomId` and `view.orbitDeg: 180` to `preview_working_copy` for the same angle in the viewer and optional still.

## 0.14.6

Walkthroughs accept clicks on visible floor finishes between rooms, including shared slabs whose builder names are omitted from hosted previews. This fix is viewer-only.

## 0.14.5

Visual Review groups comparisons, photos and changes in the selected view. Photos open in a larger view, with keyboard focus returning to the control that opened it. This update is viewer-only.

## 0.14.4

WASD moves twice as fast as the arrow keys in walkthroughs. This feature is viewer-only.

## 0.14.3

In a walkthrough, use W and S to walk forward and backward, and A and D to strafe. You can use these keys together with the arrow controls. This feature is viewer-only.

## 0.14.2

In a walkthrough, use Up and Down to walk forward and backward, and Left and Right to turn. This feature is viewer-only.

## 0.14.1

3D cutaways preserve interior partitions and their mounted fixtures, while camera-facing exterior walls can still fade to reveal the house. This viewer-only change leaves MCP schemas and tools unchanged.

## 0.14.0

During a walkthrough, click a bed or couch to sit there without changing your viewing direction. Click the floor to stand and move again. This viewer-only change leaves MCP tools unchanged.

## 0.13.0

The hosted viewer opens in **Plan** when WebGL 2 is unavailable. You can select floors and rooms, inspect measured walls and measure distances. Walkthroughs, furniture editing, evidence and live collaboration still require the interactive viewer.

On hosts with [Browser Run enabled](docs/hosted-worker.md#enable-browser-run-for-3d-stills), signed-in members can also use **3D preview** to rotate and zoom a saved view. The [render_view MCP tool](docs/project-api.md#review-a-saved-3d-view-without-webgl) returns the same JPEG to a connected assistant. Refresh the connector's tool list after enabling the binding. Draft previews still use the source builder.

## 0.12.1

The viewer and Versions workspace show **✓ Latest main** when you’re on the newest revision of `main`. On an older revision or another branch, the same spot holds the **Latest main** link. This viewer-only update leaves MCP tools unchanged.

## 0.12.0

**Latest main** opens the newest revision of `main` from a different branch or an older revision. The hosted viewer keeps your floor, room or wall when it exists in the latest design. The Versions workspace also includes this shortcut. Switching versions leaves the saved design unchanged.

**Project versions** opens the Versions tab for the project’s branches, checkpoints and revision history. **Visual review** stays in the viewer for side-by-side comparisons, photos and changes in the selected view. **Exit comparison** returns to the revision you were viewing.

These are viewer-only changes. MCP clients can use `list_branches` to find the `headRevisionId` of `main` and `get_project_revision` to read that revision.

## 0.7.0

Furniture and finish schedules gained support for project-defined columns. Projects upgrading from 0.6 that used `TRADES` or `SCOPE_FLAGS` should define their own lists and pass their rules to `validateProject`. See the [room starter](templates/room/README.md#furniture) for the validation hook and CSV format.

The viewer began publishing the selected option from a room’s `accepted-target.json` and its selected image under `preview/`.

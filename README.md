# Turnkey

Turnkey is a renovation design app. Its Cloudflare Worker opens a hosted project at a branch, checkpoint, or exact revision. The project stores its house model, furniture, reference material, and design history. A push to the app repository can deploy a new viewer, and a saved project revision can change the house independently. See [deploy the Turnkey app](docs/hosted-worker.md) for the Git build and Worker configuration.

The CLI also opens a local renovation project, assembles its Three.js builders and furniture schedules, and builds a static site for review. The public helper modules keep project builders independent of the viewer implementation.

## What's new in 0.21.3

The hosted viewer can [reuse private scenes and geometry](docs/hosted-worker.md#browser-caching) after checking access on each reload. Signing out asks the browser to clear the site's HTTP cache. This viewer-only change leaves saved designs and MCP tools unchanged.

## What's new in 0.21.2

The hosted viewer remembers the finished framing and visible walls when you reopen a public model. Details fill in without moving the house, and the toolbar holds its space while controls load. On a first visit, the viewer gently adjusts the framing if the full model extends beyond the walls. This is a viewer-only update. Saved designs, project builders and MCP tools are unchanged.

## What's new in 0.21.1

The 3D viewer shows **Loading details…** beside the floor selector while you explore the early view of the walls and floors. It clears when the detailed view draws. If a file is missing, the viewer reports the incomplete view. This change is viewer-only and leaves MCP tools unchanged.

## What's new in 0.21.0

The 3D viewer prepares shaders and textures together for the first detailed frame. It decodes supported images as bitmaps. The hosted viewer also [caches large geometry attributes in binary form](docs/hosted-worker.md#browser-caching). The first visit refreshes the geometry cache. These optimizations are viewer-only and leave saved designs, project builders and MCP tools unchanged.

## What's new in 0.20.0

The hosted viewer shows measured floors and walls as the house opens. Detailed geometry and review controls load in parallel. Browsers can [reuse unchanged geometry across revisions](docs/hosted-worker.md#browser-caching) for up to 90 days on published projects. Private geometry requires an access check on every reuse. These changes are viewer-only and leave MCP tools and arguments unchanged.

## What's new in 0.19.0

In the hosted viewer, **Furniture** opens a browser draft shared with a connected agent in the same tab. Click a library product and press on the room plan. Drag to aim its front, or click to accept the initial angle. Drag a piece to move it or a corner to turn it. **Save layout** submits the final changes together. [Gestures and WebMCP tools](docs/local-preview.md#arrange-furniture-in-the-hosted-viewer)

The page provides `turnkey_preview_state`, `turnkey_preview_apply` and `turnkey_preview_undo` while the panel is open. Each gesture or agent batch is one undo step. Project MCP clients can discover this workflow under `get_model_documentation` with `topic: "local_preview"`. Only a connected browser client can inspect the unsaved layout.

## What's new in 0.18.0

Hosts can [enable room drafts](templates/hosted-source/README.md#room-drafts) for projects with independent room builders. Pass `view.roomId` to `preview_working_copy` to compile the room and shared geometry it needs. A room draft can use lighter clothing meshes and smaller textures. Review and publication always use the complete design at original detail.

## What's new in 0.17.0

Hosted previews can reuse normalized geometry and placement measurements for unchanged parts. The compiler still verifies asset bytes and checks the complete design. MCP clients can use [`profile.geometry`](docs/hosted-authoring.md) to compare decoding and assembly costs with the amount of geometry each room loads. No new arguments are required.

## What's new in 0.16.0

Hosted QuickJS builds can reuse verified parts even when other builders need to run together. A new preview still checks the complete scene. MCP clients can see how many parts ran in `profile.incremental` and compare the result with a clean build. See [host configuration](templates/hosted-source/README.md#incremental-builds).

## What's new in 0.15.0

For source edits, `review_working_copy` can reuse a preview that passed every strict check. An unchanged working copy can reopen its published scene. New revisions include the IDs of rooms with changed geometry in `affectedObjectIds`.

In a standalone room preview, choose **Opposite side** to see behind an object or **Fit view** to restore the default camera. Chat clients can pass `view.roomId` and `view.orbitDeg: 180` to `preview_working_copy` for the same angle in the viewer and optional still.

## What's new in 0.14.6

Walkthroughs accept clicks on visible floor finishes between rooms, including shared slabs whose builder names are omitted from hosted previews. This fix is viewer-only.

## What's new in 0.14.5

Visual Review groups comparisons, photos and changes in the selected view. Photos open in a larger view, with keyboard focus returning to the control that opened it. This update is viewer-only.

## What's new in 0.14.4

WASD moves twice as fast as the arrow keys in walkthroughs. This feature is viewer-only.

## What's new in 0.14.3

In a walkthrough, use W and S to walk forward and backward, and A and D to strafe. You can use these keys together with the arrow controls. This feature is viewer-only.

## What's new in 0.14.2

In a walkthrough, use Up and Down to walk forward and backward, and Left and Right to turn. This feature is viewer-only.

## What's new in 0.14.1

3D cutaways preserve interior partitions and their mounted fixtures, while camera-facing exterior walls can still fade to reveal the house. This viewer-only change leaves MCP schemas and tools unchanged.

## What's new in 0.14.0

During a walkthrough, click a bed or couch to sit there without changing your viewing direction. Click the floor to stand and move again. This viewer-only change leaves MCP tools unchanged.

## What's new in 0.13.0

The hosted viewer opens in **Plan** when WebGL 2 is unavailable. You can select floors and rooms, inspect measured walls and measure distances. Walkthroughs, furniture editing, evidence and live collaboration still require the interactive viewer.

On hosts with [Browser Run enabled](docs/hosted-worker.md#enable-browser-run-for-3d-stills), signed-in members can also use **3D preview** to rotate and zoom a saved view. The [render_view MCP tool](docs/project-api.md#review-a-saved-3d-view-without-webgl) returns the same JPEG to a connected assistant. Refresh the connector's tool list after enabling the binding. Draft previews still use the source builder.

## What's new in 0.12.1

The viewer and Versions workspace show **✓ Latest main** when you’re on the newest revision of `main`. On an older revision or another branch, the same spot holds the **Latest main** link. This viewer-only update leaves MCP tools unchanged.

## What's new in 0.12.0

**Latest main** opens the newest revision of `main` from a different branch or an older revision. The hosted viewer keeps your floor, room or wall when it exists in the latest design. The Versions workspace also includes this shortcut. Switching versions leaves the saved design unchanged.

**Project versions** opens the Versions tab for the project’s branches, checkpoints and revision history. **Visual review** stays in the viewer for side-by-side comparisons, photos and changes in the selected view. **Exit comparison** returns to the revision you were viewing.

These are viewer-only changes. MCP clients can use `list_branches` to find the `headRevisionId` of `main` and `get_project_revision` to read that revision.

## Edit a source-backed design

Open a working copy on a named design branch. A connected assistant can read and edit individual Three.js files, build an exact preview, review the rooms that changed, and commit the result with an intent and a TL;DR for each affected room. In the browser, **Versions** lets you compare three pinned options, accept one into a branch, browse its parents, or delete an alternative.

For a local filesystem checkout, point the CLI at the project's MCP endpoint. A loopback editor supplies local authorization. For a hosted editor, set `TURNKEY_MCP_URL` to `https://<project-domain>/mcp` and supply its access token in `TURNKEY_MCP_TOKEN`. On a shared host, sign in once and use `list_homes` to find the project ID for each home. Pass that ID to the CLI or project tool. [Connect Claude or ChatGPT](docs/project-api.md#connect-a-chat-client)

```sh
export TURNKEY_MCP_URL=http://127.0.0.1:4173/mcp
turnkey worktree open --directory ./lighting --project-id my-house --branch main --path rooms/study
# Edit the files under ./lighting using an ordinary editor.
turnkey worktree preview --directory ./lighting
turnkey worktree review --directory ./lighting
turnkey worktree commit --directory ./lighting --annotation ./lighting-change.json
```

For an edit affecting only the study, the annotation file could contain `{"intent":"Give the reading chair its own light","summaries":[{"roomId":"study","text":"Moved the wall light beside the chair."}]}`. The review lists the required room IDs and indicates when a shared summary with `"roomId":null` is needed. The optional `--path` selects one file or directory. Other files and binary assets stay pinned remotely. Further edits in the checkout start from its last accepted revision. [Hosted authoring design and migration](docs/hosted-authoring.md)

## Embed a house review

A host can import `mountHouseReview` and `reviewLocation` from `turnkey/house-review`. Resolve the requested branch or checkpoint once, then pass the resulting `revisionId`, render `state`, geometry `assetBase`, and the DOM elements `host` and `tools`. Use `onLocation` to publish a link pinned to that revision. A link can identify a whole house, floor, room or room-facing wall. Switching views keeps its model revision.

The viewer derives room plans and wall measurements from the model. Measurements use millimetres by default. Pass `lengthUnit: 'in'` to `mountHouseReview` for feet-and-inch labels and inch inputs, or set `state.review.lengthUnit` for a standalone preview. Project-supplied wall labels, door and light metadata, and an optional `evidenceUrl` add named controls, photographs, panoramas and revision-linked comparisons. Hosts can enable shared review sessions and supply an authenticated `furnitureService` for catalog, review and save operations. Without those hooks, visitors can still navigate and measure the house.

## Work on a database-backed project

Use Node 22.12 or newer. For a new local project, create its directory and run the editor. A restored project uses the same command with its existing project ID.

```sh
mkdir my-house
turnkey project --project my-house --project-id my-house
```

Open the printed loopback URL. Upload the PNG floor plan and draw the room boundaries, or supply normalized room polygons as JSON. Add measured geometry in the Model tab. Try an edit in the 3D view and click **Save edits** to publish it to the selected branch. Other editors and agents on that branch can receive saved changes. The local command grants access to the user of this machine. Hosted deployments supply project membership and per-user authorization. [Project API and MCP](docs/project-api.md) · [Cloudflare coordinator setup](docs/project-coordinator.md)

Open **Versions** to name the revision on screen, create an alternative, compare and resolve changes, or merge. Opening a checkpoint shows its saved state. Restoring a checkpoint creates a revision and retains the intervening history. Reference images, source evidence, catalog geometry and historical viewer files are retained with the project. A source-only historical revision identifies the records available from its import. [Project design](docs/project-spec.md)

Use distinct working and backup directories. The backup captures a consistent SQLite snapshot and checks its referenced files. Restore into a new directory to keep the backup available for another recovery.

```sh
turnkey backup --project my-house --output saved-house
turnkey verify-backup --project saved-house
turnkey restore --project saved-house --output recovered-house
turnkey project --project recovered-house --project-id my-house
```

## Work on the viewer

Use Node.js 22.12 or later. From this checkout:

```sh
npm ci
npm test
npm run dev -- --project ../my-house
```

The project argument identifies the directory containing the house files. Edit the application here and the project geometry in the project checkout, then inspect the printed local URL. Build the static site with `npm run build -- --project ../my-house`. Output goes into the project's `dist/`. Run `node bin/turnkey.mjs validate --project ../my-house` for generic format checks.

## Project interface

The [starter directories](templates/) show the asset, room, and level layouts. A project builder returns a Three.js group. Asset modules export `buildAsset({ THREE })`; levels export `buildLevel({ THREE })` and their elevation; rooms export `buildRoom({ THREE, option, furniture })` and their level ID. Use `turnkey/frame` for plan coordinates and `turnkey/furniture` for schedules and placement. Project-specific rules may use additional files beside the builder.

Version 0.7 accepts project-defined columns on furniture and finish schedules. `FURNITURE_COLUMNS` from `turnkey/furniture` and `FINISH_COLUMNS` from `turnkey/validate` list the shared columns. Projects upgrading from 0.6 that used `TRADES` or `SCOPE_FLAGS` should define their own lists and pass their rules to `validateProject`. The [room starter](templates/room/README.md#furniture) documents the validation hook and CSV format.

The viewer discovers model entries and schedules under the selected root. A project can supply its own viewer integration in `project/viewer.mjs` and Vite plugins from `turnkey.project.mjs`. The build includes the selected project revision in `build-info.json`.

In the 3D whole-house view, click a floor to isolate it, then click the floor surface to start a walkthrough. With the 3D view focused, use W and S or Up and Down to walk, A and D to strafe, and Left and Right to turn. Click another spot to move, drag to look around, or press Escape to exit the walkthrough. The viewer recognizes a level’s `<levelId>-slab` mesh, room floors marked with `userData.roomSurface = true`, and visible level shell surfaces within 50 mm of the finished-floor datum. Builders can mark additional floor surfaces with `userData.walkable = true` or exclude a surface with `userData.walkable = false`.

The walkthrough places your eyes 75 cm above a cushion or mattress. The viewer recognizes beds and couches from furniture names, item IDs, placement IDs and Three.js object names. For a custom builder, name the whole furniture group something like `guest-bed` or `corner-sofa` so a click on the frame or back can find the sitting surface.

Interior walls remain visible during 3D cutaways. Structured models use their level-local room footprints; older builders use room regions or surfaces when available. Mark a wall group with `userData.interiorWall = true` alongside its existing wall ID to preserve a partition whose adjacent rooms are not modeled. The exterior cutaway remains optional in the standalone viewer.

Single-floor overviews hide roofs and ceilings so the floor is open from above. Mark an overhead mesh or group with `userData.roof = true` or `userData.ceiling = true`. The viewer also recognizes names such as `roof` and `pitched-roof`.

### Inline sliding closet doors

In the local editor under **Model → Add an opening**, choose **Inline sliding closet door**. For an existing door use **Existing openings**. Pick the front face by looking along the wall from its start to its end. In a 3D room or isolated floor, click either panel to slide it over its neighbor. Click the moving panel again to reverse it. The panels sit flush when closed. The preview respects reduced motion and keeps the open position local to the viewer.

Room, level and asset builders can also add a freestanding door.

```js
import { buildInlineSlidingDoor } from 'turnkey/doors';

const door = buildInlineSlidingDoor({ THREE, widthMm: 1800, heightMm: 2100 });
group.add(door);
```

Dimensions describe the full opening. The origin is at the bottom center of the closed panels, with X across, Y up and +Z toward the viewer, in metres. The default 20 mm panels move forward 28 mm before sliding, leaving 8 mm of clearance. Builders can override `thicknessMm`, `clearanceMm` and `material`. For a fixed pose, import `setInlineSlidingDoorPosition(door, position)` from the same module. Use −1 for the left panel open, 0 for closed and 1 for the right panel open.

For structured models, use `add_door` with the same dimensions as `add_window`, `doorType: "inline-sliding"` and optional `faceSide: "right"` (default) or `"left"`. Omitting `doorType` keeps a plain opening. Set it to `null` in `edit_opening` to remove the panels.

### Shared furniture layouts

**Place furniture** edits a draft across rooms. Choose **Collaborate** and start a shared design to work on the same draft. An invitation carries the session UUID, project, branch and saved `HEAD`. Joining synchronizes the current revision and completed edits. **Save shared layout** commits the whole draft. **Save as branch** starts a new branch at that design. Open an exact version with `?designVersion=<commit-id>` or the latest version of a branch with `?designBranch=<branch-name>`.

Projects opt in with `sharedDesigns: true` in the viewer configuration and a `designStore({ root, revision, catalog })` factory in `turnkey.project.mjs`. Return a stable `projectId`, a `seedSnapshot()` for the first use, and a `validateSnapshot(snapshot, parent)` function for the project's rooms, footprints and catalog. Instances have stable IDs, room IDs, asset revision IDs, room-local millimetres and yaw in degrees. On Node 22.12, enable SQLite with `NODE_OPTIONS=--experimental-sqlite`, or use Node 22.13 or later. The local service stores commits and catalog records in the project's `.turnkey/` directory. Include this directory in local data backups and exclude it from Git. Hosted projects can use the `turnkey/design-store`, `turnkey/design-api` and `turnkey/catalog-service` adapters with durable SQLite and their editor authorization.

Each design pins a geometry revision and immutable furniture revisions. To reopen layouts against a previous house model, supply `loadDesignGeometry(revision)` in the viewer configuration and retain that revision's geometry module, bundled assets and placement rules. Imported furniture is available as soon as its catalog entry is approved. A dimensional proxy is sufficient for placement. A self-contained GLB can supply the detailed model.

For **Extract with AI**, configure `OPENAI_API_KEY` on the server. `TURNKEY_IMPORT_MODEL` and `TURNKEY_IMPORT_BASE_URL` select the model and Responses API endpoint. Paste manufacturer specifications or enter a product URL, review the evidence and units for each dimension, then approve the asset. Room position and orientation are assigned in the editor.

### Design history

In 0.7 the viewer publishes the selected option from a room’s `accepted-target.json` and the image named by its `render` path under that room’s `preview/` directory. A project that uses an option to show an existing condition sets `existingConditionOption` to that option’s ID in `project/viewer.mjs`. Without it, every option is a design option.

Projects with custom drawing builders can supply `levelPlan(levelId)` and `drawings.records` from `project/viewer.mjs`. The optional records accessors are `level(levelId)`, `baseline(roomId)`, `changes(roomId)`, and `target(roomId)`. On upgrading a drawing project, have these accessors return the records you intend to publish. `drawings.buildLevel` receives the same `{ plan, levelRecord, rooms, state, targets, warnings }` arguments. With no records, builders receive an empty level record and no room inputs. A level builder may export its own `plan`, and virtual placement rooms default to their record’s `plan`.

The viewer opens a revision in its Design model. **Before renovation** in history opens the original condition of the selected space. **Display → Show planned removals** highlights the recorded removals in the model. **Back to design** restores the selected room option. For projects with drawing builders, **Construction drawings** opens Existing, Demolition or Proposed plans. The lower-left viewport controls hold the floor layout alongside the view and camera controls. Whole-house drawings start side by side.

Link to a model comparison with `?compare=before` or `?compare=removals`. Use `?drawings=existing`, `?drawings=demolition` or `?drawings=proposed` for a sheet. Existing `condition` links still open their corresponding model or drawing. For a historical model, an entry can provide an exact-revision `links.design` URL in addition to the original gallery, image and review links.

Set `designHistoryUrl` on the default export of `project/viewer.mjs` to show **Design history** in the toolbar. The panel opens from `?history=on` and fetches its JSON feed on first use. A room opens on its own history. The area menu shows other rooms and **All house changes**. A link with `historyScope=room/kitchen` or `historyScope=all` sets the filter independently of the viewer scope. Projects without a feed have no history control.

Supply an `entries` array. Each entry needs a `title`, Git `revision` and `status` (`merged` for changes on main, `open` or `current` for branch proposals). Use an ISO `date` for chronological ordering. List each affected area in `changes` with its viewer `scope`, readable `label` and `summary` of what changed there. A change affecting two rooms appears under either filter. Older records may supply a single `scope` and use their `title` as the description.

Revision details accept `integration` (`direct`, `squash`, or `merge`) and `parentRevision` (previous main revision). When the branch is known, include its `branch`, `baseRevision`, tip `revision` and, if merged, `mergedRevision`. A matching starting revision links to the recorded design. An optional same-origin `thumbnail` illustrates the change. An entry’s `links` can include `preview` for an interactive model, `image` for a saved image, and `review` for its pull request or commit. Use verified URLs for that entry.

## Ship a release

Run the package tests, inspect `npm pack --dry-run`, and package the exact version with `npm pack`. CI verifies tagged versions (for example, `v0.1.0`) and attaches the package archive to the workflow run. Applications that need a single private checkout can commit the resulting archive and its npm lockfile in the project repository. Their collaborators install with `npm ci`, run the project's own preview and validation scripts, and merge through the project's deployment workflow. New viewer capabilities are adopted by updating the project’s pinned archive and lockfile together.

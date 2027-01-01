# turnkey.place

Plan a renovation in 3D with [turnkey.place](https://turnkey.place/). Use floor plans and measurements to model your home, try furniture layouts and compare saved designs. [Connect ChatGPT or Claude to Turnkey with MCP](https://turnkey.place/docs/mcp).

The Cloudflare Worker opens a hosted project at a branch, checkpoint, or exact revision. The project stores its house model, furniture, reference material, and design history. This repository builds the reusable Turnkey package. The private `turnkey.place` repository deploys the hosted service from a pinned release. Each project keeps its own history across app upgrades. See [what makes up a project](docs/project-data.md) for storage, versioning and recovery. To run your own service, see [Deploy a Turnkey Worker](docs/hosted-worker.md#deploy-a-pinned-package).

The CLI also opens a local renovation project, assembles its Three.js builders and furniture schedules, and builds a static site for review. The public helper modules keep project builders independent of the viewer implementation.

Explore [Mallorn House](https://turnkey.place/projects/mallorn-house) without signing in. Walk through three levels, measure the floor plan and swap the fireside seating for a table for eight. Choose **Make a copy** to save the selected layout in your account. In your private copy, open the project name and choose **Furniture** to try your own arrangements.

Ask your assistant to build a 3D model from your floor plan or measurements. The assistant authors the geometry and [saves the first revision](docs/project-api.md#save-an-agent-authored-model) in Turnkey. You and your collaborators can [check geometry and save clearance rules](docs/project-api.md#check-geometry-and-save-clearance-rules) on the same design.

If you are building an editing client, [send a smaller room to the agent](docs/project-api.md#send-a-smaller-room-to-the-agent) and let Turnkey check and confirm the proposed change.

[Investigate production performance](docs/performance.md) · [Changelog](CHANGELOG.md)

## Script a design study

[Sign in with the CLI](docs/cli-api.md) and use the [hosted JSON API](docs/public-api.md) to inspect a measured home, test furniture layouts and render finalists without saving. Run `turnkey api openapi --project-id ID` to discover the installed contract. The [Turnkey skill](skills/turnkey-design/SKILL.md) includes a [50-layout example](docs/public-api.md#compare-50-layouts) that produces a local comparison page.

## Explore a hosted project

The 3D view fills the window. Select the **project name** at the top left to change floors, rooms and wall elevations. The same menu holds project versions, furniture, visual review, collaboration and account settings when available. Select **View controls** at the bottom right to switch between 3D and Plan, fit the view or measure a distance. Choose **Walk through** from Plan to pick a starting point.

When you're viewing an older revision of `main`, the viewer shows **New design available**. Choose **View latest** to open the newest design. On another branch, a quieter **Latest main** link lets you return to `main`. When you're up to date, the project menu shows **✓ Latest main** and the canvas stays clear.

Turnkey waits for you to switch and keeps your selected floor, room or wall when it still exists.

Use Tab to reach either menu and Enter or Space to open it. Escape closes the innermost menu first. A measurement or walkthrough stays active while you browse the menus.

## Plan a renovation

Tell your connected assistant what happened. For example, “The kitchen tile is done. The crew worked four days on 300 square feet. Update our plan and explain what this changes for move-in.” The assistant matches the report to a task and can show a preview or save it to the shared plan. In supported chats, select a timeline row to see the constraint or the measurements behind its estimate. Try “What if the supplier moves the vanity delivery to Friday?” to explore a change without saving.

Ask the assistant to set up [comparable work](docs/project-api.md#site-reports) with quantities, units, trade and crew. Report active days separately from time spent waiting. The forecast uses only confirmed measurements. **Compare dates** in the plan opens the last recorded report for other members. Later edits can move the live finish again.

For a [permit review](docs/project-api.md#permit-history-and-review-times), try “The county accepted our application May 2. We were still waiting on May 16. Record that and tell me how long comparable reviews usually take from here.” The assistant can report the range and the evidence behind it. A home can use shared estimates without contributing its own history. Only an owner can opt in.

Ask “Show me the finish ranges. What could push us past June 20?” Set a project target to see the share of modeled outcomes that meet it. A line spans the 10th to 90th percentile, a solid dot marks the median, and a check marks a confirmed finish. A hollow dot means only a scheduled date is available. Look for the dashed target and gray previous estimate. Select a row to see the distribution and its inputs. These [modeled scenarios](docs/project-api.md#finish-ranges) depend on the assumptions and measurements available.

Open **Renovation plan** from the project menu, the first model setup page or the local project workspace. Everyone on the project sees the same plan across design versions. Owners and admins can change it. Reviewers can inspect it.

1. Add permit review, material delivery and contractor work as separate tasks. Enter the earliest start, an estimate in calendar days, and the responsible person or company. For materials, use the order date and supplier lead time. **Needed by** adds a delivery target and calculates when to order.
2. On the installation task, check the permit and delivery under **Must finish first**. They can run in parallel. Installation starts the day after both finish or on its earliest start date, whichever comes later. In **Schedule**, outlined bars mark the tasks that set the forecast finish.
3. Filter by **Ready now**, **Blocking others**, **At risk** or contractor. Select a task to preview how a change moves the finish date. Checking it off records today's UTC date. Use **Completed on** for an earlier date. **Refresh** picks up changes from collaborators and [connected assistants](docs/project-api.md#renovation-planning).

Use **Set target** to compare the entire project against a date. Enter **Days earlier** and **Days later** on a task if the crew or supplier gives a range. Leave both blank to use comparable crew measurements when available. **Finish ranges** opens by default for plans with modeled uncertainty. Use **Schedule** to check off tasks.

**Calendar** downloads an iCalendar snapshot. On hosted homes with an account directory, editors can also create one subscription link for the project. Copy it into your calendar app's subscribe-by-URL option. Anyone with the link can see event titles, types, dates, completion status and task and project IDs. Keep sensitive information in the owner and notes fields. The calendar app controls refresh timing. Edits flow one way from Turnkey. **Revoke link** stops future reads for all subscribers.

## Edit a source-backed design

Open a working copy on a named design branch. A connected assistant can read and edit individual Three.js files, build an exact preview, review the rooms that changed, and commit the result with an intent and a TL;DR for each affected room. In the browser, **Versions** lets you compare three pinned options, accept one into a branch, browse its parents, or delete an alternative.

For a local filesystem checkout, point the CLI at the project's MCP endpoint. A loopback editor supplies local authorization. For a hosted editor, set `TURNKEY_MCP_URL` to `https://<project-domain>/mcp` and supply its access token in `TURNKEY_MCP_TOKEN`. On a shared host, sign in once and use `list_homes` to find the project ID for each home. Pass that ID to the CLI or project tool. [Connect Claude or ChatGPT](docs/project-api.md#connect-a-chat-client) · [Package and publish the ChatGPT plugin](docs/chatgpt-plugin.md)

```sh
export TURNKEY_MCP_URL=http://127.0.0.1:4173/mcp
turnkey worktree open --directory ./lighting --project-id my-house --branch main --path rooms/study
# Edit the files under ./lighting using an ordinary editor.
turnkey worktree preview --fast --directory ./lighting
turnkey worktree review --directory ./lighting
turnkey worktree commit --directory ./lighting --annotation ./lighting-change.json
```

Use `--fast` to inspect a draft while full validation runs. The equivalent MCP option is `view.backgroundValidation: true` on `preview_working_copy`. Omit the flag to get placement checks with the preview. Review waits for the full result and supplies the report required to commit.

The room and asset starters opt into [incremental compilation](templates/hosted-source/README.md#incremental-builds). Independent QuickJS builders can reuse unchanged geometry across edits. The preview server rechecks access to each mesh before the browser reuses its bytes.

For an edit affecting only the study, the annotation file could contain `{"intent":"Give the reading chair its own light","summaries":[{"roomId":"study","text":"Moved the wall light beside the chair."}]}`. The review lists the required room IDs and indicates when a shared summary with `"roomId":null` is needed. The optional `--path` selects one file or directory. Other files and binary assets stay pinned remotely. Further edits in the checkout start from its last accepted revision. [Hosted authoring design and migration](docs/hosted-authoring.md)

## Embed a house review

A host can import `mountHouseReview` and `reviewLocation` from `turnkey/house-review`. Resolve the requested branch or checkpoint once, then pass the resulting `revisionId`, render `state`, geometry `assetBase`, and the DOM elements `host` and `tools`. Use `onLocation` to publish a link pinned to that revision. A link can identify a whole house, floor, room or room-facing wall. Switching views keeps its model revision.

The viewer derives room plans and wall measurements from the model. Measurements use millimetres by default. Pass `lengthUnit: 'in'` to `mountHouseReview` for feet-and-inch labels and inch inputs, or set `state.review.lengthUnit` for a standalone preview. Project-supplied wall labels, door and light metadata, and an optional `evidenceUrl` add named controls, photographs, panoramas and revision-linked comparisons. Hosts can enable shared review sessions and supply an authenticated `furnitureService` for catalog, review and save operations. For shared reviews, pass an optional `peerHost` element to place participant bubbles in the header. They appear in `tools` by default. Without those hooks, visitors can still navigate and measure the house.

To place the location controls in another part of an embedded viewer, pass `navigationMenu` with three DOM elements. `controls` receives the navigation fields, `label` shows the current location and `status` receives the loading indicator. Omit `navigationMenu` to keep the fields and status on the drawing.

### See who is viewing the project

In a directory-backed hosted viewer, open **Share** to copy a link to the current revision and view. **People with access** keeps the design private. With [email configured](docs/hosted-worker.md#saved-view-sharing), owners can invite people and review requests from signed-in visitors. Both **Can view** and **Can edit** grant access to the whole project, including its history. Only owners can create an **Anyone with the link** image. Check the visible details before sharing it. Revoking the link blocks future loads.

In the hosted interactive viewer, signed-in project members appear in the header when two or more people have the project open in a visible tab. Each account gets one bubble. Open the project menu and choose **Account** to set your display name and choose an animal face for your collaborator bubble. Icon choices save as you select them. Choose **Initials** to use your initials again. A blank name gets a temporary label such as **Member 2**.

Select someone’s bubble to follow their camera. You can see who is looking at a different version, but following requires the same revision. Moving your own camera stops following. Hiding or closing the tab disconnects it. Public visitors are excluded.

An embedded viewer can pass a same-origin `presenceApi` path to `mountHouseReview` for a compatible, authenticated project socket. Omitting it leaves automatic presence off. This option works independently of `reviewSessions`.

### Invite someone to a review

For shared cursors or a presentation, choose **Collaborate** from the project menu, start a review and share the invitation link. The invitation has its own participant list. Everyone who joins gets a bubble at the top right of the header, outside the drawing. Select another person’s initials to follow their camera, or Tab to their bubble and press Enter or Space. Their color frames the view and matches their cursor. Select another bubble to switch, or select their name beside the eye icon on the top border to stop. Moving your own camera also stops following.

Following affects your view alone. **Take control** still presents to the room. Selecting someone while presenting releases that control. To prevent loops, a participant who is following someone else cannot lead a second follower.

## Work on a database-backed project

See the [data architecture and rollout plan](docs/data-architecture.md) for storage ownership, recovery and customer deployments. Application forks can save [versioned project extensions](docs/project-extensions.md) without changing the core format.

Use Node 22.12 or newer. For a new local project, create its directory and run the editor. A restored project uses the same command with its existing project ID.

```sh
mkdir my-house
turnkey project --project my-house --project-id my-house
```

Open the printed loopback URL. Upload the PNG floor plan and draw the room boundaries, or supply normalized room polygons as JSON. Add measured geometry in the Model tab. Try an edit in the 3D view and click **Save edits** to publish it to the selected branch. Other editors and agents on that branch can receive saved changes. The local command grants access to the user of this machine. Hosted deployments supply project membership and per-user authorization. [Project API and MCP](docs/project-api.md) · [Cloudflare coordinator setup](docs/project-coordinator.md)

Open **Versions** to name the revision on screen, create an alternative, compare and resolve changes, or merge. Opening a checkpoint shows its saved state. Restoring a checkpoint creates a revision and retains the intervening history. Reference images, source evidence, catalog geometry and historical viewer files are retained with the project. A source-only historical revision identifies the records available from its import. [Project design](docs/project-spec.md)

To discuss an alternative before merging, use `prepare_merge` to save a [private branch proposal](docs/project-api.md#private-proposals-and-decisions). Check `relatedDecisions` in `get_room_context` and the proposed merge. Record independent choices when accepting or declining so a future reviewer can replace one and keep the others. Include the reason whenever known. Ordinary edits can still go directly to a writable branch.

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

See [Check viewer](https://github.com/ehfeng/turnkey/blob/main/.github/CI.md) for PR test selection, nightly checks and instructions for reproducing a failed browser shard.

The project argument identifies the directory containing the house files. Edit the application here and the project geometry in the project checkout, then inspect the printed local URL. Build the static site with `npm run build -- --project ../my-house`. Output goes into the project's `dist/`. Run `node bin/turnkey.mjs validate --project ../my-house` for generic format checks.

## Project interface

The [starter directories](templates/) show the asset, room, and level layouts. A project builder returns a Three.js group. Asset modules export `buildAsset({ THREE })`; levels export `buildLevel({ THREE })` and their elevation; rooms export `buildRoom({ THREE, option, furniture })` and their level ID. Use `turnkey/frame` for plan coordinates and `turnkey/furniture` for schedules and placement. Project-specific rules may use additional files beside the builder.

Give each visible surface one owner. Run `turnkey validate --project ./my-house` to find overlapping opaque faces, including conflicts between level and room builders. Full source builds also return advisory `renderWarnings` in preview and review. See [Preventing flicker on flat surfaces](docs/surface-finishes.md) for intentional overlays, the `turnkey/surface-finish` helper and camera checks.

Furniture and finish schedules accept project-defined columns. `FURNITURE_COLUMNS` from `turnkey/furniture` and `FINISH_COLUMNS` from `turnkey/validate` list the shared columns. The [room starter](templates/room/README.md#furniture) documents the validation hook and CSV format.

The viewer discovers model entries and schedules under the selected root. A project can supply its own viewer integration in `project/viewer.mjs` and Vite plugins from `turnkey.project.mjs`. The build includes the selected project revision in `build-info.json`.

In the 3D whole-house view, click a floor to isolate it, then click the floor surface to start a walkthrough. With the 3D view focused, use W and S to walk forward and backward and A and D to strafe. Use ← and → to turn and ↑ and ↓ to look up and down. Click another spot to move, drag to look around, or press Escape to exit the walkthrough. The viewer recognizes a level’s `<levelId>-slab` mesh, room floors marked with `userData.roomSurface = true`, and visible level shell surfaces within 50 mm of the finished-floor datum. Builders can mark additional floor surfaces with `userData.walkable = true` or exclude a surface with `userData.walkable = false`.

Keyboard hints fade after you use each shortcut. Hover or focus the control for a reminder. Choose **Show hints** to restore all hints in this browser. On touch-first devices, hints appear after keyboard use. When adding a control, follow the [shortcut guide](docs/keyboard-shortcuts.md).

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

For structured models, send the `add_door` edit type in `apply_project_edits` or `edit_working_model` with the same dimensions as `add_window`, `doorType: "inline-sliding"` and optional `faceSide: "right"` (default) or `"left"`. Omitting `doorType` keeps a plain opening. Set it to `null` in `edit_opening` to remove the panels.

### Shared furniture layouts

**Place furniture** edits a draft across rooms. Choose **Collaborate** and start a shared design to work on the same draft. An invitation carries the session UUID, project, branch and saved `HEAD`. Joining synchronizes the current revision and completed edits. **Save shared layout** commits the whole draft. **Save as branch** starts a new branch at that design. Open an exact version with `?designVersion=<commit-id>` or the latest version of a branch with `?designBranch=<branch-name>`.

Projects opt in with `sharedDesigns: true` in the viewer configuration and a `designStore({ root, revision, catalog })` factory in `turnkey.project.mjs`. Return a stable `projectId`, a `seedSnapshot()` for the first use, and a `validateSnapshot(snapshot, parent)` function for the project's rooms, footprints and catalog. Instances have stable IDs, room IDs, asset revision IDs, room-local millimetres and yaw in degrees. On Node 22.12, enable SQLite with `NODE_OPTIONS=--experimental-sqlite`, or use Node 22.13 or later. The local service stores commits and catalog records in the project's `.turnkey/` directory. Include this directory in local data backups and exclude it from Git. Hosted projects can use the `turnkey/design-store`, `turnkey/design-api` and `turnkey/catalog-service` adapters with durable SQLite and their editor authorization.

Each design pins a geometry revision and immutable furniture revisions. To reopen layouts against a previous house model, supply `loadDesignGeometry(revision)` in the viewer configuration and retain that revision's geometry module, bundled assets and placement rules. Imported furniture is available as soon as its catalog entry is approved. A dimensional proxy is sufficient for placement. A self-contained GLB can supply the detailed model.

For **Extract with AI**, configure `OPENAI_API_KEY` on the server. `TURNKEY_IMPORT_MODEL` and `TURNKEY_IMPORT_BASE_URL` select the model and Responses API endpoint. Paste manufacturer specifications or enter a product URL, review the evidence and units for each dimension, then approve the asset. Room position and orientation are assigned in the editor.

### Design history

The viewer publishes the selected option from a room’s `accepted-target.json` and the image named by its `render` path under that room’s `preview/` directory. A project that uses an option to show an existing condition sets `existingConditionOption` to that option’s ID in `project/viewer.mjs`. Without it, every option is a design option.

Projects with custom drawing builders can supply `levelPlan(levelId)` and `drawings.records` from `project/viewer.mjs`. The optional records accessors are `level(levelId)`, `baseline(roomId)`, `changes(roomId)`, and `target(roomId)`. On upgrading a drawing project, have these accessors return the records you intend to publish. `drawings.buildLevel` receives the same `{ plan, levelRecord, rooms, state, targets, warnings }` arguments. With no records, builders receive an empty level record and no room inputs. A level builder may export its own `plan`, and virtual placement rooms default to their record’s `plan`.

The viewer opens a revision in its Design model. **Before renovation** in history opens the original condition of the selected space. **Display → Show planned removals** highlights the recorded removals in the model. **Back to design** restores the selected room option. For projects with drawing builders, **Construction drawings** opens Existing, Demolition or Proposed plans. The lower-left viewport controls hold the floor layout alongside the view and camera controls. Whole-house drawings start side by side.

Link to a model comparison with `?compare=before` or `?compare=removals`. Use `?drawings=existing`, `?drawings=demolition` or `?drawings=proposed` for a sheet. Existing `condition` links still open their corresponding model or drawing. For a historical model, an entry can provide an exact-revision `links.design` URL in addition to the original gallery, image and review links.

Set `designHistoryUrl` on the default export of `project/viewer.mjs` to show **Design history** in the toolbar. The panel opens from `?history=on` and fetches its JSON feed on first use. A room opens on its own history. The area menu shows other rooms and **All house changes**. A link with `historyScope=room/kitchen` or `historyScope=all` sets the filter independently of the viewer scope. Projects without a feed have no history control.

Supply an `entries` array. Each entry needs a `title`, Git `revision` and `status` (`merged` for changes on main, `open` or `current` for branch proposals). Use an ISO `date` for chronological ordering. List each affected area in `changes` with its viewer `scope`, readable `label` and `summary` of what changed there. A change affecting two rooms appears under either filter. Older records may supply a single `scope` and use their `title` as the description.

Revision details accept `integration` (`direct`, `squash`, or `merge`) and `parentRevision` (previous main revision). When the branch is known, include its `branch`, `baseRevision`, tip `revision` and, if merged, `mergedRevision`. A matching starting revision links to the recorded design. An optional same-origin `thumbnail` illustrates the change. An entry’s `links` can include `preview` for an interactive model, `image` for a saved image, and `review` for its pull request or commit. Use verified URLs for that entry.

## Ship a release

Record pending changes under **Unreleased** in the changelog. When preparing a release, move those entries under a heading matching the package version.

Run the package tests, inspect `npm pack --dry-run`, and package the exact version with `npm pack`. CI verifies tagged versions (for example, `v0.1.0`) and attaches the package archive to the workflow run. Applications that need a single private checkout can commit the resulting archive and its npm lockfile in the project repository. Their collaborators install with `npm ci`, run the project's own preview and validation scripts, and merge through the project's deployment workflow. New viewer capabilities are adopted by updating the project’s pinned archive and lockfile together.

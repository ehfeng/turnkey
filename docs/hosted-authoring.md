# Hosted projects and local Three.js authoring

## Storage and publication decision

A native home can start from measurements alone. For source authoring, configure a project Git repository in **Cloudflare Artifacts** and bind the matching project ID, repository and compute runtime. The [supplied adapter](../server/source-cloudflare.mjs) selects the configured source project. Creating a home through the account directory does not automatically provision a Git repository. See [project storage and compatibility](project-data.md).

| Owner | Responsibility |
| --- | --- |
| Git in Artifacts | Store Three.js modules, project helpers, manifests, checks, and dependency locks. Git supplies file blobs, trees, source commits, refs and ancestry. Use standard Git to diff and merge source or clone a working copy for offline editing. |
| Turnkey project coordinator | Authorize access, track private drafts and visual selections, and own the accepted project branch heads. A project revision pins its source repository and commit, typed model and placements, build inputs, and verified output. A placement-only save can reuse a source commit. |
| Turnkey build service and viewer | Build the pinned candidate in isolation, return an actual 3D preview and diagnostics, validate the complete design, and capture a person's fixture or furniture placement in its coordinate frame. |
| Private R2 storage | Retain large textures, meshes, evidence, dependency archives, renders and frozen viewer files by digest. The source or project revision records the corresponding references. |

Use the Artifacts Worker binding for repository management and path, tree, and history reads. Use a Git client over smart HTTP in a Turnkey-controlled execution environment for multi-file commits and pushes. The documented binding exposes reads and repository operations. The design uses ordinary Git for writes. Cloudflare currently requires Workers Paid and limits new repositories to 1 GB, with a 64 MiB maximum push. Size the imported Git history as well as the current tree before migration. [Workers binding](https://developers.cloudflare.com/artifacts/api/workers-binding/) · [Git protocol](https://developers.cloudflare.com/artifacts/api/git-protocol/) · [Limits](https://developers.cloudflare.com/artifacts/platform/limits/) · [Product availability](https://developers.cloudflare.com/artifacts/)

## The experience in chat

A person connects their Turnkey account in their preferred assistant, then pastes a house link or chooses an accessible project. Both clients call one authenticated remote MCP service over HTTPS. Its tools act on private working copies and return preview links, placement results, and commit receipts. The viewer and local CLI call the same underlying Turnkey services. Turnkey owns the draft files, rendering, validation, and accepted revisions.

| Assistant | Proposed connection |
| --- | --- |
| ChatGPT Work | Distribute a Turnkey plugin using the hosted MCP service. [Work plugin connections](https://learn.chatgpt.com/docs/plugins) |
| Claude Cowork | Connect the same service through a remote MCP connector. Return a Turnkey preview link. An interactive connector could also display the viewer in Claude after testing. [Claude remote connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) |

1. A person asks, “Show me three lighting options for the reading nook.” The assistant resolves the current design revision once and creates three named project branches from that same revision. It experiments in a private draft on each branch, then submits a validated, annotated revision to each. The original design stays available for comparison.
2. One comparison link opens all three room views at the same camera, with each option's intent and room summary. The person drags the second option’s sconce higher and clicks **Use this placement**. Turnkey records the exact comparison, option, version, and wall-relative pose so the assistant can retrieve the choice on the next turn. The person can save the adjustment to that option, preview the combined result, and accept it into the intended target branch.
3. The branch tree lets the person return to the original, compare or continue any alternative, and delete discarded branches. Each client applies its own permissions to its connector actions. Both clients use the same Turnkey revisions and viewer URLs.

**Acceptance test.** Run this workflow independently in ordinary ChatGPT Work and Claude Cowork. During review, move unrelated furniture on the target branch. Accept the second option and verify both changes, its annotation, and both merge parents. Try it again after deleting the sconce's support wall on the target. Verify the conflict names the room and fixture and the original draft remains available. Open the comparison on a fresh browser session and continue even when live chat notifications are unavailable.

## Working copies and commits

### Proposed MCP tools

These are proposed additions to the [existing project service](project-api.md). Every call includes `projectId` and checks the signed-in user's access to the project and draft. The signatures below omit that common argument. The three file tools adapt Git to a chat client that can call remote tools without installing Git. The other operations combine source with design state that Turnkey owns.

Reuse the existing project tools for listing branches, opening revisions, comparing designs, checkpoints, and reviewed merges. Keep one set of those operations across the website, CLI, and both assistants. Git handles the underlying source diffs and ancestry; the project tools also include changes such as a chair moving while the source commit stays the same.

Opening a working copy records the accepted revision and its source commit. An immutable `draftVersion` identifies the source commit plus the typed inputs, placements and asset references for that iteration. Two versions can have identical JavaScript and different sconce positions. Chat reads return only the requested paths or text. The build worker materializes dependencies as needed, and the human's browser fetches preview assets separately.

| Tool and arguments | Result |
| --- | --- |
| `open_working_copy(branch, fromRevisionId, operationId)` | Bind a private draft to that exact accessible revision on the branch’s ancestry. Preserve it as the immutable base. Return `workingCopyId`, `baseRevisionId`, `sourceCommit`, `draftVersion`, and the project entry points. Repeating the same request returns the original copy. |
| `get_working_copy(workingCopyId)` | Resume the draft. Return its branch, base, source commit, latest version, changed paths, and any confirmed visual selection with its instance, pose, frame, and draft version. |
| `list_working_files(workingCopyId, draftVersion, directory?, cursor?)` | List entries from the pinned Git tree, with pagination. |
| `read_working_file(workingCopyId, draftVersion, path, startLine?, maxLines?)` | Read the Git blob at that path and commit. Return the requested text range or metadata for a binary asset. |
| `edit_working_files(workingCopyId, expectedDraftVersion, edits, operationId)` | Apply one atomic file batch, write the resulting Git tree and private draft commit to Artifacts, and return the new draft version, source commit and changed paths. A failed edit identifies its index and path and leaves the prior version available. |
| `read_working_input(workingCopyId, draftVersion, component, group?, id?)` | Read the model, design, catalog or records at this version. Supply a collection and record ID to fetch a single fixture or room. |
| `edit_working_model(workingCopyId, expectedDraftVersion, edits, operationId)` | Apply typed room, catalog, furniture or record edits to the private draft. For new catalog items, provide matching geometry through the source files before review. Full component replacement stays internal to the HTTP service. |
| `preview_working_copy(workingCopyId, draftVersion, view?)` | Build the exact snapshot. Return `previewId`, `draftVersion`, and `status`. A ready result includes the access-controlled 3D viewer URL and a rendered still when requested. House and room views without a still share the same scene build. A failed result includes build diagnostics. Reissue with the same snapshot and view to check a pending build. |
| `review_working_copy(workingCopyId, draftVersion, cleanBuild?)` | Compare the strict build with the pinned base. Return the viewer URL, a report ID bound to the inputs, affected rooms, shared changes and placement diagnostics. This can run without a preview request. |
| `reconcile_working_copy(workingCopyId, draftVersion, ontoRevisionId, operationId)` | Three-way compare the original base, draft and new branch head. Produce a successor draft pinned to the new base, or return explicit conflicts; preserve the old draft and its review. |
| `commit_working_copy(workingCopyId, expectedDraftVersion, expectedHeadRevisionId, reportId, intent, summaries, operationId)` | Require a matching report and annotations covering its affected rooms and any shared scope. The expected head must equal the draft base and the actual branch head. Validate that exact candidate, reusing verified output for identical inputs. On success, atomically advance the Turnkey project branch and return `revisionId`, `sourceCommit`, branch and permanent preview URL. A prior preview is optional. |

Hosts can implement `repository.editWithChanges(commit, edits, changesFrom)` to return the new `commit` and cumulative `changedPaths` in one Git job. Older workers can return just `{commit}` and let the coordinator call `repository.changes`. Pass `requireEditChanges: true` to `createSourceWorkingCopies` to reject a missing path list from that combined call. Plain `repository.edit` still uses a separate path lookup.

If the combined result includes `profile.fetchedPackBytes` (a nonnegative safe integer) and `profile.reusedGitRepository` (a boolean), `edit_working_files` returns those two measurements in the retry receipt. The byte count covers the incoming Git pack and can be zero when the host reuses an exact verified snapshot.

For quick inspection, pass `"view": {"backgroundValidation": true}` to `preview_working_copy` or use `turnkey worktree preview --fast`. Add `roomId` to focus on a room. The returned `viewerUrl` opens after the scene and any requested still are ready. New fast renders say **Draft · Unvalidated**. They check model references and geometry resources up front and defer measured placements and surface review. Do not combine this option with `cleanBuild`.

Read `validation.status` on the preview or call `get_working_copy` and check that its current `draftVersion` matches. A check can be `pending`, `passed` or `failed`. Check failures can include a code and first diagnostic. Use `review_working_copy` on the exact version to wait for the complete result, retry a failure or recover after a server restart. The fast rendering stays fixed. Review supplies the full-detail URL, diagnostics and report ID. Only a successful review of the exact version can authorize a commit.

To see the back of an object, pass `"view": {"roomId": "studio", "orbitDeg": 180, "includeStill": true}` to `preview_working_copy`. The angle is relative to the default room view and ranges from −360 to 360 degrees. For an interactive view alone, omit `includeStill`. You can also append `&orbitDeg=180` to a room preview URL. Existing frozen viewers retain their original controls.

On a host with separate still rendering, a camera change can reuse the compiled scene for the same draft version, runtime and room scope. Each angle gets its own JPEG. A failed capture leaves a successful scene available for retry. Check `profile.reusedBuildFrom` for reuse and `profile.render` for capture timings when available. A clean build still recompiles the full scene. Hosts without a renderer continue to build and capture together.

After opening a whole-house preview, you can ask for a room image from that scene. Use the same working copy, draft version and `backgroundValidation` setting. For example, after a fast house preview, pass the following view to `preview_working_copy`.

```json
{"view":{"roomId":"studio","includeStill":true,"reuseHouseScene":true,"backgroundValidation":true}}
```

When the host can verify and render the house preview, the room camera uses its full detail, output ID, navigation and diagnostics. This skips the room build but can cost more to render than a reduced-detail room. If the house scene is unavailable, the host follows the usual room preview path. Check `draftRoomId` for a partial result. This option requires a room and a still. Omit `cleanBuild`.

An authorized `get_working_copy` can start compute while you inspect an unvalidated draft. On supported hosts a new build returns optional `profile.host` measurements. `computeWaitMs` measures how long job creation waited for readiness. `computeStartupMs` includes work done before the preview. `cachedAssets` counts inputs already on compute. `packedAssets` counts inputs retrieved from verified storage packets and uploaded. A repeated preview can return its original build profile. See [production performance](performance.md) for comparisons.

Signed previews in a standalone tab use a stable geometry URL and a private browser cache. Each request presents the current signed grant and the server checks the output inventory before returning unchanged geometry with HTTP 304. Older viewers and opaque sandbox frames continue to use relative blob URLs. On hosted still renders, `profile.render.reusedFiles` and `transferredFiles` count unique file digests across recent scenes for the same editor, repository and runtime.

On a host with [room drafts](../templates/hosted-source/README.md#room-drafts) enabled, a normal `view.roomId` request returns `draftRoomId` and a labeled, partial preview. The compiler selects assigned meshes and furniture, shared surfaces, openings and relevant level builders. It measures placements before producing any reduced-detail geometry. Other rooms and their source errors can be absent. `profile.geometry.detail` reports source and preview bytes for the files reduced. `profile.geometry.viewFingerprints` identifies the selected geometry files for each view, independent of the camera and scene metadata.

For a full preview, omit `view.roomId` or request `view.cleanBuild` to rebuild the whole scene and still open the chosen room. Review of a room draft requires a full-detail build, so expect a different output ID. The full review validates all source bindings, geometry and placements. Only its report can authorize publication.

When the source, inputs, runtime and retained scene match the base revision, a new working copy can reopen that scene without compiling. Its profile reports `reusedBuildFrom: "revision"`. A full preview that passes all strict checks can supply the scene for review of the same draft version. Review then reports `reusedBuildFrom: "preview"`, computes the changes and issues a separate report ID. Preview diagnostics or a builder without explicit strict validation require a separate strict build. New revisions record changed room IDs in `affectedObjectIds` for source geometry. Individual meshes inside a builder have no automatic change IDs.

Independent QuickJS room and asset builders opt in with `export const turnkeyIncremental = 'geometry-v1';`. See [incremental builds](../templates/hosted-source/README.md#incremental-builds) for eligibility and captured project configuration. In local and hosted builds, `profile.incremental` reports `eligible`, `reused` and `rebuilt`. Rebuilt parts include both cache misses and builders that need the shared QuickJS context. These shared builders run together in source order with the complete state. Each eligible builder runs in its own context on a miss. Standalone room views count as separate jobs. Unresolved dependencies or a violation of the isolation contract can trigger a full build.

After compilation, `profile.geometry` reports cache reads and writes, original and assembly JSON parsing, normalization, pending placement checks, measurements and projections in milliseconds. `originalReadMs` covers input reads during builder selection. `assetReadMs` covers assembly reads including verification of additional assets. `preparedHits` counts normalized results and unchanged markers. `preparedBytes` counts the normalized bytes read, excluding markers. `analysisHits` and `analysisMisses` cover document checks, measurements and empty room projections. These timings describe parts of the compiler stages and should not be added to them. Reopening an existing scene can skip compilation entirely.

`profile.incremental.handoffHits` counts jobs that supplied exact intermediate results from a deferred whole-house preview. These are separate from `reused` prepared parts. From 0.67.0 the pending strict review can take the entire ordered output of a shared builder group once, even for modules using imports or randomness. It still verifies inputs and runs validation. A cache miss, expiration, restart or oversized result can require normal execution. See [reuse boundaries](performance.md#compiler-reuse-boundaries).

`profile.work.builderRuns` counts builder attempts, including retries. Use `builderInputBytes`, `builderOutputBytes` and `serializeOutputMs` to check the cost of moving data through the builder runtime. `profile.geometry.rebuiltBytes` counts normalized geometry bytes from executed jobs, excluding unchanged markers.

For large numeric attributes, QuickJS can reconstruct ordinary arrays from a binary transfer. Input byte counts still measure the equivalent JSON arguments. When this path runs, the completed `Serialize builder inputs` entry in `profile.runtimeTimings` includes `numericInputBytes`, the size of the binary portion. These timings sample a limited number of runtime events. Clean builds use JSON throughout.

On supported hosts `profile.host.restoredParts` counts parts loaded from private storage after a restart. A restored entry only helps if this build needs that exact part. `savedParts` counts entries in a newly saved index. Reopened scenes can return the original profile. For a comparison, use a fresh draft and a separate `cleanBuild` on that same version. Compare strict outputs with strict outputs. A fast preview includes its unvalidated label in the output.

Compare `output` (all generated and retained geometry), `house` (the whole-house view) and `rooms[roomId]` (the first 128 rooms in model order). Each reports unique `blobs` and uncompressed `bytes` after room selection, catalog lookup and presentation substitution for the requested view. All views also load the shared `output.sceneBytes` of JSON. These sizes exclude viewer code, browser caching and transport compression.

Only successful, strictly validated builds populate the strict cache. Draft geometry can also be reused in later drafts of the same scope. The compiler verifies the original bytes on every build. For unchanged geometry, drafts can reuse a successful document check from a strict build by the same editor on the same repository and runtime. Full validation checks current placement envelopes and collisions even on hits. A missing or corrupt cache file triggers a rebuild. To compare outputs, request `view.cleanBuild: true` on a preview or `cleanBuild: true` on a review of the same draft version. This runs the same policy with an empty part cache. Check the output ID and scene fingerprint. A mismatch blocks publication of that version.

When a builder creates or moves a Three.js object, return the live object so Turnkey updates transforms before serialization. If you call `toJSON()` inside `editRetainedPart`, call `root.updateMatrixWorld(true)` after the last pose change first. A serialized document contains the saved local matrices. Turnkey cannot recover a transform that was never written to them.

Batch entries use project-relative paths. Their shapes are `write(path, text)`, `replace(path, oldText, newText)`, `move(from, to)`, `delete(path)`, and `attach(path, sha256)`, with the operation name in the JSON field `op`. Reject paths outside the working copy. An exact replacement must match once. A write can replace a whole file or add a new module.

For example, a synthetic project's sconce builder contains `const shade = new THREE.ConeGeometry(0.12, 0.18, 32);`. After reading it, the assistant could send this tool call to change the actual construction of the shade:

```json
{
  "name": "edit_working_files",
  "arguments": {
    "projectId": "studio",
    "workingCopyId": "wc_7",
    "expectedDraftVersion": 0,
    "operationId": "curve-shade-1",
    "edits": [{
      "op": "replace",
      "path": "assets/sconce/model/build.mjs",
      "oldText": "new THREE.ConeGeometry(0.12, 0.18, 32)",
      "newText": "new THREE.LatheGeometry([new THREE.Vector2(0.03, 0), new THREE.Vector2(0.09, 0.06), new THREE.Vector2(0.12, 0.18)], 48)"
    }]
  }
}
```

On success the tool returns draft version 1. Previewing version 1 leaves branch history untouched. If a person confirms a new pose in that preview, Turnkey applies the pose against its draft version and returns a new version. The assistant can read the pose and preview or commit that version. A stale draft or branch head returns a conflict and the current version or head. Retry an identical mutation with its original operation ID after a lost response. A validation error returns diagnostics and preserves the draft.

### From a Git commit to an accepted design

1. **Prepare the private source.** Turnkey writes each source edit batch as a Git commit. Keep the proposed commit reachable under a service-owned ref, then advance the draft version in the coordinator only if the previous version still matches. A browser placement advances the draft version with the same Git commit and the new placement data. For three alternatives, create three named project branches from one exact accepted revision and open a draft on each. A preview link records its draft and version.
2. **Build and validate.** Resolve the exact Git commit, typed inputs, R2 digests and toolchain, run the project in an isolated build environment, and store verified outputs by digest. Bind the build receipt to all of those inputs. A preview can cache the build. A subsequent placement or source change requires validation of the resulting candidate.
3. **Accept the design.** Ensure the source commit is reachable under a retention ref for the accepted design and the referenced R2 objects exist. Then compare the draft version and branch head and commit the revision, branch update, operation receipt and event in one coordinator transaction. An interrupted Git push or R2 write cannot advance the branch. An identical retry returns its original receipt. Unused prepared objects may be collected after checking draft, revision, checkpoint and release references. Artifacts push events can schedule work; only the coordinator can publish a design.
4. **Reconcile a changed head.** Use Git's three-way merge for source files and Turnkey's stable-ID merge for typed records and placements. Validate their combination against the new head. Surface overlapping source edits or invalid placements with their file or object IDs. Keep the original draft so the agent can resolve the conflict or publish an alternative.

Turnkey mediates access to private drafts. Artifacts Git tokens grant access at repository scope. A local checkout can use an authenticated Turnkey export and submit changed files, or a short-lived token to an isolated repository seeded only with the authorized revision and its permitted history. Keep shared-repository write credentials inside Turnkey. Both paths submit to the same acceptance transaction. [Artifacts authentication](https://developers.cloudflare.com/artifacts/guides/authentication/)

### Local authoring workflow

The agent authors in a private working copy. The hosted Turnkey project owns accepted revisions, their editable source, and their history. The following workflow also applies when a developer or local agent uses a filesystem checkout.

1. **Open a branch locally.** Select the hosted project and branch. Turnkey downloads the exact revision, its typed model, editable source files, and required assets. The working copy records the project, branch, and base revision. A project revision remains reproducible after the branch advances.
2. **Author locally.** The agent can rewrite the whole Three.js scene, reorganize modules, add dependencies or assets, change measurements, or implement new interactions. The working copy can be incomplete between edits. Once dependencies and assets are available, the agent can iterate offline and preview locally whenever the project builds.
3. **Commit an iteration.** An authorized agent can commit directly to its chosen branch. Turnkey builds and validates the submitted candidate against the expected branch head. On success it accepts the source and matching outputs as one revision and returns a preview link. On failure it returns diagnostics identifying the failing build step, file, or object and leaves the working copy available for another attempt. Human review is optional. A design commit requires no site deployment.
4. **Reopen or merge.** A second editor can open the saved revision in a fresh directory and continue editing the same JavaScript. Merge independent changes by stable object ID and source path. If a browser edit changes an input used by a modified builder, rebuild and validate with the merged inputs. Surface conflicts for incompatible edits and keep the local work available.

### Record-only revisions

Use `edit_working_model` with `add_measurement`, a fresh record ID and `supersedesId` for a correction. Keep the original units, normalized millimeters and evidence links. Review the exact draft version and commit its report against the expected head as usual. When review returns `reusedGeometry: true`, Turnkey validated records and their references and verified the accepted artifact. It did not run the geometry checks again. Read measurements from the revision’s `state.records` or `read_working_input`. The immutable preview can still contain the earlier record snapshot.

Turnkey compares every component except records against the accepted revision, including the source commit, bindings, catalog and placements. An unchanged capture with no active builders can reuse its output directly. For other builds the local Git adapter or private compiler inspects the selected pinned entry points without executing them. Direct destructured builder inputs and static property reads can establish independence. Dynamic access, escaping the state to a helper, side effects during module initialization or an unreadable dependency require a normal build. A builder that consumes a changed value runs again with normal placement and mesh validation.

Custom hosts supply `verifyRetainedPreview({outputId,sceneFingerprint})` and, when builders are present, `repository.recordsIndependent(state,previousRecords)`. Both must return true for reuse. A missing verifier, missing retained file or unsupported inspection falls back to compilation. An explicit `cleanBuild` always requests a fresh build. To restore inherited scenes after geometry changes, the optional `retainedSceneWithRecords(build,records)` adapter verifies the old scene and returns its fingerprint with only records refreshed. Without that adapter the original exact fingerprint check applies.

## What a revision owns

| Part | Stored with the revision |
| --- | --- |
| Typed house data | Levels, room footprints, walls, openings, finishes, furniture instances, and their stable IDs. Existing browser and agent edits continue to use these records. |
| Editable source | The Artifacts repository ID and exact Git commit resolve the complete source tree. Project manifests in that tree identify builder entry points, object IDs, schedules, required external asset digests, checks and toolchain pins. Retain the dependencies required to rebuild. |
| Built output | Renderable geometry, materials and textures for each build, the exact input and source revisions, and the compatible viewer version. Retain required interaction modules for elements such as operable doors. |
| Project records | Evidence, decisions, permits, drawings, frozen deliverables, boards, and catalog revisions. Preserve recorded links to the relevant model revision. |

Expose a stable identity, asset choice, and placement frame for objects the project makes movable in the viewer. A sconce builder can generate every surface in Three.js and use the saved placement to mount it on the selected wall. A sculpture or staircase can be entirely procedural. Typed records and builder dependency declarations are useful where the project uses them. Turnkey can rebuild the whole project when affected objects cannot be determined. Existing source-free projects continue to use the typed renderer.

A browser save that changes a builder input triggers the same rebuild on the host. Verify the outputs against the submitted source and inputs before advancing the project branch. If a build fails, keep the last published revision available and return the error to the editor with its draft intact.

Validation applies to the candidate as a whole: it must build with the submitted inputs, resolve the assets and viewer it references, and satisfy the applicable model, placement, and project checks. Run executable project output in an isolated viewer. Custom geometry and interactions can evolve without adding a Turnkey edit command for each new design technique.

## Commit intent and room summaries

Local edits, Git scratch commits, and draft previews can be incomplete or unannotated. Every newly published design revision on every branch carries the author’s **intent** (why) and a brief **TL;DR** for each affected room (what changed). Agents can draft both from the conversation and review report. A homeowner making a visual edit can reuse their instruction or add a short reason; Turnkey can prefill the measured change. Never invent a motive. Preserve the author and the immutable report used at acceptance. For a source-only refactor, summarize the source change and state what the build comparison found. Legacy revisions without recorded intent display that fact.

Turnkey computes impact from the candidate and its base. Compare stable objects, asset instances, world geometry and material or behavior changes by room, including both rooms for a move between rooms. Use stable content fingerprints that exclude transient Three.js UUIDs. Follow shared asset usage across rooms. Where arbitrary code prevents reliable attribution, identify the affected scope as shared or unknown and require a summary there. Show the evidence and coverage to the author; never infer the reason from a mesh diff. A stale report or missing room entry returns a specific correction before publication. Keep intended scope and observed impact visible when they differ. The host can check coverage and measured values; the meaning of an author's prose remains their assertion.

For example, the intent might be “Keep the reading light clear of the new headboard.” The bedroom TL;DR might read “Raised the left sconce 80 mm on the same wall. The right sconce stayed in place.” Bind that note to the measured instance change. If the edit also modified a shared fixture used in the hall, the report asks for a hall summary too. For a merge, summarize the accepted result relative to the target parent, record both parents, and link the option's original intent. A restore records its own reason and the changes from the previous head.

## Spatial validation at commit

Turnkey runs physical placement checks on the assembled candidate, including placement-only saves and merges. Projects expose stable instance IDs, support contacts, mounting frames and collision shapes for physical objects. Resolve these after parent and room transforms. Compare the couch's feet to the actual supporting surface and the sconce's mounting face to its wall. Check for interpenetration of distinct physical objects, allowing intended contacts such as a sofa on a rug or a mounting plate against a wall. Use broad bounding boxes to find pairs and check the relevant shapes before rejecting a placement. Version the contact and penetration tolerances. An unmeasured support or collider for a changed placeable gets an actionable missing-data result; a guessed bound cannot certify placement.

For catalog assets with a subdivided placement envelope, strict source builds match the declared solids to closed cuboid meshes in the retained asset. Use one static cuboid mesh per solid, with faces aligned to the asset axes and each face triangulated into two triangles. Nested groups can position the cuboids. Assets with animation clips require a single enclosing box. The collision check uses measured bounds. Assets with a single overall envelope use the full bounds. An unverified subdivision shows a diagnostic during placement validation and blocks publication.

For a floating couch, identify the couch, floor, and measured gap. For two superimposed sconces, identify both instances, their room and mount, and the measured overlap. The editor can open that diagnostic at the offending object and correct the private draft. A rejected commit keeps its branch head. Check a fixture's geometry and attachment again after a shared builder or wall changes, even if nobody edited the fixture's pose. Record validation coverage for older imported designs.

## Branch tree and three-way visual comparison

**Versions** shows named alternative branches growing from the revision where they forked. Select a node to open its exact house, associated Git source commit, intent and room summaries. Show both parents on a merge. **Back** follows the parent on the selected branch, with the other merge parent available. **Forward** follows the path just visited or lets the person choose a child at a fork. Browsing has no write effect. **Branch from here** starts work at a historical revision; **Restore** creates a new annotated revision on the selected branch. Multiple design revisions can share a Git SHA when only placements changed. Show the pinned Git source history in revision details and distinguish private scratch commits from published, viewable designs.

A comparison pins three option revisions from a common starting point, their room ID and a synchronized camera. Show a labelled pane per option side by side, with a selectable pane on narrow screens. Keep independent changes elsewhere in each branch visible in the summaries. A person can return to the same comparison even after a branch advances.

```mermaid
flowchart LR
  Base["Bedroom before lighting change"] --> A["A · Pair of sconces"]
  Base --> B["B · Reading lights"]
  Base --> C["C · Pendant"]
  Base --> Main["Main · Chair moved"]
  Main --> Merged["Main · Chair move and reading lights"]
  B --> Merged
```

- **Accept option** names the source revision and target branch and shows the complete change to that target, including other rooms. Prepare a merge against both expected heads, rebuild, check placements, and annotate the result. If a tip moved, keep the original comparison and offer the updated merge preview or a new branch from the exact older option. Never silently substitute its latest version.
- **Delete branch** removes its active pointer after checking the branch identity and expected tip. Protect the default branch, indicate unmerged changes, and keep historical revisions, checkpoints, merges, and pinned comparison links accessible under their existing permissions. Surface draft work on a deleted branch and let its owner continue from a retained revision on a new branch.
- The MCP service reuses branch creation, checkpoint, comparison, merge, and restore operations. Add a paginated graph read across branch tips and retained forks, plus an idempotent branch-deletion operation. Index parent and child edges by design revision ID. The website and both chat clients use the same branch lifecycle and commit annotations.

## Human preview and placement

Open the selected iterations at the same room and camera so a person can inspect what changed. For a visual adjustment, choose an item or swap its variant, point at the intended surface, then drag, nudge, or rotate it in context. For a sconce, preserve its wall attachment, height, offset along the wall, and orientation. For a chair, preserve its room, floor position, and yaw. Preview the result immediately and allow undo. An explicit save submits the placement through the same Turnkey validation as an agent commit. Architectural redesign stays in the local authoring workflow.

**Future MCP interaction.** An agent could ask the person to “choose a sconce and show me where it goes.” Turnkey would return the choice and exact pose from the viewer as a placement event, including the request ID, project, branch, base revision, instance or selected asset, and reference surface or coordinate frame. The agent could also propose a placement through MCP for the person to refine visually. A confirmed gesture can return a draft result and its preview session ID to the requesting agent without saving the design. A saved placement carries the accepted revision and event ID so reconnecting agents can pick it up once. Intermediate pointer motion belongs to the preview. The transport for live draft events is an implementation choice. Test the round trip by having the person tilt a sconce visually and the agent reproduce the identical placement from the returned event.

The Turnkey service owns deployment, project routing, identity, access checks, and viewer releases. Project-specific model code and evidence belong to the hosted project. Existing public links retain their viewing access and camera or room selection. Editor access, private drafts, source downloads, and saves use project permissions.

When replacing an existing viewer, map its public links, editor identities and branch permissions before switching traffic. The project operator owns those mappings and the recovery record. [Migration and recovery procedure](migration-plan.md)

## Implementation and verification

The package includes source working copies, pinned file reads, atomic edit batches, annotated publication, placement validation and the branch comparison UI. The filesystem checkout uses the same services as MCP. The local builder runs project modules in QuickJS WebAssembly. A project that needs real canvas textures can set `runtime` to `browser` in `turnkey.source.json` and use an installed sandboxed Chromium via the server setting `TURNKEY_SOURCE_BROWSER`. Project-relative ES modules and explicit `imports` bindings are available to both runtimes. The committed preview retains the resulting geometry, materials, textures and native placement state.

For a source room, set `rooms.<roomId>.option` in `turnkey.source.json` to choose an option. Both runtimes select the first supported value from the manifest option and the builder’s `DEFAULT_OPTION`, falling back to `''`. Supported IDs come from the builder’s `options` array (strings or objects with an `id`) and the room’s `furniture.csv` entries with an `option_id`. An explicit empty string selects the blank option when listed. Builders with no selectable IDs still receive an explicit manifest option. Each `buildRoom` call receives the selected option and the [matching furniture rows](../templates/room/README.md#furniture).

A native furniture instance needs a catalog placement envelope and a measured support. A procedural room builder can mark a returned group with `group.userData.turnkeyPlacement = { id, support: 'floor' }`. A wall fixture uses `support: 'wall'` and `wallMount: { wallId, side }`. The validator measures the tagged geometry after nested transforms and checks it alongside registered placements. Historical captured meshes require a mapping to identify movable objects and their support. A finished image alone cannot establish either.

The importer can record a legacy fixture under `sourceBindings.pendingPlacements` with its mesh ID, item ID, room and original mesh pose. The accepted snapshot preserves its original geometry. A later change to its shape or position must retain the item ID and declare a measured placement using that ID. To remove the fixture, leave an empty group with the original `itemId` and set `userData.turnkeyRemovedPlacement` to that ID. Surface finish edits can preserve the original pose. This lets a homeowner review a proposed correction on its own branch.

A builder can set `group.userData.turnkeyRoomEnvironment = { sigma: 0.04, matteScale: 0.4, reflectiveMetalness: 0.3 }` to apply Three.js room-environment reflections to that group's materials in the frozen viewer. Each value ranges from zero to one. `sigma` controls environment blur. Matte materials scale their existing environment intensity by `matteScale`. Metals at or above the threshold, clear coats and transmissive materials keep their authored intensity. Materials with their own environment map retain it.

The private migration rehearsal uses a restored SQLite database, verified retained blobs, and Git objects recovered from the source repository and historical archives. Production acceptance requires verifying each editable native head, preserving historical branch pointers, exercising real account authorization, and reconciling live writes immediately before the switch. [Coordinator](project-coordinator.md) · [Revision API](project-api.md)

When a captured part has different geometry in the whole house and a standalone room, its builder receives each original document separately. The whole-house invocation omits `roomId`. The standalone invocation supplies the room ID. A finish change can apply to both in the same function while retaining their distinct wall lengths, floor edges or openings.

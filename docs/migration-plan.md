# Migrate a source-backed project

Record the original project revision, Turnkey version and corresponding model fingerprints in the project's migration record. Retain the source and verification results for each rehearsal. [Project design](project-spec.md)

## Phase gates

The [hosted authoring design](hosted-authoring.md) covers project source, deployment, and recovery. Its acceptance checks include editing procedural source from a fresh directory and preserving browser edits across publication.

1. Baseline and inventory: preserve full Git ancestry and refs, authored sources and releases; establish current validation and model fingerprints. Independent review must distinguish source equality, scene equality, browser behavior, and live database coverage.
2. Versioned project foundation: immutable project revisions, branches, CAS/idempotency, three-way merge plans and resolutions, reverts, durable events, import contracts. Test with independent synthetic projects; no project data in Turnkey.
3. Interfaces and integration: shared HTTP/MCP services and discoverable schemas; project adapter and website branch/history/merge controls. Ensure legacy writes cannot create a second authority. Preserve pinned builder behavior and optional project hooks.
4. Import and parity: import full available Git history and legacy database export with provenance; reconcile incomplete historical associations explicitly. Compare source, scene, and behavioral output against baseline. Do not represent a repository-only import as a completed production migration.
5. Cutover: verified database/assets backup, full dry run, final export under write freeze, publication and rollback. Deployment must not precede evidence of parity.

## Import project source into Cloudflare Artifacts

Use this procedure to add editable Three.js source to an existing native project. Turnkey's coordinator continues to own branch heads and accepted revisions. Each source-backed revision pins an immutable Artifacts commit and the matching build and asset digests. [Hosted authoring design](hosted-authoring.md)

1. **Capture both histories.** Take a consistent private coordinator backup and blob inventory. Record every branch head, checkpoint, pinned viewer, catalog revision, board and layout. Separately capture the original Git objects and refs in a verified private bundle. Preserve recorded Git ancestry and the native revision graph, including their original identifiers. Carry incomplete historical associations forward as recorded.
2. **Seed an independent source repository.** Create a private project repository in Artifacts. From the reviewed project checkout, push a source commit containing project-owned model builders, schedules, textures or digest references, viewer hooks, validation scripts, entry points and pinned dependency inputs. Trace actual imports through a clean build. Inventory files outside the earlier export's selected directories. Keep credentials and deployment configuration with the host. Keep large binaries, frozen builds and private evidence in access-controlled object storage and verify each referenced digest. Record the original Git commit, tree and path mappings for the seed. Measure file and transfer sizes before pushing. [Artifacts Git access](https://developers.cloudflare.com/artifacts/api/git-protocol/) · [Artifacts limits](https://developers.cloudflare.com/artifacts/platform/limits/)
3. **Reconcile each active branch in staging.** Build the original source against its recorded typed model and placements, then compare that baseline with the branch's actual head. Replay native edits by stable ID, including changed walls, finishes, catalog choices and furniture poses. Where a builder hard-codes an edited value, update its input or resolve the design conflict before publication. Preserve unrelated boards and records. Validate a child of the exact head containing the reconciled model, source commit, asset references and matching build. Keep original checkpoints and frozen historical viewers addressable by their existing IDs.
4. **Prove independent authoring and recovery.** Disconnect the original checkout and remote. From a fresh working copy, edit a project asset in Three.js, build and save it to an alternative. Open that revision in a second copy, change it again and merge it with a concurrent browser placement. Verify the edited geometry and exact pose. Compare doors, lights, camera-dependent visibility, floor and wall links, and historical views with the pinned originals. Restore the coordinator, Artifacts source refs and private blobs into a separate installation and repeat the reopen, build and render checks.
5. **Transfer writes and retain rollback.** Rehearse in staging first. At cutover, pause writes, capture the final database recovery point and matching source and blob inventory, reconcile any new heads, then verify digests, route aliases, access and signed-in saves. Keep a single coordinator accepting writes. Record the prior routing and deployment alongside the recovery point. If rollback follows new writes, capture those revisions and their source commits and assets, reconcile them, and verify the restored head before reopening edits. Retire the previous deploy job after independent authoring and recovery pass.

### Prepare source for a captured design

Run this command against a restored, private project directory. Select the reviewed source commit that corresponds to the native revision. For a sanitized source import, retain the mapping to its original Git tree.

```sh
turnkey prepare-source --project "$PROJECT_DIR" --project-id "$PROJECT_ID" \
  --revision "$NATIVE_REVISION" --repository "$PRIVATE_SOURCE_REPO" \
  --source-commit "$SOURCE_COMMIT" --output "$NEW_PRIVATE_DIRECTORY"
```

The new directory contains a bare Git repository, a migration receipt and `source-bindings.json`. The seed commit adds a Three.js module for every captured mesh and catalog asset, grouped by room or level. Each module receives the original Three.js document and can return an edited document or a replacement group. Its relative imports can reference new project modules. Bind an original procedural builder by importing it in the part's entry and comparing a baseline rebuild with the original capture, including its transform, geometry and materials. Each binding records the original geometry digest. Opening the seed uses those retained bytes directly.

In staging, attach the generated binding record to `importProvenance.sourceBindings` on a child of the receipt's native revision. Build from the seed commit and verify the saved preview. Source and model edits then use the working-copy publication path. Repeat for each complete native head. Source-only historical revisions retain their Git pointers and frozen views. A local backup of a source-backed project also verifies the accepted and draft Git commits and the digest-indexed preview files.

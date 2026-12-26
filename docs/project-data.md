# What makes up a Turnkey project

To reopen a design, start with its **project ID and revision ID**. A branch names a moving head. A checkpoint names one revision. The same project Git commit can describe several furniture layouts, and one layout can survive several changes to the builders.

This guide describes the version 1 [project contract](../schemas/project-v1.json). The [project spec](project-spec.md) also describes planned work. For the capabilities installed on a particular host, call `get_model_documentation` with the project ID and revision ID. Inspect `editPath` and the available tools. Topic `ownership` includes the furniture schema.

## Follow one save

In the [source working copy fixture](../tests/source-working-copies.test.mjs), a bench starts at x = 900 mm in a room. The editor moves it to 1300 mm, then changes the builder in a separate save. These labels stand for opaque identifiers.

| Accepted revision | Design component | Project Git commit | Bench x in mm |
| --- | --- | --- | ---: |
| Place bench | D1 | G1 | 900 |
| Move bench | D2 | G1 | 1300 |
| Change builder | D2 | G2 | 1300 |

The project store deduplicates equal JSON components of the same kind within a project. A placement edit can change the build without changing Git. A records-only edit can reuse verified geometry. Neither a Git SHA nor a render output ID uniquely identifies an accepted design.

## Where to read and write

| Data | Authoritative location | What crosses the boundary |
| --- | --- | --- |
| Branch heads, checkpoints and ancestry | [Project store](../server/project-store.mjs) in SQLite | `project_branches.head` and checkpoint revision IDs refer to immutable `project_revisions` rows. A merge records both parents. |
| Private proposals and their decisions | [Proposal history](../server/proposal-history.mjs) in SQLite | Discussions and decisions survive design restores. An accepted branch merge records its plan and decision IDs. |
| House, furniture, boards, records and optional extensions | SQLite `project_components` | Each revision maps component kind to local component ID. The store resolves by project, ID and kind. Use the resolved `state` for design values. |
| Editable Three.js and project files | [Project Git repository](../server/source-git-node.mjs), when configured | `state.source` pins the repository ID, commit, entrypoints and accepted build. The application repository has its own release history. |
| Private drafts and reviews | [Working copy tables](../server/source-working-copies.mjs) in SQLite | A draft combines the base revision, Git commit and typed overrides. A review applies to one draft version. Drafts can be incomplete. |
| Images, meshes and evidence | [Retained storage](../server/project-coordinator-assets.mjs) | SQLite keeps associations and file metadata. Hosted storage uses private buckets. Local projects keep files under `blobs/`. A file explicitly attached to source also has a Git copy. |
| Compiled output | [Native preview mapping](../server/project-native-preview.mjs) or `state.source.build.outputId` | A manifest identifies retained files. The [hosted render projection](../hosted/worker-projection.mjs) filters private data and assigns local catalog aliases. Use the project API for edits. |
| Access, sharing and live sessions | Hosted directory, sharing and collaboration services | Project identity and membership checks also apply to historical reads. Moving a branch or restoring a design does not grant access. |

Local project commands use `project.sqlite`. Each hosted project coordinator uses [SQLite-backed Durable Object storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/). Standalone file-based viewers and their optional `.turnkey/` design stores have a [separate workflow](../README.md#shared-furniture-layouts).

### Three kinds of revision to distinguish

* **Native** projects can start from measurements alone. The typed model, catalog and placements drive rendering. Use `evaluate_project_edits` and `apply_project_edits` when available.
* **Source-backed** projects also use editable builders. The host checks project-specific repository bindings. File edits write Git snapshots. Typed edits update draft inputs. Publication checks the verified review, current draft and expected branch head before committing in SQLite. A failed publication can leave a private snapshot without advancing the project. See [hosted authoring](hosted-authoring.md).
* **Imported history** can reference a legacy `repository.commit` or captured `importProvenance.sourceBindings`. `completeness: "source-only"` means some historical state is unknown. Hydration creates a complete child with reconstruction evidence. An empty furniture layout is different from an unknown layout. A complete legacy revision need not have a typed model.

## Data rules

- The revision envelope, model and design each carry their own version. The package release, MCP transport, collaboration protocol and render output have separate identities. An omitted legacy revision version reads as 1. An explicit unsupported revision version stops import or reading. Preserve the original and migrate on a copy.
- A complete resolved revision includes `design`, `boards` and `viewer`. Setup adapters may supply defaults. Store measured geometry in `model`, asset definitions in `catalog`, placements in `design.instances`, and decisions and evidence in `records`. A room mesh with a level must identify the room's own level.
- Plan geometry uses level-local millimetres. A placement uses its room frame, with z up and yaw in degrees. A furniture ID names the placed instance. Its `assetRevision` identifies the asset. A renderer alias such as `item-0` can change when catalog order changes.
- Project writes reject unknown fields on furniture snapshots and instances. The saved snapshot and placement edit share a [closed instance schema](https://json-schema.org/understanding-json-schema/reference/object#additionalproperties). Keep public projections selective. Adding a persistent field requires checking normalization, schema, edits, merge, backup, disclosure and MCP documentation together.
- [Project extensions](project-extensions.md) have separate namespaces and versions. A build without a compatible handler preserves them and blocks changes to the components they depend on. Project access controls apply to the whole revision.
- A correction links both ways and cannot form a cycle. Replacing a decision preserves its question and marks the old answer superseded. Independent first entries in omitted optional model tables or the asset catalog merge by ID. Conflicting additions to the same ID require review.
- A patch has explicit presence flags because null is a value. Apply it only to its expected revision. If changed fields, removed rows or order disagree with the cache, fetch the exact resulting revision. Untouched fields cannot be verified from a patch alone.

## Moving a project between application versions

Keep the project on one authoritative coordinator. Merging application code cannot register a home, transfer credentials or reconcile two independently edited project histories. The supplied [hosted adapter](../server/source-cloudflare.mjs) uses an explicitly configured source project and repository. Arbitrary per-fork routing would require additional work.

1. Record the application and builder versions, project ID, branch heads, checkpoints and active drafts. Capture the database and matching source refs, original assets and outputs. Keep the previous environment recoverable.
2. Rehearse against an isolated copy. Open historical and current revisions. Check the component values, parent IDs, asset references, placement frames and original review links. Build and save one edit on a disposable branch, then verify that both the viewer and MCP can reopen it.
3. If formats differ, translate them explicitly. Preserve the original history and record new revisions for changed designs. The store's `importHistory` rebinds component IDs and preserves supported provenance, including restore, merge and decision references. It does not transfer the referenced merge plans, decision records, private drafts, files, membership or operational tables. Use a complete backup for recovery.
4. Before cutover, pause the old writer, reconcile advances and verify the final heads, permissions and source bindings. Keep one writer after switching routes. See the [migration plan](migration-plan.md) for rollback after new edits.

For local recovery use [backup, verification and restore](../README.md#work-on-a-database-backed-project) in distinct directories. The [backup implementation](../server/project-backup.mjs) checks application references in addition to [SQLite integrity](https://www.sqlite.org/pragma.html#pragma_integrity_check). A [Git mirror](https://git-scm.com/docs/git-clone) captures refs, so verification also checks the commits pinned by the database and the retained preview manifests. A legacy external repository pointer alone does not include a checkout. If an older seed-only backup lacks `source.git`, recover the original repository before retrying. A verified backup still needs an application-level restore rehearsal.

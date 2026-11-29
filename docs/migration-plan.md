# Project architecture and house migration

The initial migration rehearsal used Turnkey `22b995340f013795af05f5d218d3f2766ac54263` and Dayst `92972e4e8a65ddc3901320a4d7b0cb4d25832fb9`. [Target spec](project-spec.md)

The earlier living-room reference is Dayst `647daabebd7d825b92bf85d1ac309f9ab384c2b2`. It includes the repaired living-room bay, the entry cabinet fitted to the finished wall, and the corresponding lamp placement. Retain this revision and the earlier baseline for historical reads. The first native conversion rehearsal used Dayst main at `63a3135`. The staged host integration includes subsequent owner changes through `422b3a1`. Each rehearsal records the source revision it compared. [Living-room changes](https://github.com/ehfeng/dayst/pull/83) · [Native host integration](https://github.com/ehfeng/dayst/pull/86) · [Production migration](https://github.com/ehfeng/dayst/pull/82)

## Phase gates

1. Baseline and inventory: preserve full Git ancestry and refs, authored sources and releases; establish current validation and model fingerprints. Independent review must distinguish source equality, scene equality, browser behavior, and live database coverage.
2. Versioned project foundation: immutable project revisions, branches, CAS/idempotency, three-way merge plans and resolutions, reverts, durable events, import contracts. Test with independent synthetic projects; no project data in Turnkey.
3. Interfaces and integration: shared HTTP/MCP services and discoverable schemas; project adapter and website branch/history/merge controls. Ensure legacy writes cannot create a second authority. Preserve pinned builder behavior and optional project hooks.
4. Import and parity: import full available Git history and legacy database export with provenance; reconcile incomplete historical associations explicitly. Compare source, scene, and behavioral output against baseline. Do not represent a repository-only import as a completed production migration.
5. Cutover: verified database/assets backup, full dry run, final export under write freeze, publication and rollback. Deployment must not precede evidence of parity.

Each phase uses implementation and independent review, followed by fixes and an alignment decision. Work occurs on branches. Phase completion and unresolved gates are recorded here as evidence becomes available.

## Status

- The reusable application has immutable revisions, named checkpoints, typed edits, semantic branch merge, a per-project SQLite coordinator, browser and agent interfaces, local recovery and private asset retention. [Versioning foundation](https://github.com/ehfeng/turnkey/pull/8) · [Editor and coordinator](https://github.com/ehfeng/turnkey/pull/9)
- The original import rehearsal compared 95 legacy scene cases and 12 legacy viewer/control cases against the source. The native conversion now retains editable room and wall data, original evidence, catalog assets and custom geometry. The verified export restores into a separate installation without a project source checkout. The private migration records the input revision, artifact hashes, native coverage and differences in behavior.
- Production cutover requires a consistent export of the live database and assets, a final comparison with the hosted house, and a successful rollback rehearsal for that deployment. The actual hosted layout history and hosting costs have yet to be verified. Keep the current deployment available until these checks pass.
- Track product acceptance and evidence from the browser, service and hosting environments in [issue #7](https://github.com/ehfeng/turnkey/issues/7). Track remaining database conversion and cutover work in [issue #5](https://github.com/ehfeng/turnkey/issues/5).

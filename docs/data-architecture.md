# Turnkey data architecture and rollout

**Decision** — Keep one shared SQLite directory per hosted Turnkey installation and one SQLite coordinator per project. Keep raw SQL, private object storage and optional Git-backed builders. Focus the next work on fewer directory calls, reliable migrations and recovery, and safe routing to customer builds.

**Scope** — Version 0.59.0 includes project validation, history and backup checks, and [versioned project extensions](project-extensions.md). Directory optimizations, SQL migration tracking and deployment routing remain planned. There is no scheduled move to D1, Postgres or Drizzle. Leave the accepted-history Git export, mirror and publication experiment out of the release.

## Who owns each record

| Owner | Authoritative data |
| --- | --- |
| Shared [HomeDirectory](../server/home-directory.mjs) on SQLite | Accounts and sessions, project IDs, names, slugs and lifecycle, memberships and roles, invitations, access requests, shared views and project preferences. Add the project's deployment assignment here. |
| One [ProjectCoordinator](../server/project-coordinator.mjs) on SQLite per hosted project | Typed model, placements, catalog, boards, evidence references, decisions, optional extensions, immutable revisions, proposal decisions, branch heads, checkpoints, drafts, reviews, operation receipts and branch changes. The [renovation schedule](../server/project-renovation.mjs) has its own project-wide versions. Restoring a design leaves the schedule alone. |
| Private R2 storage | Image, mesh, evidence, preview and retained viewer bytes. The project records their references and digests. Local projects use files alongside `project.sqlite`. |
| Git | Application source and customer code branches. For [source-backed projects](hosted-authoring.md), a separate repository holds editable builders. Accepted revisions pin exact source commits and verified outputs. Native projects need no builder repository. |

The directory derives a user's project list from membership. Accepting an invitation updates access there. A design restore cannot restore a revoked invitation or grant access. Project data stays out of the directory.

## How a save works

1. The trusted Worker resolves the signed-in user, active project, assigned application build and current role. It checks the requested action. Customer code receives only the project data and operations that user can access.
2. The coordinator reads the requested branch and validates the proposed edit against its base revision. Retain required files and verify any builder output before publishing references. Keep drafts and live presence separate from accepted history.
3. In one SQLite transaction, commit the revision and parents, advance the expected branch head, record the operation receipt and append the change event. A retry of the same operation returns its receipt. Reconcile conflicting changes before publishing.
4. Notify subscribers after commit. Scope multiplayer to the same project and branch. Clients recover missed changes by cursor and fetch a fresh snapshot if the cursor expired. An ordinary placement save requires no Git push.

## Proposed rollout and acceptance checks

### 1. Measure the shared directory

Record aggregate directory calls per user action, peak calls per second, median and p95 latency, overloads and storage growth. Separate project opens, idle tabs, active edits, agent calls and reconnects. Follow the [performance guide](performance.md) and exclude credentials and private project content.

Test 50, 100, 400 and 1,000 simultaneous clients across multiple synthetic projects. Also test a busy single project. Daily active users alone cannot predict either workload.

### 2. Reduce calls before changing databases

- Combine session validation, project lookup and membership into one private directory call for the ordinary signed-in browser path. Return roles with the project list. Preserve public links, reviewer restrictions, legacy sign-in and MCP authorization. Test revocation and archival while a client is connected.
- Add an authenticated, read-only subscription endpoint. The [hosted workspace](../hosted/worker-workspace.mjs) currently rejects upgrades. Notify clients that a branch changed, then fetch data through the authorized API. Recheck access before delivery, close revoked subscriptions and use bounded polling with backoff and jitter during disconnects.
- Require one directory lookup on the normal protected read and zero recurring branch polls on healthy idle subscriptions. Test reconnect bursts, missed events and expired cursors. Retain the existing polling path during rollout.

The [live read-only workspace](../preview/project-workspace.mjs) can poll every 1.2 seconds. With 1,000 visible live tabs and three [directory calls](../hosted/worker-homes.mjs) per poll, that path alone could produce about 2,500 directory calls per second. Consolidation alone brings it to about 833. Historical views and [editors with working subscriptions](../preview/branch-session.mjs) behave differently. These are estimates. Cloudflare lists a [soft limit of 1,000 requests per second per object](https://developers.cloudflare.com/durable-objects/platform/limits/). Measure the actual workload.

### 3. Make upgrades and recovery repeatable

- Track directory and project migrations independently. Record ordered SQL migrations in each database, apply each once in a transaction and test rollback after interruption. Prefer additive changes with defaults. Upgrade one disposable project before a wider rollout.
- Version the [serialized project](../schemas/project-v1.json) separately from the SQL schema, builder release and API. Keep IDs, units, unknown historical state and revision ancestry intact. Reject unsupported writes and preserve the original data. Test old fixtures through the viewer and MCP, including a save and reopen.
- Exercise [local backup, verification and restore](../README.md#work-on-a-database-backed-project) in a fresh directory. For hosted recovery, add a consistent project snapshot and matching inventory of retained files and any builder repository. Verify heads, checkpoints, schedules, asset digests and a representative render. Recover the shared directory separately. Keep private drafts and credentials out of customer-facing transfers.

### 4. Pilot a customer application fork

Add `deployment_id` to the directory's `homes` table with a default of `main`. Resolve it through a trusted registry of allowed origins, pinned builds and supported project formats. For example, assign a new project to a build on `ehfeng.turnkey.place`. The main account page can link to that deployment. Give a fork only its own projects and use project-scoped sign-in there.

Keep the same project ID **and coordinator namespace** across application deployments. Today [routing](../hosted/worker-homes.mjs) distinguishes the original project and native homes. General build selection and [source repository provisioning](../server/source-cloudflare.mjs) need explicit implementation.

Keep account credentials, database bindings, storage credentials and migration privileges in trusted services. Restrict fork access to authorized projects assigned to that deployment. Check the assignment on the server. A hostname or client-supplied project ID cannot grant access. Start with forks that use the existing project contract. A fork can store extra data in a registered namespace. Keep core schema changes on one reviewed upgrade path. Install the same definition in main to edit those entries, or translate them explicitly when the core gains equivalent fields.

Before moving a project to main, rehearse against a restored copy. Verify current and historical reads, a new edit, shared links, role changes and collaboration. At cutover, drain old writes, verify the final head, switch the assignment and invalidate old sessions for that build. Reject stale clients. Keep the previous build available for rollback while the data remains compatible. A code merge alone changes no project routing.

## When to revisit the directory

At 1,000 daily active users, keep measuring. Before planning for 1,000 simultaneous users, load-test the optimized path against a defined latency budget and expected peak bursts. Reopen the database decision if realistic peak traffic still causes sustained latency or overload after the changes above, or if storage or recovery requirements exceed what one object can support. Compare partitioning the directory, D1 for replica-safe reads and Postgres for concurrent writes against the measured workload. Keep project storage independent of that decision.

# Turnkey design API v1

Use this API to inspect a home, compare unsaved layouts, or save a specific set of edits. Hosted account Workers expose plain JSON on their configured HTTPS origin. [Sign in with the CLI](cli-api.md) for automatic token renewal. The [agent skill](../skills/turnkey-design/SKILL.md) and its [layout example](../skills/turnkey-design/scripts/compare-layouts.mjs) ship in the same archive. Copy the `skills/turnkey-design` directory into your agent's skills directory to make it discoverable.

## Discover the contract

```sh
export TURNKEY_ORIGIN=https://courtyard.example
turnkey login --callback-port 41551
turnkey api list_homes
turnkey api openapi --project-id courtyard > operations.json
turnkey api list_branches --project-id courtyard
```

Substitute your host, configured callback port and project ID. The API and account MCP connector use the same OAuth resource at `$TURNKEY_ORIGIN/mcp`. Browser cookies and project-only credentials do not grant account access. The hosted API checks current project membership, scopes and branch permissions at execution time. Start with read access. Request `--write` only for authorized changes.

For a script with an account access token, send `Authorization: Bearer <access-token>` on both discovery and calls. An example using standard JavaScript follows.

```js
const origin = process.env.TURNKEY_ORIGIN;
const token = process.env.TURNKEY_MCP_TOKEN;
const projectId = process.env.TURNKEY_PROJECT_ID; // exact ID from list_homes
async function invoke(path, args) {
  const response = await fetch(new URL('/api/v1/' + path, origin), {
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    ...(args && { method: 'POST', body: JSON.stringify(args) }),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error.message), result.error);
  return result;
}
const spec = await invoke('openapi.json?projectId=' + encodeURIComponent(projectId));
const { branches } = await invoke('list_branches', { projectId, includeAccess: true });
console.log(Object.keys(spec.paths), branches);
```

`GET /api/v1/openapi.json` returns an OpenAPI 3.1 document for the account. The optional `projectId` selects one accessible project's installed operations. Inspect the selected project before editing because the account catalog can combine capabilities from different coordinators. The discovery response includes the app package version, examples, operation schemas and read-only hints. Older coordinators and custom renderers may lack detailed response schemas.

Send one object to `POST /api/v1/{operation}` with `Content-Type: application/json`. Supply `projectId` in the body for all project calls. The response is the operation result. Turnkey limits request bodies to 2 MiB. Keep results private.

| Purpose | Operations |
| --- | --- |
| Identify the design | `list_homes`, `list_branches`, `get_model_documentation`, `get_project_revision` |
| Inspect a revision | `get_room_context`, `find_model_objects`, `measure_geometry`, `query_geometry`, `render_room` |
| Check unsaved designs | `evaluate_project_edits`, `evaluate_layouts` |
| Save and verify | `initialize_project`, `create_branch`, `apply_project_edits`, `get_operation_receipt` |
| Read history | `list_project_history`, `compare_revisions` |

Use the chosen branch's `headRevisionId` as `revisionId` for `get_model_documentation`. Check `editPath` for that revision. Native models use `typed`. Source-backed revisions use [working copies and strict review](hosted-authoring.md) over MCP or the worktree CLI. An `unavailable` path cannot accept edits. The [project service routes](project-api.md#http-routes) are for hosts embedding the service. Account v1 exposes only the operations above.

## Compare 50 layouts

With `turnkey` on PATH, run the example from the installed package root. Use the selected room and two distinct instance IDs from `get_room_context`. This example assumes a requested minimum of 900 mm. Choose the actual requirement for the room.

```sh
node skills/turnkey-design/scripts/compare-layouts.mjs \
  --project-id courtyard --branch main --room-id living \
  --move chair --anchor table --min-mm 900 --out ./comparison
```

Open the local `comparison/index.html`. The script samples a room-local grid at two orientations, rejects blocked, incomplete, truncated or warning results, then ranks passing options by greatest measured gap to the anchor. This is one ranking policy. Adapt the generator, queries and score to the person's goals. The comparison keeps at most three PNGs and a `results.json` file with the selected edits and exact revision. If nothing qualifies, review the diagnostics. Save no design changes during exploration.

The first `evaluate_layouts` request measures alternatives. For example, the following two options move the same chair independently.

```json
{
  "projectId": "courtyard", "branch": "main", "baseRevisionId": "observed-head", "roomId": "living",
  "queries": [{"type":"clearance","instanceIds":["chair","table"]}],
  "candidates": [
    {"id":"west","edits":[{"type":"move_furniture","id":"chair","pose":{"xMm":1200}}]},
    {"id":"east","edits":[{"type":"move_furniture","id":"chair","pose":{"xMm":3500}}]}
  ]
}
```

- Supply 1–50 unique candidate IDs. Within each candidate supply 1–10 placement, movement or removal edits in the selected room. Every candidate starts from the same current head. Saved clearance rules apply to each candidate. An optional list of 1–32 [geometry queries](project-api.md#check-geometry-and-save-clearance-rules) runs on each resulting design.
- Results follow input order and carry each ID, status, measurements, constraints, diagnostics, counts and truncation flags. A blocked option does not invalidate its siblings. Malformed batches and stale heads fail the request. Split reports larger than 2 MiB into smaller requests against the same revision.
- Submit up to three finalists with the same base, queries and edits and set `preview` to `true`. Each non-blocked candidate includes a 640 × 480 isometric schematic in `preview.data` as base64 PNG with the base revision's camera. MCP clients also receive image blocks in candidate order. Check incomplete measurements and warnings explicitly. Static gap checks exclude door swings, circulation paths and arbitrary meshes.
- A separate authorized save uses `apply_project_edits` with the exact selected edits. Set both `baseRevisionId` and `expectedHeadRevisionId` to the evaluated head to prevent rebasing onto an unseen design. Omit the optional guard for the existing behavior that reconciles independent changes. Include a unique `operationId` for each write. An identical retry uses that same ID.

After saving two alternatives, use [`compare_revisions`](project-api.md#compare-two-saved-designs) with their exact `from` and `to` IDs. The optional `roomId` selects the preview. The JSON response includes the full design diff, summary and a private viewer link. Interactive previews travel separately in MCP Apps.

## Handle failures

On failure inspect `error.code`, `error.message` and any `error.details`. HTTP 400 indicates invalid input, 401 requires authorization, 403 denies access, and 404 indicates an unavailable operation or record. For a 409 branch conflict, read the new head and repeat evaluation before a new save. For a lost write response, use `get_operation_receipt` before retrying. HTTP 413 signals a size limit and 415 requires JSON. Check discovery after upgrading an app or coordinator.

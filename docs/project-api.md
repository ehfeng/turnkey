# Project HTTP and MCP interfaces

The interfaces share `createProjectService` and the immutable project store. They do not provide a second write path. Mount `handleProjectRequest(request, service)` at `/api/projects/{projectId}` and `handleProjectMcpRequest(request, service)` at `/api/mcp`.

```js
const service = createProjectService({
  store,
  async authorize(request, { projectId, action, tool }) {
    // Verify session/OAuth token, scope and project membership in the host.
    // Return null for unauthenticated access, or throw a 403 DesignError
    // for an authenticated principal without the required permission.
    return { actor: verifiedPrincipal };
  },
  capabilities: { geometryEditing: false },
});
```

Authorization is required for every read, discovery call and mutation. Omitting it denies access. The host owns OAuth and session verification; this package does not claim that returning an object verifies a token. Writes require a non-null trusted actor. Client-supplied actor fields are rejected. A browser Origin must match the endpoint origin unless explicitly included in `allowedOrigins`. No permissive CORS headers are emitted. Use TLS at the deployment boundary.

For remote agents, `createBearerProjectAuthorizer({verifyToken,projectId,resource,resourceMetadataUrl})` accepts an injected cryptographic verifier. That verifier must check signature, issuer, expiry and not-before and return verified claims. The adapter additionally requires `sub`, the exact resource in `aud`, project membership in the `projects` array, and `turnkey:read` or `turnkey:write` in the space-separated `scope`. A write-enabled agent needs both scopes because MCP discovery requires read access. Invalid or missing tokens return an HTTP 401 Bearer challenge; foreign projects and missing scopes return 403. Actor identity comes from the verified subject and issuer.

`createProjectResourceMetadata({resource,authorizationServers})` produces OAuth protected-resource metadata only with explicit HTTPS resource and issuer configuration. The host publishes it at the URL used in the challenge. Configure a real authorization server and verifier before advertising remote OAuth support; cookie sessions alone do not provide remote agent authorization.

## HTTP routes

All paths below follow `/api/projects/{projectId}`. Responses are JSON and `Cache-Control: no-store`.

| Method/path | Input | Result |
| --- | --- | --- |
| GET `/documentation?topic=...` | Optional topic | Documentation index or topic |
| GET `/schemas/project-v1.json` | None | Versioned JSON Schema |
| GET `/branches` | None | `{schemaVersion, projectId, branches:[{name,headRevisionId}]}` |
| POST `/branches` | `name, fromRevisionId, operationId` | Branch and head |
| GET `/revisions/{id}` | None | Revision metadata and resolved `state` |
| GET `/history?head=...&cursor=...&limit=...` | Explicit head; opaque cursor, limit 1–200 | Revisions and `nextCursor` |
| GET `/diff?from=...&to=...` | Exact revision IDs | Semantic changes |
| POST `/commits` | `branch, expectedHeadRevisionId, operationId, state, message?` | New revision and branch head |
| POST `/merge-plans` | Source/target branch, both expected head IDs, operation ID | Immutable candidate and conflicts |
| GET `/merge-plans/{id}` | None | Saved candidate plan |
| POST `/merge-plans/{id}/resolutions` | `operationId, resolutions` | New immutable plan version |
| POST `/merge-plans/{id}/commit` | `operationId, message?` | New merge revision and target head |
| POST `/reverts` | `branch, expectedHeadRevisionId, revisionId, operationId, message?` | New restore commit |
| GET `/events?cursor=0&limit=100` | Numeric event cursor | Durable events and numeric next cursor |
| GET `/operations/{operationId}` | Original retry ID | Original operation result |
| GET `/rooms/{roomId}/context?revisionId=...` | Exact revision | Optional adapter room context |
| POST `/tools/{toolName}` | The discovered tool's arguments | Same shared service as MCP, including optional project adapters |

Request JSON is limited to 2 MiB. A stale head returns 409 and the current head ID. Error bodies are `{error:{code,message,details,schemaVersion,documentationTopic}}`. Known project validation failures retain their actionable details; unexpected internal exceptions do not expose stack traces or internal messages. History cursors are opaque strings; event cursors are integers. Branch names and IDs in URL segments must be URL encoded.

The resolved revision has `id`, `projectId`, `parentRevisionIds`, `components`, `completeness` and `state`. Component IDs are immutable references. Imported `source-only` states remain explicitly incomplete and cannot be silently edited as complete designs. Native state pins the house model, project records, furniture design, boards and viewer. Migrated revisions can additionally retain immutable repository evidence. Read current state before editing and preserve untouched components. Physical geometry is in plan millimeters; the renderer converts to meters/Y-up.

The trusted migration path can hydrate a source-only revision by filling its missing or null components. Hydration preserves every recorded component and identifies retained boards as `supplied-recorded`. Two complete branch heads can merge across a source-only ancestor. If their versions of an unrecorded component differ, the plan reports an add/add conflict for that component.

## Connect a chat client

The optional `turnkey/project-oauth` implementation serves OAuth discovery, client registration, project consent, token exchange and revocation. A host creates it with a canonical HTTPS origin, project ID, project SQLite storage, a synchronous transaction, a browser session lookup, a membership lookup and its existing sign-in URL. Mount the paths returned by `matches(path)` on that origin, use `authorize(request,context)` for MCP requests, and pass `withProjectOAuthTools(service)` to the MCP transport. The browser session must identify the same project member across sign-in and return to the original consent URL. Keep administrative routes under their existing owner authorization.

For an enabled host, add its `/api/mcp` URL as a custom connector, choose automatic OAuth registration, and sign in with the project's invited account. Turnkey displays the connector name and requested access before approval. A workspace administrator may need to enable the connector. The implementation supports the stable issuer-identified ChatGPT callback and the Claude connector callback. [OpenAI connector authentication](https://developers.openai.com/plugins/build/auth) and [Claude custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).

The server binds each authorization code to its registered client, resource, redirect and S256 PKCE challenge. Access tokens expire in one hour. Refresh tokens rotate, expire after 30 days, and are subject to a 90-day grant lifetime. Reusing a consumed refresh credential revokes that grant. Each MCP request checks current project membership and the required read or write scope.

## MCP transport

The endpoint implements stateless Streamable HTTP. Send POST with `Content-Type: application/json`, `Accept: application/json, text/event-stream`, and normal host authentication. It supports protocol versions `2025-06-18` and `2025-03-26`; initialize negotiates a supported version. Include the negotiated `MCP-Protocol-Version` on subsequent requests. The compatibility default for missing headers is `2025-03-26`.

Supported JSON-RPC methods are `initialize`, `ping`, `tools/list` and `tools/call`. Notifications return 202 and never mutate projects. No session ID is issued. GET/DELETE return 405 because unsolicited event streams and sessions are not implemented; durable project events are read through the explicit event tool. JSON-RPC batches are rejected. MCP errors preserve project error codes and details in `structuredContent.error` with `isError:true`; authentication failures retain HTTP 401/403.

Start with `get_model_documentation`. Tool discovery exposes only implemented capabilities. Optional `roomContext` receives `{revision,roomId}` and authenticated context; it must resolve records from that exact revision. Additional adapters can be registered with `{name,description,inputSchema,annotations,mutates,execute}`. They must include an explicit `projectId` argument and validate domain changes through the same store; never use an adapter to bypass publication validation. Unsupported geometry tools are not advertised.

## Finding and measuring objects

Start with `list_branches`, select the exact revision, and use `find_model_objects` to discover model IDs. For example, filter by `type: "room"` and a name, then pass the matching `roomId` and `type: "wall"` to a second lookup. The result includes dimensions in millimeters and the rooms on each side of a shared wall. Continue with `nextOffset` and the same revision and filters. For source-built room geometry, request `includeBuiltMeshes: true` to inspect the compiled mesh inventory.

Use those IDs as `measure_geometry` targets. This call gives the net area of one face of a wall in square meters and identifies the openings deducted from it.

```json
{"projectId":"example-house","revisionId":"revision-a","unit":"m","targets":[{"type":"wall","id":"study-east","faces":["left"]}]}
```

For a cabinet, select a mesh or furniture instance. Use `nodeQuery` to discover a panel and then select its `nodeId` and local-axis faces, such as `["z+","z-"]`. Check the returned basis and individual surfaces. A missing or unsupported surface yields an explanation and a null total.

To compare saved views, call the native `render_room` for each revision with the same `roomId`, `cameraPreset` and `frameRevisionId`. The floor plan remains the default. The two isometric presets draw the typed model and furniture bounds. Detailed authored meshes and finishes are available in the source preview.

## Supplying images and finding source

When `upload_project_image` is listed, send a chat attachment in `file` or inline PNG, JPEG or WebP bytes in `imageBase64`. Inline inputs accept up to 2,000,000 base64 characters. Use the returned `id` as the pin or floor-plan `assetId`. Floor plans require PNG. Chat download origins can be configured with `imageFileOrigins` on the coordinator. The default is `https://files.oaiusercontent.com`. Binary HTTP uploads can also stage images.

For source-backed edits, `search_working_files` searches a case-sensitive literal at an exact `workingCopyId` and `draftVersion`. Each matching line identifies its path and line number for `read_working_file`. Continue while `nextCursor` is present, including on a page with zero matches. Each page reports skipped files.

## Reviewed merge example

1. `list_branches` → read `main` at `revision-a`.
2. `create_branch({projectId,name:"kitchen-option",fromRevisionId:"revision-a",operationId:"branch-1"})`.
3. Read `revision-a`, apply supported edits to its complete state, then `commit_changes` on the option branch with `expectedHeadRevisionId:"revision-a"`.
4. `prepare_merge` with both current branch heads. Inspect `candidate`, `diff`, `conflicts`, `validation` and `preview`. A `preview.status` of `not-generated` is not a rendered preview.
5. Resolve conflicts using `{[conflictId]:{choice:"source"}}`, or explicit `base`, `target`, `value` with a JSON `value`, or `delete`. Null is a value, not deletion. Resolution returns a new plan ID; the old plan remains unchanged.
6. Commit the reviewed plan using a new operation ID. Both heads must still match. If either moved, prepare a new merge and review it again.
7. Retry the exact same successful commit request using the same operation ID after a lost response. Reusing that ID with different data or a different actor fails.
8. To restore `revision-a`, use `revert_revision` against the current head. This appends the exact selected state as a child of the current head. A restore to a date before a permit submission returns the design to its earlier permit state. To inspect the later frozen submission, follow `list_project_history` from the new head, read its submission revision with `get_project_revision`, and open each retained file at `GET /api/projects/{id}/blobs/{sha256}` using the digests in `records.permits[].frozenRelease.artifacts`.

Repository history import runs through trusted migration tooling. New projects can initialize a design through the scoped setup operation. Import runs through the trusted migration path after validating source provenance and completeness. Webhook subscription/delivery and provider-specific chat resumption are separate later capabilities.

## Checkpoints, typed edits and live branches

All of these project-relative HTTP operations also appear in MCP discovery when supported by the bound store. Read operations accept a read-scoped identity over either transport, including the generic HTTP POST tool route.

| HTTP operation | MCP tool | Contract |
| --- | --- | --- |
| GET `/session` | `get_project_session` | Returns projectId, a stable opaque editorId when supplied by the identity provider, and canEdit. Clients bind pending writes to this identity with an X-Turnkey-Editor request header containing encodeURIComponent(editorId). A changed login returns 409 editor_changed before the request body is read. |
| POST `/setup` | `initialize_project` | Initialize a blank project with an uploaded PNG, mapped rooms and its complete initial state. |
| POST `/checkpoints` | `create_design_checkpoint` | Supply name, revisionId and operationId. The result names the exact version you saw. |
| GET `/checkpoints` or `/checkpoints/{id}` | `list_design_checkpoints` or `get_design_checkpoint` | Use the checkpoint's immutable revisionId for reads, branching, comparison or restoration. |
| POST `/edits` | `apply_project_edits` | Supply branch, baseRevisionId, operationId, edits, optional dependsOnOperationIds and message. A successful batch returns one revision and its affected IDs. |
| GET `/branches/{branch}/snapshot` | `get_branch_snapshot` | Read the complete branch revision and its sync cursor together. |
| GET `/branches/{branch}/changes?cursor=...&limit=100` | `get_branch_changes` | Read ordered accepted changes since this project and branch's cursor. Pass includePatch=true for the revision manifest and field changes. Keep paging from nextCursor while hasMore. Conditional polling with the returned ETag and If-None-Match returns 304 for an unchanged page after checking membership. |
| GET `/rooms/{roomId}/preview?revisionId=...` | `render_room` | Read the revision-pinned room image. The built-in renderer draws a 640 × 480 floor plan with windows, doors and furniture positions. MCP returns an image content block. |

Read `get_model_documentation` with topic `edits` for the installed typed operations, or use the individual semantic tools directly. For example, `add_window` takes the normal edit context plus the wall ID, a stable new opening ID, offset along the wall, width, sill height and opening height in millimeters. The receipt identifies the immutable revision to pass to `render_room`. A host can supply a server-side `renderRoom({revision,roomId},context)` that returns base64 image data and its MIME type.

Persist the branch cursor with the snapshot it represents. On `cursor_expired` (HTTP 410), fetch a fresh snapshot and reconcile pending edits. History and event pagination cursors have different scopes. A checkpoint link always resolves the same revision. On a lost acknowledgement, replay the same operation ID and arguments. On `edit_conflict`, retain the local change and submit the chosen resolution with a new base revision and operation ID.

Scope a board snapshot by appending `roomId` to its explicit branch or revision selector. This filters the response to the matching room's pins, memberships, assets and floor-plan regions. The room selection is part of its ETag. Omitting roomId returns the complete board state for existing clients.

## Optional model jobs and signed webhooks

A deployment can create a project-bound workflow service with `createProjectWorkflows` from `turnkey/project-api`. Supply the same `store`, `sql` and synchronous `transaction` used by the project store. Pass the resulting `workflows` to `createProjectService`. The project database retains the job, original event, provider request, completion identity, proposal revision, image preview and delivery attempts.

Configure subscriptions on the server with a unique `id`, authorized HTTPS `url`, a signing `secret` of at least 32 bytes, an explicit array of event `types` and optional `branch` and `roomId` filters. Supply `send(request)` using the deployment's outbound transport. A scheduled host task calls `workflows.dispatch()` to deliver one page from each subscription, then `workflows.runPending()` to advance pending jobs. Both can be called again after a restart. Failed deliveries retry after five seconds on a subsequent dispatch. The receiver can observe a duplicate after an acknowledgement is lost.

Each POST carries a JSON event plus `Turnkey-Subscription`, `Turnkey-Timestamp` (Unix milliseconds) and `Turnkey-Signature` (lowercase hex). Verify HMAC-SHA256 over UTF-8 `JSON.stringify([subscriptionId,timestampHeader,rawBody])`, reject timestamps outside five minutes and deduplicate the event ID. Configure a subscription for `room.model_update_requested` pointing to the project's `/callbacks/runner` to activate the built-in runner. Other event types can be delivered to separate receivers.

The provider adapter implements `submit({job,revision,idempotencyKey})` and returns `{providerRequestId}`. Repeated submissions with this key must return the original provider request. Provider submission failures leave the job queued with a persisted retry time and attempt count. Independent queued jobs continue through the scheduler. The host verifies the provider's own callbacks via `verifyCompletion({headers,body})`. The callback body contains `{jobId,providerRequestId,completionId,edits}`. A successful callback stages an immutable image preview, creates an alternative branch with the original revision as its parent, and emits a proposal event. Only explicit user requests start jobs. Completion and delivery IDs are deduplicated independently. A stale source branch produces a terminal stale status. Invalid edits produce a rejected status with field details.

| HTTP operation | MCP tool or authentication | Result |
| --- | --- | --- |
| POST `/jobs/model-updates` | `request_room_model_update` (write) | Job, source revision and originating event IDs |
| GET `/jobs/{jobId}` | `get_project_job` (read) | Status, input revision, proposal and its stored preview when ready |
| GET `/events/{eventId}/deliveries` | `get_event_deliveries` (read) | Per-subscription status, attempt count, last HTTP status and next retry |
| POST `/callbacks/runner` | Timestamped subscription signature | Durable runner acceptance |
| POST `/callbacks/provider` | Provider signature verification | Completion acknowledgement |

## Retained surface and opening geometry

An imported room floor or wall in `model.meshes` can use `replaces` to associate its immutable asset with the original typed record. For an editable finish, store the imported `finishColor` and the IDs of the source Three.js materials that carry that finish in `finishMaterialIds`. An edit to that color retains the captured geometry and textures and updates the bound materials. If the binding is absent or incomplete, a changed color uses the typed floor or wall geometry.

Capture an independently identifiable door leaf, frame or glazing assembly as its own mesh with `replaces.group` set to `openings`. Include the original opening's `id` and `record`, and a `wallFrame` containing its wall's original `startMm`, `endMm` and `thicknessMm`. A change to a sibling opening keeps this separate assembly. A change to its own opening or wall frame uses the editable cutout. Older captures containing a single inseparable wall assembly keep their original substitution behavior. Recapturing those parts separately enables independent edits.
## Recorded wall boundaries

An optional `wall.boundaryAttachments` entry identifies an evidenced span along the directed wall centerline that faces a particular room polygon edge. The same fields are available in `add_wall` and `resize_wall`. This synthetic attachment binds a studio wall to survey evidence.

```json
{"id":"studio-west-span","roomId":"studio","edgeIndex":3,"fromMm":200,"toMm":2800,"toleranceMm":50,"sourceRef":"survey-sheet-2"}
```

Offsets are millimeters from `startMm` toward `endMm`. The edge runs from the indexed vertex to its successor, wrapping at the final vertex. Its projection must cover the interval, and its lateral distance must remain within the recorded tolerance throughout. A shared wall may carry different spans for each room. An aligned move can update the wall and the adjoining room footprints in one atomic batch. Use a stable locator for the source rule or original evidence. Supply the optional `evidenceId` to require a matching project evidence record. Update the attachment when a redesign changes its intended span or edge, and record the supporting source. An exact commit retaining an existing wall must keep its attachment field or explicitly supply a replacement list. An empty list releases the wall’s boundary constraints. Restoring a known historical revision uses its recorded model. Models without a recorded attachment keep their existing adjacency behavior. A room ID alone supplies no boundary constraint.

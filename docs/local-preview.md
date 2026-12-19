# Local furniture previews and browser tools

## Arrange furniture in the hosted viewer

Open **Furniture** in a viewer with an authenticated `furnitureService`. Choose a room, then click a product in **Library**. Floor pieces use Plan. Wall fixtures still use the wall picker in 3D.

| Action | Gesture |
| --- | --- |
| Place a copy | Hover to preview its footprint. Press to anchor the center, drag toward the front, then release. A click keeps the starting angle. |
| Move or rotate | Drag the body from any point, or drag one of the four corners to turn about the visible center. Hold Shift to snap to 15°. |
| Fine positioning | Arrow keys nudge one inch along the displayed plan axes. Shift reduces that to ⅛ inch. R and Shift+R turn by 15° in either direction. |
| Cancel or undo | Escape cancels a gesture. Undo and Redo use Cmd/Ctrl+Z and Cmd/Ctrl+Shift+Z. A batch of agent edits counts as one step. |

The browser keeps the layout and history in session storage for this editor, project, branch and base revision. Open Furniture again after a reload in the same tab to recover it. Save before closing the tab. Sharing with a separate live review requires explicitly checking **Layout options → Share layout draft with this review**. Local imports cannot be shared this way.

**Save layout** sends the final changes for server review, then submits the resulting receipt for one revision. Repeated moves of the same piece count once. Each save supports up to 100 project edits and 8 product imports. A failed save retains the draft. If the branch advanced, use **Layout options → Save as alternative** with a new branch name.

### Work with the same draft through WebMCP

On a supported secure top-level page, opening Furniture registers these three site tools. Closing it revokes them. Hosts without WebMCP retain the same manual controls. A server MCP connection alone cannot reach this tab.

1. Call `turnkey_preview_state({})` to read the last completed layout. Inspect `design.instances`, `resources.rooms`, `resources.assets`, `selectedId`, `changes`, `sharing` and `undoSource`. The opaque `revision` identifies this browser draft. The saved project revision is `baseRevisionId`.
2. Call `turnkey_preview_apply` with `expectedRevision` set to that `revision` and 1–100 `operations`. Use the room and asset IDs from the response. A rejected batch changes nothing. Read again after a stale revision or while a gesture is in progress.
3. Use `turnkey_preview_undo` with the current `expectedRevision` to undo the last command, which may be a human edit. There is no site tool for saving, resetting the draft or importing products.

For example, given a selected chair in the returned state, an agent can make a single adjustment and undo it with the new revision.

```js
const draft = await call('turnkey_preview_state', {});
const seat = draft.design.instances.find(item => item.id === draft.selectedId);
const moved = await call('turnkey_preview_apply', {
  expectedRevision: draft.revision,
  operations: [{type: 'move', id: seat.id, pose: {xMm: seat.xMm + 150}}],
});
await call('turnkey_preview_undo', {expectedRevision: moved.revision});
```

The operation shapes below use room-local millimetres. For a floor placement, use the product's `floorZMm`. Positive yaw turns counterclockwise from a front direction of +Y. The anchor can differ from the footprint center. Rotate the asset's `offsetMm` by the yaw and add it to the anchor to find the center. Room polygons use the level frame. New wall mounts require a face pick in the viewer.

## Other preview integrations

In the database-backed design editor, `inspect_design_preview` returns the complete draft state. Pass `includeState: false` to `edit_design_preview` or `undo_design_preview` for a compact receipt containing the branch, pinned base, draft revision and undo status. The default response includes the state and queued operations. Capture the displayed 640 × 480 PNG with `capture_design_preview` using the receipt’s exact base and draft revision. Edit and capture receipts report `complete`, `unavailableAssetIds` and `unmeasuredRoomIds` so the caller can identify missing visual evidence.

`turnkey/local-preview-session` exposes a reusable, in-memory draft session.
`turnkey/webmcp-preview` exposes an optional WebMCP registration adapter. Neither
module imports browser globals at module initialization, sends requests, changes
project history, or invokes the normal design session's apply/save methods.

A preview supports furniture placement, movement and removal using already loaded
assets. It does not edit walls or geometry, import assets, or persist changes.
Saving requires a separate, explicit application workflow with its existing
permissions, optimistic revision checks and validation.

## Host controller

```js
import { createLocalPreviewSession } from 'turnkey/local-preview-session';
import { registerLocalPreviewTools } from 'turnkey/webmcp-preview';

const preview = createLocalPreviewSession({ controller });
const tools = await registerLocalPreviewTools({ session: preview, document });
const initial = await preview.read();
const edited = await preview.apply({
  expectedRevision: initial.revision,
  operations: [
    { type: 'move', id: 'desk-1', pose: { xMm: 1200, yawDeg: 90 } },
  ],
});
// edited.renderedRevision === edited.revision; edited.persisted === false.

// The host owns both lifetimes. Remove tools and cancel/restore its overlay.
await tools.dispose();
await preview.dispose();
```

The controller supplies these functions:

| Function | Contract |
| --- | --- |
| `read()` | Return `{contextId, baseRevisionId, snapshot, editable, resources?}` from current application state. `snapshot` is a version 1 furniture design with its original geometry revision. `resources` is JSON describing supported rooms and already loaded asset revisions. |
| `validate(candidate, context)` | Required for editable sessions. Validate the entire candidate, including existing UI permissions, available asset/room IDs and physical placement bounds. Return `false` or `{valid:false, errors}` to reject, or throw; other returns accept. Receives `{operations, contextId, baseRevisionId, signal}`. Validation must not mutate application state. |
| `render(candidate, {revision, signal})` | Prepare and project a temporary overlay. Build new objects before replacing the previous overlay. Honor cancellation and current context immediately before scene attachment; never apply/save the normal design session. |
| `waitForFrame({revision, signal})` | Resolve only after the renderer has drawn that overlay. A queued animation frame or a scheduled render is insufficient. Return optional JSON frame metadata. |
| `capture({revision, signal})` | Optional. Capture the current preview and return JSON such as `{mimeType:'image/png', dataUrl, width, height}`. If using a WebGL canvas without a preserved drawing buffer, render and copy within the same frame. |
| `operations` | Optional subset of `['move','place','remove']`; an empty array makes the session read-only. Unsupported geometry operations are never advertised. |

`contextId` must change when the scene root, room/level/option/condition, selected
branch, historical view, draft identity, or relevant editing state changes. Bind
`baseRevisionId` to the saved project head (or `null` for an unpersisted model).
The session also checks the base revision and baseline design itself; it refuses
silent rebasing even when a new head has identical furniture. Set `editable` from
the application's real editing rules, including history, merge preview, pending
projection, saving and collaboration restrictions. Rechecking `editable` after an
await prevents a completed render from acknowledging an edit in a read-only view.

A stale session stays invalid. The host should synchronously remove its overlay
when its scene context changes, dispose the old session and tools, and explicitly
start a new preview when appropriate. Disposing a stale session does not restore
its old model into the new context. Disposing a valid one restores the starting
design. Renderer callbacks must honor their signals; the library cannot prevent
late side effects from a controller that ignores cancellation.

## Operations and state

Every mutation requires the current local `expectedRevision`. The preview revision
is separate from `baseRevisionId`; it is not a saved project revision. Coordinates
are room-local millimetres, and `yawDeg` is degrees, matching the persisted
furniture schema.

- `move`: `{type:'move', id, pose:{xMm?,yMm?,zMm?,yawDeg?,roomId?}}` with at least one pose field.
- `place`: `{type:'place', instance:{id,roomId,assetRevision,xMm,yMm,zMm,yawDeg}}` using a new stable instance ID and an available asset revision.
- `remove`: `{type:'remove', id}` using an existing stable instance ID.

`apply({expectedRevision, operations})` validates 1–100 operations against a copied
candidate and the host validator, then projects once. It acknowledges only after
an actual rendered frame and a fresh context/permission check. A failed projection
restores the last acknowledged preview; a failed restoration invalidates the
session. Queued calls with a stale revision fail without projection.

`undo({expectedRevision})` restores the previous whole batch.
`reset({expectedRevision})` restores the preview's starting design and clears undo.
Undo history defaults to 50 snapshots, configurable with `maxUndo` (1–500).
Render and image waits default to five seconds, configurable with `frameTimeoutMs`.
These limits are failure bounds, not performance targets.

`read()` returns a clone containing `sessionId`, `revision`, `baseRevisionId`,
`contextId`, `design`, `resources`, `dirty`, `canUndo`, `renderedRevision`, `frame`,
and explicit `capabilities`. `localOnly:true` and `persisted:false` always describe
the preview. `subscribe(listener)` shares state updates with UI controls and
returns an unsubscribe function. `capture({expectedRevision})` returns the image
plus the acknowledged local revision; it never reports a saved revision.

Mutating/capture methods accept an optional second `{signal}` argument;
`read({signal})` accepts it directly. Cancelling an invocation prevents queued work
from executing and aborts an active projection before restoring the previous
preview. It does not close the session. `dispose()` closes the session and cancels
pending work. Neither operation replaces the host's own scene-context checks.

## WebMCP lifecycle

The adapter feature-detects `document.modelContext.registerTool`. It skips insecure
contexts and embedded frames; unsupported browsers keep ordinary website controls.
It awaits each native registration with an owned `AbortSignal`. `dispose()` aborts
only its registrations and does not clear unrelated page tools or dispose the
host-owned preview session. The tool callback forwards the native invocation's
separate cancellation signal into the session. Existing application permissions
and explicit argument validation apply regardless of browser schema enforcement.

The default tool names are `turnkey_preview_state`, `turnkey_preview_apply`,
`turnkey_preview_undo`, `turnkey_preview_reset`, and `turnkey_preview_capture`.
Only supported edit/capture tools are registered. The three editing tools carry
`readOnlyHint:false`; annotations are descriptive, not authorization. A different
`prefix` allows explicitly separate previews without colliding tool names.

Callbacks return ordinary JSON. Capture image data is returned inside that JSON;
WebMCP clients are not guaranteed to display it as a native image. The visible
viewer and a browser screenshot remain available for visual inspection. ChatGPT
availability depends on its browser, account, model and policy; tool registration
alone does not establish support in every client.

API references: [OpenAI Site tools](https://learn.chatgpt.com/docs/webmcp) and
[WebMCP registration options](https://webmachinelearning.github.io/webmcp/#model-context-register-tool-options).

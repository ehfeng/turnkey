# Local furniture previews and browser tools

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

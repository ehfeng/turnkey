# Host a project on Cloudflare

Each project has one named SQLite Durable Object. Its HTTP, MCP and WebSocket routes share the same branch transactions. A private R2 bucket holds uploaded images and retained files. The Worker can serve the compiled editor from its own static assets binding.

```js
import {createProjectCoordinator, routeProjectRequest} from 'turnkey/project-coordinator';
import {authorizeProjectMember} from './membership.mjs';

export const Project = createProjectCoordinator({
  authorize(request, {env, projectId, action, tool}) {
    return authorizeProjectMember(request, {env, projectId, action, tool});
  },
});

export default {
  fetch(request, env) {
    if (new URL(request.url).pathname.startsWith('/api/projects/')) {
      return routeProjectRequest(request, env.PROJECTS);
    }
    return env.ASSETS.fetch(request);
  },
};
```

Bind `PROJECTS` to the exported `Project` class using a SQLite class migration. Bind `PROJECT_ASSETS` to a private R2 bucket. For example, a Wrangler configuration can include this fragment.

```json
{
  "durable_objects": {"bindings": [{"name":"PROJECTS","class_name":"Project"}]},
  "migrations": [{"tag":"v1","new_sqlite_classes":["Project"]}],
  "r2_buckets": [{"binding":"PROJECT_ASSETS","bucket_name":"household-project-files"}]
}
```

Supply a membership authorizer that verifies the cookie or bearer credential on each call, then checks access to the selected project and requested read or write action. On success, return `{actor: {id, issuer}}` with a stable authenticated identity. Return `null` or throw the appropriate authentication error when access is denied. This check runs before each live branch delivery and presence exchange, so permission changes also apply to open sockets.

Include the built editor in the Worker’s static `ASSETS` binding. The standard `turnkey build` and the `projectViewerPlugin()` for existing sites emit `turnkey-viewer.json` with the immutable build ID and file hashes. On the first authorized project setup the coordinator verifies those bytes, retains them in private R2, and commits that build ID with the first revision. If the deployment uses another static binding, supply `viewerAssets: env => env.EDITOR_FILES`. A failed or incomplete build leaves setup retryable. On a trusted operator restore, preserve `project_viewer_files` as well as all the verified bytes and file inventory. The authenticated `/api/projects/{id}/viewers/{buildId}/design.html` route serves the saved HTML and relative subresources after a later deployment.

Open the editor at `/design.html?projectId=house`. The HTTP API is under `/api/projects/house/` and its MCP endpoint is `/api/projects/house/mcp`. The normal setup flow uploads a PNG, then submits the floor plan and room mapping to `POST /api/projects/house/setup`. Immutable files are served through the authenticated project routes. Unattached uploads expire through the Durable Object alarm. Saved revisions and pending merge plans retain their referenced files.

## Retained files and optional jobs

For a trusted backup import, copy each verified file before publishing the revisions that reference it. In the target project coordinator, construct `createRetainedProjectBlobs({projectId, sql, bucket})` and call `put({sha256, mimeType, byteLength}, bytes)` for each entry from the portable file inventory. Pass a third argument of `{boardImage:true}` for a board image to verify its format and dimensions. The digest belongs to the original file. Write the verified SQLite history and branch pointers only after the referenced copies succeed. A backup that contains `project_uploads` also needs the corresponding generation files at their original project-prefixed keys. Application requests use the normal asset endpoints after restoration.

To enable webhook deliveries or a model runner, supply a `createWorkflows({env, store, sql, transaction, projectId})` factory that returns the configured `createProjectWorkflows(...)` from `turnkey/project-api`. Keep signing keys and provider credentials in Worker bindings. The coordinator invokes delivery and job processing in its alarm and routes provider callbacks to the workflow verifier. The default workflow interval is one minute. Projects without configured workflows schedule alarms only for pending upload cleanup.

Native projects validate typed geometry and registered files during publication. A host that supports legacy repository geometry transitions can supply a synchronous `validateState(next, parent, context)` that verifies the prepared immutable artifact and its geometry. The coordinator runs project asset validation with that hook.

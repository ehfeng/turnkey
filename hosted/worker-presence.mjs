import {createProjectPresence} from './project-presence.mjs';
import {digest, missing} from './worker-storage.mjs';

const internal = 'https://presence.invalid/join';
const roomName = projectId => 'turnkey:presence:v1:'+projectId;

// Authorization and identity come from the viewer's cookie on each upgrade.
// Never forward arbitrary browser headers, display names or invitation tokens.
export async function routeProjectPresence(request, namespace, {member,project,coordinator,directory}) {
  const url = new URL(request.url);
  if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket' ||
      request.headers.get('Origin') !== url.origin) return missing();
  const revision = url.searchParams.get('revision');
  const branch = url.searchParams.get('branch') ?? 'main';
  if (!revision || revision.length > 256 || !branch || branch.length > 256 ||
      /[\x00-\x1f\x7f]/.test(branch+revision)) return missing();
  const viewer = await member();
  if (!viewer?.subject) return missing();
  const selected = await coordinator.browserSelection({revision,branch}, false);
  if (!selected?.outputId || selected.revisionId !== revision) return missing();
  let displayName = viewer.displayName;
  if (viewer.legacyEditor && directory) {
    try { displayName = await directory.accountDisplayName(viewer.subject); }
    catch { /* Older directories do not have profiles. */ }
  }
  const account = await digest(new TextEncoder().encode(JSON.stringify([project.id, viewer.subject])));
  // The project may have been archived or membership revoked during selection.
  if (directory && !await directory.membership(viewer.subject,project.id)) return missing();
  const id = namespace.idFromName(roomName(project.id));
  return namespace.get(id).fetch(new Request(internal, {headers:{
    Upgrade:'websocket',
    'X-Turnkey-Project':project.id,
    'X-Turnkey-Peer':encodeURIComponent(JSON.stringify({account,name:displayName,revision})),
  }}));
}

// The consolidated Worker owns the review object class. Use a named instance
// per project for ephemeral sockets. Invitation rooms retain their original
// fetch handler, storage and event callbacks.
export function withProjectPresence(ReviewRoom, binding) {
  return class extends ReviewRoom {
    #state;
    #rooms;
    #presence;
    constructor(state, env) {
      super(state, env);
      this.#state = state;
      this.#rooms = env[binding];
    }
    fetch(request) {
      if (request.url !== internal) return super.fetch(request);
      const projectId = request.headers.get('X-Turnkey-Project');
      if (!projectId || !this.#state.id.equals(this.#rooms.idFromName(roomName(projectId))) ||
          request.headers.get('Upgrade') !== 'websocket') return missing();
      const peer = JSON.parse(decodeURIComponent(request.headers.get('X-Turnkey-Peer')));
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      this.#presence ??= createProjectPresence();
      this.#presence.attach(server, peer);
      return new Response(null, {status:101,webSocket:client});
    }
  };
}

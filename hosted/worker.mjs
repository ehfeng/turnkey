import {rejectHostedRequest} from '../server/hosted-request.mjs';
import {routeCalendar} from './worker-calendar.mjs';
import {renderView} from './worker-render.mjs';
import {serveProjectRenderMcp} from './worker-render-mcp.mjs';
import {readJsonRequest} from '../server/project-api.mjs';
import {mcpVersion} from '../server/mcp-catalog.mjs';
import {logPerformance} from '../server/performance-log.mjs';
import {observeMcpToolCall} from '../server/mcp-usage.mjs';
import {routeConnector} from './worker-connector.mjs';
import {signInPath} from '../shared/project-links.mjs';
import {canEditProject, canManageProjectMembers} from '../shared/project-members.mjs';
import {projectMembersPath} from './worker-project-members.mjs';
import {legacyDirectory, modelPage, resolveHome} from './worker-homes.mjs';
import {routeProjectPresence} from './worker-presence.mjs';
import {routeReviewRoom} from './worker-rooms.mjs';
import {routeWorkspace} from './worker-workspace.mjs';
import {publishedPreview} from './worker-published-preview.mjs';
import {serveProjectMaterial} from './project-materials.mjs';
import {reviewPage} from './browser-page.mjs';
import {RENDER_VERSION} from './browser-geometry.mjs';
import {privateArchivePage, privateViewSegment} from './worker-private-view.mjs';
import {routeLayoutRequest} from './worker-layout.mjs';
import {digest, digestPattern, modelFailure, missing, modelFile, privateHeaders, reviewFile} from './worker-storage.mjs';

const encoder = new TextEncoder();
const readonly = () => new Response(null,{status:405,headers:{Allow:'GET, HEAD','Cache-Control':'no-store'}});
const identityPaths=new Set(['/api/mcp','/.well-known/oauth-protected-resource','/.well-known/oauth-protected-resource/api/mcp',
  '/.well-known/oauth-authorization-server','/oauth/authorize','/oauth/register','/oauth/token','/oauth/revoke']);
const editorCallbacks=new Set(['/api/editor/sign-in','/api/editor/sign-out']);
const signOutCookies = new Map([
  ['/auth/sign-out', '__Host-turnkey-account'],
  ['/api/editor/sign-out', '__Host-turnkey-editor'],
]);

function clearCacheOnSignOut(response, sessionCookie) {
  // A redirect can also be a login challenge. Only accept a completed sign-out.
  if (!response.ok) {
    if (![301,302,303].includes(response.status)) return response;
    const cookies = response.headers.getSetCookie?.() ?? response.headers.getAll('Set-Cookie');
    if (!cookies.some(value => value.startsWith(sessionCookie+'=;') ||
        value.startsWith(sessionCookie+'=') && /;\s*max-age=0(?:;|$)/i.test(value))) return response;
  }
  // The account and editor sessions are independent. Leave cookies and drafts alone.
  const directives = response.headers.get('Clear-Site-Data')?.split(',') ?? [];
  if (directives.some(value => ['"cache"', '"*"'].includes(value.trim()))) return response;
  const result = new Response(response.body, response);
  result.headers.append('Clear-Site-Data', '"cache"');
  return result;
}

function selection(url, useProjectDefault=false) {
  const q=url.searchParams;
  return {
    branch:q.get('projectBranch') || q.get('designBranch') || q.get('branch') || (useProjectDefault ? undefined : 'main'),
    revision:q.get('projectRevision') || q.get('designVersion') || q.get('revision') || q.get('version') || undefined,
    checkpoint:q.get('projectCheckpoint') || q.get('designCheckpoint') || q.get('checkpoint') || undefined,
  };
}

async function mainRevision(coordinator, selection, selected, publicOnly) {
  const branch = selected.branch || selection.branch;
  if (branch === 'main' && !selection.revision && !selection.checkpoint) return selected.revisionId;
  try {
    const main = await coordinator.browserSelection({branch:'main'}, publicOnly);
    return main?.revisionId;
  } catch {
    // A failed optional lookup must not prevent opening the selected design.
    return undefined;
  }
}

const pointers=new WeakMap();
async function inventoryPointer(namespace, id, coordinator, revisionId) {
  let revisions = pointers.get(namespace);
  if (!revisions) pointers.set(namespace,revisions = new Map());
  const key=id+'\0'+revisionId;
  if (revisions.has(key)) return revisions.get(key);
  const revision=await coordinator.productionBrowserRead('/api/projects/'+encodeURIComponent(id)+'/revisions/'+encodeURIComponent(revisionId));
  if (!revision.ok) throw Object.assign(Error('Unable to load selected project revision.'), {status:revision.status});
  const {state}=await revision.json();
  const evidence=state?.records?.evidence || [];
  if (!Array.isArray(evidence)) throw Error('Invalid project evidence.');
  const pointer=evidence.find(row=>row.id==='turnkey:house-review');
  if (pointer && !digestPattern.test(pointer.sha256)) throw Error('Invalid project review reference.');
  const hash=pointer?.sha256 || null;
  if (revisions.size>=64) revisions.delete(revisions.keys().next().value);
  revisions.set(key,hash);
  return hash;
}

function validSelector(value) {
  return value && value.length<=256 && !/[\/\\\x00-\x1f\x7f]/.test(value);
}
function decodeSegment(value) {
  try { const decoded=decodeURIComponent(value);return validSelector(decoded)?decoded:null; }
  catch {return null;}
}

// Some old branch-head links imply a frozen drawing set. The original router can
// canonicalize them against its archive. New URLs with exact revisions bypass it.
function mayUseArchive(q) {
  return ['floor','drawings','sheetLayout','compareCamera','compare','option','condition','assembly','cutaway'].some(k=>q.has(k)) ||
    q.get('view')==='plan' || q.has('scope') && !/^(?:house|(?:level|room)\/[^/]+|wall\/[^/]+\/[^/]+)$/.test(q.get('scope'));
}

async function dispatch(request, env, fetchLegacy, assets, ctx, url = new URL(request.url)) {
  const path=url.pathname;
  const isRead=request.method==='GET'||request.method==='HEAD';
  if (path.startsWith('/app/') && !path.startsWith('/app/workspace/')) {
    if (!isRead) return readonly();
    const asset = await assets.fetch(request);
    // MCP Apps load this code-only bundle anonymously from a sandboxed frame.
    // Keep the workspace and all project data behind their own access checks.
    if (path !== '/app/render-page.js' || !(asset.ok || asset.status === 304)) return asset;
    const script = new Response(asset.body, asset);
    script.headers.set('Access-Control-Allow-Origin', '*');
    script.headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
    return script;
  }
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(env.PROJECT_ID || ''))
    return new Response('Project unavailable.', {status:503,headers:privateHeaders});
  if (env.IDENTITY_ORIGIN && (identityPaths.has(path) || editorCallbacks.has(path))) {
    if (url.origin!==env.IDENTITY_ORIGIN || !env.SESSION_DIRECTORY) return missing();
    if (editorCallbacks.has(path) && request.method!=='POST') return new Response(null,{status:405,headers:{Allow:'POST'}});
    // The legacy project connector bypasses resolveHome. Its own issuer can
    // still have a valid grant after the original home is archived.
    if (path === '/api/mcp' && env.HOME_DIRECTORY) {
      const homes = env.HOME_DIRECTORY.get(env.HOME_DIRECTORY.idFromName(env.HOME_OBJECT));
      if (!await homes.projectById(env.PROJECT_ID)) return missing();
    }
    // Consent, OAuth scopes, callback challenges and session revocation all stay
    // in the existing identity authority. Forward the original credentials.
    const directory = legacyDirectory(env);
    if (path === '/api/mcp') return observeMcpToolCall(request, () => {
      if (!env.BROWSER) return directory.fetch(request);
      const coordinator = env.PROJECTS.get(env.PROJECTS.idFromName(env.PROJECT_ID));
      return serveProjectRenderMcp(request,env,env.PROJECT_ID,coordinator,req=>directory.fetch(req));
    }, {scope:'project',ctx});
    return directory.fetch(request);
  }
  if (fetchLegacy && ['/edit','/google-login.css'].includes(path)) return fetchLegacy(request);
  const started = performance.now();
  const context = await resolveHome(request, env, {assets, fetchLegacy});
  if (context instanceof Response) return context;
  const {project, coordinator, member, storage, directory, compatibility, original} = context;
  const {id} = project;
  // Compare successful requests on new homes without logging the home,
  // network, region or a claim about the location Cloudflare actually used.
  function measured(operation, response) {
    const {placement} = project;
    if (['selected','automatic','signup','fallback','default'].includes(placement) &&
        (operation === 'presence_join' ? response.status === 101 : response.status === 200) &&
        (operation !== 'open' || response.headers.get('X-Turnkey-Model') === 'ready'))
      logPerformance('project_access',started,{operation,placement,outcome:'success'});
    return response;
  }
  context.designRequests=directory && env.DESIGN_REQUEST_PROJECTS?.includes(id);
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id || '')) return new Response('Project unavailable.', {status:503,headers:privateHeaders});
  const prefix = '/api/projects/'+id+'/';
  const base = prefix+'review/';
  const publicBase = '/api/public/'+id+'/preview/';
  // Old unscoped API routes always select the original project. New viewer
  // pages embed scoped URLs in the HTML, including layout and review sockets.
  const api = directory && path.startsWith(prefix) ? prefix : '/api/';
  if (directory && path === prefix+'mcp') return observeMcpToolCall(request, () => env.BROWSER
    ? serveProjectRenderMcp(request,env,id,coordinator,req=>coordinator.fetch(req))
    : coordinator.fetch(request), {scope:'project',ctx});
  const renders = prefix+'render-view/';
  if (path.startsWith(renders)) {
    if (!env.BROWSER) return missing();
    if (request.method!=='POST') return new Response(null,{status:405,headers:{...privateHeaders,Allow:'POST'}});
    if (request.headers.get('Origin')!==url.origin || !await member()) return new Response(null,{status:403,headers:privateHeaders});
    const revision = decodeSegment(path.slice(renders.length));
    if (!revision) return missing();
    let options;
    try { options = await readJsonRequest(request,4096); }
    catch (error) { return new Response(null,{status:error.status||400,headers:privateHeaders}); }
    return renderView(env,id,coordinator,revision,options);
  }
  const calendar = prefix+'renovation/calendar/';
  if (path.startsWith(calendar)) return routeCalendar(request,context,path.slice(calendar.length));
  if (path === prefix+'presence')
    return env.PROJECT_PRESENCE ? measured('presence_join',await routeProjectPresence(request,env.PROJECT_PRESENCE,context)) : missing();
  context.presenceApi = env.PROJECT_PRESENCE ? prefix+'presence' : undefined;
  const rooms = !original && env.REVIEW_ROOMS_ORIGINAL_ONLY === true ? undefined : env.REVIEW_ROOMS;
  if ((path===api+'rooms' || path===api+'rooms/ws') && env.REVIEW_ROOMS)
    return rooms ? routeReviewRoom(request, rooms, coordinator, member, {api, directory, id, original}) : missing();
  if (path.startsWith(api+'review-layout/')) {
    const response = await routeLayoutRequest(request, coordinator, member, api, context.verifiedSessionDigest);
    return path === api+'review-layout/save' ? measured('layout_save',response) : response;
  }
  if (path===prefix+'renovation') {
    if (!['GET','POST'].includes(request.method) || request.headers.has('Upgrade'))
      return new Response(null,{status:405,headers:{...privateHeaders,Allow:'GET, POST'}});
    const viewer=await member();
    if (!viewer || request.method==='POST' && (!canEditProject(viewer.role) || request.headers.get('Origin')!==url.origin))
      return new Response(null,{status:403,headers:privateHeaders});
    return coordinator.productionRenovation(request,viewer.subject);
  }
  const materials=prefix+'materials/';
  if (path.startsWith(materials)) {
    if (!isRead) return readonly();
    if (!await member()) return new Response(null,{status:403,headers:privateHeaders});
    const rest=path.slice(materials.length), split=rest.indexOf('/');
    const revision=decodeSegment(split<0?rest:rest.slice(0,split));
    if (!revision) return missing();
    if ((await coordinator.browserSelection({revision,branch:'main'},false))?.revisionId!==revision) return missing();
    const getRevision=async()=>{
      const r=await coordinator.productionBrowserRead('/api/projects/'+id+'/revisions/'+encodeURIComponent(revision));
      if (!r.ok) throw Error('Unavailable project revision.');
      return r.json();
    };
    const encoded=split<0?'':rest.slice(split+1).replace(/\/$/,'');
    const segments=encoded?encoded.split('/').map(decodeSegment):[];
    if (segments.some(part=>!part || part==='.' || part==='..')) return missing();
    return serveProjectMaterial(request,{bucket:env.PROJECT_ASSETS,projectId:id,revisionId:revision,getRevision,path:segments.join('/')});
  }
  if (path.startsWith(base)) {
    if (!isRead) return readonly();
    const split=path.slice(base.length).indexOf('/');
    if (split<1) return missing();
    const revision=decodeSegment(path.slice(base.length,base.length+split));
    if(!revision)return missing();
    const input={revision};
    const visible=await coordinator.browserSelection(input,true);
    if (visible?.revisionId!==revision) {
      if (!await member() || (await coordinator.browserSelection(input,false))?.revisionId!==revision) return missing();
    }
    const hash=await inventoryPointer(context.namespace,id,coordinator,revision);
    return hash?reviewFile(request,storage,hash,path.slice(base.length+split+1),Boolean(visible)):missing();
  }
  // The URL identifies immutable projected bytes. The current output grants
  // access on a miss or revalidation, without splitting the cache by revision.
  const publishedGeometry = publicBase+'geometry/';
  const privateGeometry = prefix+'review-model/geometry/';
  // The document's cache key is never a credential. Every request that
  // reaches the Worker must independently pass the same access checks.
  async function privateModel(revision, output, path, options, segment) {
    const viewer = await member();
    if (!viewer) return new Response(null,{status:403,headers:privateHeaders});
    if (!revision) return missing();
    const selected = await coordinator.browserSelection({branch:'main',revision},false);
    if (selected?.revisionId!==revision || selected.outputId!==output) return missing();
    const view = request.headers.get('X-Turnkey-View');
    if (view && !segment && !options.expectedFile) return missing();
    if (segment || view) {
      const expected = await privateViewSegment(request, id, revision, output, viewer, segment || view);
      if (!expected || (segment && segment!==expected) || (view && view!==expected)) return missing();
    }
    return modelFile(request, storage, output, path, false, {...options, privateView:Boolean(view)});
  }
  if (path.startsWith(publishedGeometry+'v') || path.startsWith(privateGeometry+'v')) {
    if (!isRead) return readonly();
    const published = path.startsWith(publishedGeometry);
    const route = published ? publishedGeometry : privateGeometry;
    const parts = path.slice(route.length).split('/');
    const [version, hash, expectedFile] = parts;
    // Open v5 tabs expect ordinary Three.js arrays. Newer viewers read packed data.
    if (parts.length !== 3 || !['v'+RENDER_VERSION, 'v8', 'v7', 'v6', 'v5'].includes(version) ||
        !digestPattern.test(hash) || !digestPattern.test(expectedFile)) return missing();
    const output = request.headers.get('X-Turnkey-Output');
    if (!digestPattern.test(output)) return missing();
    if (!published) {
      const revision = decodeSegment(request.headers.get('X-Turnkey-Revision') || '');
      return privateModel(revision, output, 'blobs/'+hash, {expectedFile,version});
    }
    if (!await coordinator.publicBrowserOutput(output)) return missing();
    return modelFile(request,storage,output,'blobs/'+hash,true,{expectedFile,version});
  }
  if(path.startsWith(publicBase)) {
    // The original project service still authorizes reads of its published renderer.
    if (compatibility && isRead && /^[a-f0-9]{64}\/(index\.html|viewer\.css)$/.test(path.slice(publicBase.length)))
      return publishedPreview(request, await compatibility(), assets);
    const match=/^([a-f0-9]{64})\/(scene\.json|blobs\/[a-f0-9]{64})$/.exec(path.slice(publicBase.length));
    if (match) {
      if (!isRead) return readonly();
      if (!await coordinator.publicBrowserOutput(match[1])) return missing();
      return modelFile(request,storage,match[1],match[2],true);
    }
  }
  if (path.startsWith(api+'review-model/')) {
    if (!isRead) return readonly();
    const m=/^review-model\/([^/]+)\/([a-f0-9]{64})\/(?:(cache-v\d+-[a-f0-9]{64})\/)?(scene\.json|blobs\/[a-f0-9]{64})$/.exec(path.slice(api.length));
    if (!m) return missing();
    return privateModel(decodeSegment(m[1]), m[2], m[4], {}, m[3]);
  }
  if (path==='/design' || path==='/design.html' || path.startsWith('/read-only/') || path.startsWith('/app/workspace/') ||
      path==='/api/projects' || path.startsWith('/api/projects/')) {
    return routeWorkspace(request, {env, coordinator, member, selection:selection(url), compatibility, assets,
      home:directory ? project : undefined, unavailable:context.missingPage});
  }
  if (!context.viewerPage) return compatibility ? compatibility() : missing();
  // A method error must not confirm a private slug to a nonmember.
  if (!isRead) return directory && !await member() ? context.missingPage() : readonly();
  const viewerFiles = assets && Object.hasOwn(assets,'viewerFiles') ? assets.viewerFiles : undefined;
  const response = await viewHome(request, context, rooms, Boolean(env.BROWSER), viewerFiles);
  return request.method === 'GET' ? measured('open',response) : response;
}

// The original router alone knows which detached captures were published. Its
// anonymous response may serve a captured layout or redirect to a frozen build.
async function publicCapture(request, context) {
  const response = await context.publicCompatibility();
  if (response.status === 200) return response;
  const location = response.headers.get('Location');
  if (location && [301,302,303,307,308].includes(response.status)) {
    const target = URL.parse(location, request.url);
    if (target?.origin === new URL(request.url).origin && target.pathname.startsWith('/design-archive/') &&
        !target.username && !target.password) return response;
  }
  await response.body?.cancel();
  return context.missingPage();
}

// A fixed project's legacy router may send a private viewer link to the
// versions workspace after login. Keep the viewer query through sign-in.
function resumeViewer(url, response) {
  const location = response.headers.get('Location');
  if (!location || ![301,302,303,307,308].includes(response.status)) return response;
  const login = URL.parse(location, url);
  if (login?.origin !== url.origin || login.pathname !== '/edit' || login.username || login.password) return response;
  login.searchParams.set('returnTo', '/' + url.search);
  login.searchParams.set('publicView', '/');
  const result = new Response(response.body, response);
  result.headers.set('Location', login.pathname + login.search + login.hash);
  result.headers.set('Cache-Control', privateHeaders['Cache-Control']);
  result.headers.append('Vary', 'Cookie');
  return result;
}

async function viewHome(request, context, rooms, canRender, viewerFiles) {
  const {project, coordinator, member, storage, directory, compatibility, original} = context;
  const {id} = project;
  const url = new URL(request.url);
  if (url.searchParams.has('projectId') && url.searchParams.get('projectId')!==id) return missing();
  const sel=selection(url, directory && url.pathname!=='/' && url.pathname!=='/index.html');
  if (sel.branch?.length>256 || sel.revision && !validSelector(sel.revision) || sel.checkpoint && !validSelector(sel.checkpoint))
    return directory ? context.missingPage() : missing();
  const viewer = await member();
  const publishedArchive = context.publicCompatibility && project.publicBranches?.includes(sel.branch ?? 'main');
  const started = Date.now();
  let stage = 'selection', revisionId = null;
  // Only log fixed categories and server-resolved IDs. RPC errors can contain
  // source data, URLs or credentials. Never serialize the request or error.
  function report(reason, error) {
    const ray = request.headers.get('CF-Ray');
    const entry = {
      event:'preview_unavailable', stage, reason, projectId:id, revisionId,
      rayId:/^[a-f0-9]{16}(?:-[A-Z]{3})?$/i.test(ray) ? ray : null,
      method:request.method, elapsedMs:Math.max(0, Date.now()-started),
    };
    if (reason === 'exception') {
      entry.errorType = [TypeError, SyntaxError, RangeError, ReferenceError, Error]
        .find(type => error instanceof type)?.name ?? 'Unknown';
      if (Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599)
        entry.upstreamStatus = error.status;
      if (error?.overloaded === true) entry.overloaded = true;
      if (error?.retryable === true) entry.retryable = true;
    }
    console.error(entry);
  }
  try {
    const selected = await coordinator.browserSelection(sel, !viewer);
    revisionId = selected?.revisionId ?? null;
    if (!selected?.outputId) {
      if (!directory) {
        if (!compatibility) return missing();
        const prior = await compatibility();
        return viewer ? prior : resumeViewer(url, prior);
      }
      if (selected && !selected.native && viewer && compatibility) return compatibility();
      if (!selected?.native && publishedArchive && (selected || sel.revision || sel.checkpoint))
        return publicCapture(request, context);
      if (!viewer) return context.missingPage();
      if (!selected && (sel.revision || sel.checkpoint || sel.branch && sel.branch !== 'main')) return context.missingPage();
      stage = 'status';
      const status = await coordinator.firstModelStatus(selected?.revisionId);
      revisionId = status.revisionId ?? revisionId;
      const state = status.state === 'ready' || (selected && status.state === 'empty') ? 'unavailable' : status.state;
      if (state === 'unavailable') report(status.state === 'unavailable' ? 'status_unavailable' : 'output_missing');
      return modelPage(request, context, state, status.revisionId, viewer.role);
    }
    if (!digestPattern.test(selected.outputId) || !validSelector(selected.revisionId)) return missing();
    const archive = !selected.native && (directory && !viewer
      ? publishedArchive && context.publicCompatibility
      : compatibility);
    if (!sel.revision && !sel.checkpoint && archive && mayUseArchive(url.searchParams)) {
      stage = 'archive';
      const prior = await archive();
      if (prior.status !== 200) return prior;
      await prior.body?.cancel();
    }
    // This optional lookup handles its own errors. Overlap it with the required ones.
    const mainRevisionId = mainRevision(coordinator, sel, selected, !viewer);
    stage = 'inventory';
    const hash = await inventoryPointer(context.namespace, id, coordinator, selected.revisionId);
    if (!hash && archive) {
      const prior = await archive();
      if (!viewer || request.method!=='GET') return prior;
      const segment = await privateViewSegment(request,id,selected.revisionId,selected.outputId,viewer);
      return privateArchivePage(prior,selected.revisionId,selected.outputId,segment,viewerFiles?.privateViewUrl);
    }
    stage = 'visibility';
    const visible = await coordinator.publicBrowserOutput(selected.outputId);
    if (!visible && !viewer) return directory ? context.missingPage() : missing();
    stage = 'model';
    const failure = directory && await modelFailure(storage, selected.outputId);
    if (failure) {
      report(failure);
      if (!viewer) return context.missingPage();
      return modelPage(request, context, selected.native ? 'failed' : 'unavailable', selected.revisionId, viewer.role);
    }
    stage = 'page';
    const revisionPath = encodeURIComponent(selected.revisionId);
    const prefix = '/api/projects/'+id+'/';
    const scoped = directory ? prefix : '/api/';
    const segment = !visible && await privateViewSegment(request,id,selected.revisionId,selected.outputId,viewer);
    const output = visible ? '/api/public/'+id+'/preview/'+selected.outputId+'/' :
      scoped+'review-model/'+revisionPath+'/'+selected.outputId+'/'+(segment ? segment+'/' : '');
    const link = new URL(url);
    link.searchParams.set('revision', selected.revisionId);
    const returnTo = link.pathname+link.search;
    const signInUrl = directory ? signInPath(returnTo) : '/edit?'+new URLSearchParams({returnTo,publicView:returnTo});
    const canEdit = viewer && canEditProject(viewer.role ?? 'editor');
    return reviewPage(request, {projectId:id, title:project.name, revisionId:selected.revisionId, branch:selected.branch || sel.branch, output,
      scriptUrl:viewerFiles?.scriptUrl, styleUrl:viewerFiles?.styleUrl,
      renderUrl:canRender && viewer ? prefix+'render-view/'+revisionPath : undefined,
      reviewDataUrl:hash ? prefix+'review/'+revisionPath+'/review.json' : undefined, member:Boolean(viewer),
      editorKey:canEdit ? await digest(encoder.encode(original ? viewer.subject : JSON.stringify([id,viewer.subject]))) : '',
      mainRevisionId:await mainRevisionId,
      homes:context.homes, canCreate:context.canCreate, designRequests:context.designRequests, signInUrl, signOutUrl:context.signOutUrl,
      displayName:context.displayName, icon:context.icon,
      layoutApi:!canEdit || selected.native && !selected.nativeLayout ? '' : scoped+'review-layout/',
      nativeLayout:canEdit && selected.nativeLayout,
      membersUrl:directory && canManageProjectMembers(viewer?.role) ? projectMembersPath(id) : undefined,
      performanceVersion:directory ? mcpVersion : undefined, sharing:viewer?.supportsSharing,
      presenceApi:context.presenceApi,
      roomsApi:rooms ? scoped+'rooms' : ''});
  } catch (error) {
    if (!directory) throw error;
    report('exception', error);
    return viewer ? modelPage(request, context, 'unavailable', undefined, viewer.role) : context.missingPage();
  }
}

export function createHostedWorker(compatibilityFetch, appAssets, {homeToolGroup,roomEditProjects} = {}) {
  return {
    fetch(request, bindings, ctx) {
      const blocked = rejectHostedRequest(request, {application:true});
      if (blocked) return Promise.resolve(blocked);
      const fetchLegacy = compatibilityFetch ? req => compatibilityFetch(req, bindings, ctx)
        : bindings.COMPATIBILITY && (req => bindings.COMPATIBILITY.fetch(req));
      const url = new URL(request.url);
      const env = appAssets || roomEditProjects!==undefined ? {...bindings,
        ...(appAssets && {APP_ASSETS:appAssets}),...(roomEditProjects!==undefined && {ROOM_EDIT_PROJECTS:roomEditProjects})} : bindings;
      const assets = env.APP_ASSETS;
      if (url.pathname.startsWith('/api/v1/') || url.pathname === '/mcp' || url.pathname === '/.well-known/oauth-protected-resource/mcp' || url.pathname.startsWith('/oauth/') ||
          url.pathname === '/.well-known/oauth-authorization-server/oauth/account')
        return routeConnector(request, url, env, req => dispatch(req, env, fetchLegacy, assets, ctx), ctx, homeToolGroup);
      const response = dispatch(request, env, fetchLegacy, assets, ctx, url);
      if (url.pathname === '/edit') return response.then(result => {
        const editorResponse = new Response(result.body, result);
        editorResponse.headers.append('X-Robots-Tag', 'noindex');
        return editorResponse;
      });
      const cookie = request.method === 'POST' && signOutCookies.get(url.pathname);
      return cookie ? response.then(result => clearCacheOnSignOut(result, cookie)) : response;
    },
  };
}

const worker = createHostedWorker();
export const fetchProject = worker.fetch;
export default worker;

import {routeReviewRoom} from './worker-rooms.mjs';
import {routeWorkspace} from './worker-workspace.mjs';
import {serveProjectMaterial} from './project-materials.mjs';
import {reviewPage} from './browser-page.mjs';
import {routeLayoutRequest} from './worker-layout.mjs';
import {digest, digestPattern, missing, modelFile, privateHeaders, reviewFile} from './worker-storage.mjs';

const encoder = new TextEncoder();
const readonly = () => new Response(null,{status:405,headers:{Allow:'GET, HEAD','Cache-Control':'no-store'}});
function compatibility(request, env) {
  return env.COMPATIBILITY ? env.COMPATIBILITY.fetch(request) : missing();
}

const identityPaths=new Set(['/api/mcp','/.well-known/oauth-protected-resource','/.well-known/oauth-protected-resource/api/mcp',
  '/.well-known/oauth-authorization-server','/oauth/authorize','/oauth/register','/oauth/token','/oauth/revoke']);
const editorCallbacks=new Set(['/api/editor/sign-in','/api/editor/sign-out']);
function directory(env) {return env.SESSION_DIRECTORY.get(env.SESSION_DIRECTORY.idFromName(env.SESSION_OBJECT));}
async function session(request,env) {
  if (!env.SESSION_DIRECTORY) return null;
  const tokens=(request.headers.get('Cookie') || '').split(';').map(part=>part.trim())
    .filter(part=>part.startsWith('__Host-turnkey-editor='));
  if (tokens.length!==1) return null;
  const token=tokens[0].slice('__Host-turnkey-editor='.length);
  if (!digestPattern.test(token)) return null;
  return directory(env).getEditorSession(await digest(encoder.encode(token)),null);
}

function selection(url) {
  const q=url.searchParams;
  return {
    branch:q.get('projectBranch') || q.get('designBranch') || q.get('branch') || 'main',
    revision:q.get('projectRevision') || q.get('designVersion') || q.get('revision') || undefined,
    checkpoint:q.get('projectCheckpoint') || q.get('designCheckpoint') || q.get('checkpoint') || undefined,
  };
}

function workspace(projectId, selected, url) {
  const q=new URLSearchParams({projectId,branch:selected.branch,revision:selected.revisionId});
  const room=url.searchParams.get('room') || /^(?:room|wall)\/([^/]+)/.exec(url.searchParams.get('scope') || '')?.[1];
  if (room) q.set('room',room);
  return '/design.html?'+q;
}

const pointers=new WeakMap();
async function inventoryPointer(env, coordinator, revisionId) {
  let revisions = pointers.get(env.PROJECTS);
  if (!revisions) pointers.set(env.PROJECTS,revisions = new Map());
  const key=env.PROJECT_ID+'\0'+revisionId;
  if (revisions.has(key)) return revisions.get(key);
  const revision=await coordinator.productionBrowserRead('/api/projects/'+encodeURIComponent(env.PROJECT_ID)+'/revisions/'+encodeURIComponent(revisionId));
  if (!revision.ok) throw Error('Unable to load selected project revision.');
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

export async function fetchProject(request,env) {
  const url=new URL(request.url), path=url.pathname;
  const isRead=request.method==='GET'||request.method==='HEAD';
  if(path.startsWith('/app/') && !path.startsWith('/app/workspace/')) return isRead?env.APP_ASSETS.fetch(request):readonly();
  const id=env.PROJECT_ID;
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id || '')) return new Response('Project unavailable.',{status:503,headers:privateHeaders});
  const base='/api/projects/'+id+'/review/';
  const publicBase='/api/public/'+id+'/preview/';
  const project=()=>env.PROJECTS.get(env.PROJECTS.idFromName(id));
  let pendingSession;
  const member=()=>pendingSession??=session(request,env);
  if (env.IDENTITY_ORIGIN && (identityPaths.has(path) || editorCallbacks.has(path))) {
    if (url.origin!==env.IDENTITY_ORIGIN || !env.SESSION_DIRECTORY) return missing();
    if (editorCallbacks.has(path) && request.method!=='POST') return new Response(null,{status:405,headers:{Allow:'POST'}});
    // Consent, OAuth scopes, callback challenges and session revocation all stay
    // in the existing identity authority. Forward the original credentials.
    return directory(env).fetch(request);
  }
  if ((path==='/api/rooms' || path==='/api/rooms/ws') && env.REVIEW_ROOMS)
    return routeReviewRoom(request,env.REVIEW_ROOMS,project(),member);
  if (path.startsWith('/api/review-layout/')) return routeLayoutRequest(request,project(),member);
  const materials='/api/projects/'+id+'/materials/';
  if (path.startsWith(materials)) {
    if (!isRead) return readonly();
    if (!await member()) return new Response(null,{status:403,headers:privateHeaders});
    const rest=path.slice(materials.length), split=rest.indexOf('/');
    const revision=decodeSegment(split<0?rest:rest.slice(0,split));
    if (!revision) return missing();
    const coordinator=project();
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
    const coordinator=project();
    const input={branch:'main',revision};
    const visible=await coordinator.browserSelection(input,true);
    if (visible?.revisionId!==revision) {
      if (!await member() || (await coordinator.browserSelection(input,false))?.revisionId!==revision) return missing();
    }
    const hash=await inventoryPointer(env,coordinator,revision);
    return hash?reviewFile(request,env,hash,path.slice(base.length+split+1),Boolean(visible)):missing();
  }
  if(path.startsWith(publicBase)) {
    const match=/^([a-f0-9]{64})\/(scene\.json|blobs\/[a-f0-9]{64})$/.exec(path.slice(publicBase.length));
    if (match) {
      if (!isRead) return readonly();
      if (!await project().publicBrowserOutput(match[1])) return missing();
      return modelFile(request,env,match[1],match[2],true);
    }
  }
  if (path.startsWith('/api/review-model/')) {
    if (!isRead) return readonly();
    const m=/^\/api\/review-model\/([^/]+)\/([a-f0-9]{64})\/(scene\.json|blobs\/[a-f0-9]{64})$/.exec(path);
    if (!m) return missing();
    if (!await member()) return new Response(null,{status:403,headers:privateHeaders});
    const revision=decodeSegment(m[1]);
    if (!revision) return missing();
    const selected=await project().browserSelection({branch:'main',revision},false);
    if(selected?.revisionId!==revision || selected.outputId!==m[2])return missing();
    return modelFile(request,env,m[2],m[3],false);
  }
  if (path.startsWith('/design') || path.startsWith('/read-only/') || path.startsWith('/app/workspace/') ||
      path==='/api/projects' || path.startsWith('/api/projects/')) {
    const routed=await routeWorkspace(request,{env,coordinator:project(),member,selection:selection(url),compatibility:()=>compatibility(request,env)});
    if(routed) return routed;
  }
  if(path!=='/'&&path!=='/index.html') return compatibility(request,env);
  if (!isRead) return readonly();
  if (url.searchParams.has('projectId') && url.searchParams.get('projectId')!==id) return missing();
  const sel=selection(url);
  if (sel.branch.length>256 || sel.revision && !validSelector(sel.revision) || sel.checkpoint && !validSelector(sel.checkpoint)) return missing();
  const viewer=await member(),coordinator=project();
  const selected=await coordinator.browserSelection(sel,!viewer);
  if (!selected?.outputId) {
    const previous = await compatibility(request, env);
    const location = previous.headers.get('Location');
    if (!viewer && previous.status >= 300 && previous.status < 400 && location) {
      const destination = new URL(location, url);
      if (destination.origin === url.origin && destination.pathname === '/edit') {
        // Resume the exact house view (including its wall) after membership is verified.
        destination.searchParams.set('returnTo', '/' + url.search);
        destination.searchParams.set('publicView', '/');
        return new Response(null, {status:302, headers:{...privateHeaders, Location:destination.pathname + destination.search}});
      }
    }
    return previous;
  }
  if (!digestPattern.test(selected.outputId) || !validSelector(selected.revisionId)) return missing();
  if (!sel.revision && !sel.checkpoint && env.COMPATIBILITY && mayUseArchive(url.searchParams)) {
    const prior=await compatibility(request,env);
    if (prior.status!==200) return prior;
    await prior.body?.cancel();
  }
  const hash=await inventoryPointer(env,coordinator,selected.revisionId);
  if (!hash && env.COMPATIBILITY) return compatibility(request,env);
  const visible=await coordinator.publicBrowserOutput(selected.outputId);
  if (!visible && !viewer) return missing();
  const revisionPath=encodeURIComponent(selected.revisionId);
  const output=visible?publicBase+selected.outputId+'/':'/api/review-model/'+revisionPath+'/'+selected.outputId+'/';
  const link=new URL(url);
  link.searchParams.set('revision',selected.revisionId);
  const signInUrl='/edit?'+new URLSearchParams({returnTo:link.pathname+link.search,publicView:link.pathname+link.search});
  return reviewPage(request,{projectId:id,title:env.PROJECT_TITLE || id,revisionId:selected.revisionId,branch:sel.branch,output,
    reviewDataUrl:hash?base+revisionPath+'/review.json':undefined,member:Boolean(viewer),
    editorKey:viewer?await digest(encoder.encode(viewer.subject)):'',workspaceUrl:workspace(id,selected,url),
    signInUrl, layoutApi:'/api/review-layout/',roomsApi:'/api/rooms'});
}

export default {fetch:fetchProject};

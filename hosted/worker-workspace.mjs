const privateHeaders = {'Cache-Control':'private, no-store',Vary:'Cookie','Referrer-Policy':'same-origin','X-Content-Type-Options':'nosniff'};
const missing = () => new Response(null,{status:404,headers:privateHeaders});
const readOnly = () => new Response(null,{status:405,headers:{...privateHeaders,Allow:'GET, HEAD'}});
const forbidden = () => new Response(null,{status:403,headers:privateHeaders});
const redirect = location => new Response(null,{status:302,headers:{...privateHeaders,Location:location}});
const validSelector = s => typeof s === 'string' && s.length > 0 && s.length <= 256 && !/[\u0000-\u001f\u007f]/.test(s);
function privateResponse(response, head) {
  const headers = new Headers(response.headers);
  for (const [name,value] of Object.entries(privateHeaders)) headers.set(name,value);
  return new Response(head ? null : response.body,{status:response.status,headers});
}

const readRoutes = /^(?:session|branches|branch-tree|history|diff|checkpoints|boards|board-snapshot|revisions\/[^/]+(?:\/neighbors)?|branches\/[^/]+\/(?:snapshot|changes)|checkpoints\/[^/]+|rooms\/[^/]+\/(?:context|preview)|blobs\/[a-f0-9]{64}|assets\/[a-zA-Z0-9_-]+)$/;
const frozenViewer = /^viewers\/[a-f0-9]{64}\/[a-zA-Z0-9._/-]+$/;
const isolatedPreview = /^source-previews\/[a-f0-9]{64}\/index\.html$/;
function canonicalWorkspace(url,projectId,selection) {
  const target = new URL('/design.html',url);
  target.search=url.search;
  const q=target.searchParams;
  for(const key of ['designVersion','projectRevision','designBranch','projectBranch','version','projectCheckpoint','designCheckpoint'])q.delete(key);
  q.set('projectId',projectId);
  if(selection.revision) q.set('revision',selection.revision);
  if(selection.checkpoint && !selection.revision) q.set('checkpoint',selection.checkpoint);
  if(selection.revision) q.delete('checkpoint');
  if(selection.branch !== 'main' || (!selection.revision && !selection.checkpoint)) q.set('branch',selection.branch);
  if(!q.has('room')) {
    const room=/^(?:room|wall)\/([^/]+)/.exec(q.get('scope') || '')?.[1];
    if(room) q.set('room',room);
  }
  return target;
}
async function sourcePreview(request,coordinator,subject) {
  const url=new URL(request.url);
  const response=await coordinator.productionBrowserPreview(url.pathname+url.search,subject);
  if(![302,303,307].includes(response.status))return response.status===404?missing():new Response(null,{status:503,headers:privateHeaders});
  const preview=URL.parse(response.headers.get('Location') || '');
  if(!preview || preview.protocol!=='https:' || preview.origin===url.origin || preview.username || preview.password ||
      preview.hash || !/^\/[A-Za-z0-9_-]+\/[a-f0-9]{64}\/index\.html$/.test(preview.pathname))return missing();
  const headers={...privateHeaders,'Referrer-Policy':'no-referrer',Vary:'Cookie, Sec-Fetch-Dest'};
  if(request.method==='HEAD' || request.headers.get('Sec-Fetch-Dest')!=='document')
    return new Response(null,{status:302,headers:{...headers,Location:preview.href}});
  const src=preview.href.replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Project preview · Turnkey</title><style>html,body,iframe{margin:0;width:100%;height:100%;display:block;border:0}</style><iframe title="Project preview" sandbox="allow-scripts" referrerpolicy="no-referrer" src="${src}"></iframe></html>`,{headers:{
    ...headers,'Content-Type':'text/html; charset=utf-8',
    'Content-Security-Policy':`default-src 'none'; style-src 'unsafe-inline'; frame-src ${preview.origin}; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`,
  }});
}
function login(target) {
  return redirect('/edit?'+new URLSearchParams({returnTo:target.pathname+target.search,publicView:'/'}));
}

export async function routeWorkspace(request,{env,coordinator,member,selection,compatibility,assets=env.APP_ASSETS}) {
  const url=new URL(request.url),path=url.pathname,head=request.method==='HEAD';
  const shell=path==='/design' || path==='/design.html';
  const oldShell=['/read-only/design','/read-only/design.html','/read-only/workspace-shell.txt'].includes(path);
  const workspaceAsset=path.startsWith('/app/workspace/');
  const api=path==='/api/projects' || path.startsWith('/api/projects/');
  if(!shell && !oldShell && !workspaceAsset && !api) return compatibility ? compatibility() : missing();
  if(!['GET','HEAD'].includes(request.method) || request.headers.has('Upgrade')) return readOnly();
  if(oldShell) return redirect('/design.html'+url.search);
  if(shell) {
    if(url.searchParams.has('projectId') && url.searchParams.get('projectId')!==env.PROJECT_ID)return missing();
    if(!validSelector(selection.branch) || [selection.revision,selection.checkpoint].some(s=>s && !validSelector(s)))return missing();
    const target=canonicalWorkspace(url,env.PROJECT_ID,selection);
    if(!await member()) return login(target);
    const project=await coordinator.browserSelection(selection,false);
    if(!project) return missing();
    // Older snapshots have a stored renderer and original project-specific URLs.
    if(!project.outputId) return compatibility ? compatibility() : missing();
    if(selection.revision && selection.revision!==project.revisionId)target.searchParams.set('revision',project.revisionId);
    if(target.pathname+target.search!==path+url.search) return redirect(target.pathname+target.search);
    const entry = new Request(new URL('/app/workspace/design.html',url),{method:request.method});
    return privateResponse(await assets.fetch(entry),head);
  }
  if(workspaceAsset) {
    if(!await member())return forbidden();
    if(!/^\/app\/workspace\/bundle\/[A-Za-z0-9_.-]+\.(?:js|css)$/.test(path)) return missing();
    return privateResponse(await assets.fetch(request),head);
  }
  const prefix='/api/projects/'+encodeURIComponent(env.PROJECT_ID)+'/';
  if(!path.startsWith(prefix))return missing();
  const endpoint=path.slice(prefix.length);
  const preview=isolatedPreview.test(endpoint),frozen=frozenViewer.test(endpoint);
  if ((preview || frozen) && compatibility) return compatibility();
  if (!preview && !frozen && !readRoutes.test(endpoint)) return missing();
  const viewer=await member();
  if(!viewer) return preview && request.method==='GET'?login(url):forbidden();
  if(preview)return sourcePreview(request,coordinator,viewer.subject);
  return privateResponse(await coordinator.productionBrowserRead(path+url.search),head);
}

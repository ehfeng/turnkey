import {accountBrand, browserBrand} from '../shared/browser-brand.mjs';
import {isReviewerSeedId,isReviewerSubject} from '../shared/reviewer.mjs';
import {connectorPath} from '../shared/project-links.mjs';

const headers = {'Cache-Control':'private, no-store', 'X-Robots-Tag':'noindex, nofollow',
  'Referrer-Policy':'strict-origin', 'X-Content-Type-Options':'nosniff',
  'Content-Security-Policy':"default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"};

// Always read the original sample. Neither a URL parameter nor a
// browser-supplied identity can select a different coordinator or revision.
async function floorAreas(env, {subject, project:{id:projectId}}) {
  const namespace = env.HOME_PROJECTS ?? env.PROJECTS;
  const coordinator = namespace.get(namespace.idFromName(projectId));
  async function call(name,args) {
    const request = new Request(env.IDENTITY_ORIGIN+connectorPath(projectId), {method:'POST', headers:{
      Accept:'application/json, text/event-stream', 'Content-Type':'application/json', 'MCP-Protocol-Version':'2025-06-18',
    }, body:JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call', params:{name,arguments:{projectId,...args}}})});
    const response = await coordinator.productionMcp(request,{actorId:subject,canWrite:false});
    const result = response.ok && (await response.json()).result;
    if (result?.isError !== false) throw Error('Sample unavailable.');
    return result.structuredContent;
  }
  const {branches} = await call('list_branches',{includeAccess:true});
  const main = branches.find(branch=>branch.name === 'main');
  if (!main?.headRevisionId || main.canEdit !== false) throw Error('Sample unavailable.');
  const targets = ['maple-study','maple-nook'].map(id=>({type:'room',id,faces:['floor']}));
  const {items,totalArea,areaUnit} = await call('measure_geometry',{revisionId:main.headRevisionId,unit:'m',targets});
  const areas = targets.map(({id})=>items.find(item=>item.id === id)?.surfaces.find(face=>face.face === 'floor')?.area);
  if (areaUnit !== 'm²' || !areas.every(Number.isFinite) || totalArea !== areas[0]+areas[1]) throw Error('Sample unavailable.');
  return [...areas,totalArea];
}

export async function reviewerHomePage(request, env, directory) {
  if (!['GET','HEAD'].includes(request.method))
    return new Response(null,{status:405,headers:{...headers,Allow:'GET, HEAD'}});
  const login = '/auth/reviewer';
  try {
    const session = await directory.reviewerSession(new Request(env.IDENTITY_ORIGIN+login+'/home',
      {headers:{Cookie:request.headers.get('Cookie') ?? ''}}));
    if (!session) return new Response(null,{status:303,headers:{...headers,Location:login}});
    if (session.reviewer !== true || !isReviewerSubject(session.subject) ||
        !isReviewerSeedId(session.project?.id) || session.project.id === env.PROJECT_ID)
      return new Response(null,{status:403,headers});
    const [study,nook,total] = await floorAreas(env,session);
    const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Maple House · turnkey.place</title>${browserBrand}<link rel="stylesheet" href="/app/house.css">
      <body data-onboarding="consent">${accountBrand}<main class="home-content">
        <h1>Maple House</h1>
        <p>This sample stays read-only. If you allow edits when connecting Turnkey, you can try them on a separate copy in the plugin. The copy resets after 24 hours.</p>
        <figure class="reviewer-plan">
          <figcaption>Entry · ${total} m²</figcaption>
          <div>Study<strong>${study} m²</strong></div>
          <div>Reading nook<strong>${nook} m²</strong></div>
        </figure>
        <p>Connect Turnkey in ChatGPT or Codex in this browser, then ask “How much flooring would cover each room in Maple House?”</p>
        <form method="post" action="/auth/reviewer/sign-out"><button class="home-secondary">Sign out of reviewer access</button></form>
      </main></body></html>`;
    return new Response(request.method === 'HEAD' ? null : html,{headers:{...headers,'Content-Type':'text/html; charset=utf-8'}});
  } catch {
    return new Response('Sample home unavailable.',{status:503,headers});
  }
}

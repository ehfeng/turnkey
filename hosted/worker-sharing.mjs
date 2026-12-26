import {accountSessionDigest} from '../server/account-google.mjs';
import {readOAuthBody} from '../server/oauth-body.mjs';
import {readJsonRequest} from '../server/project-api.mjs';
import {browserBrand} from '../shared/browser-brand.mjs';
import {escapeHtml as escape} from '../shared/html.mjs';
import {homePath, signInPath} from '../shared/project-links.mjs';
import {privateHeaders} from './worker-storage.mjs';

const headers = {...privateHeaders, 'Referrer-Policy':'strict-origin', 'X-Robots-Tag':'noindex, nofollow',
  'X-Content-Type-Options':'nosniff'};
const answer = (value, status = value.status ?? 200) => Response.json(value,{status,headers});
const redirect = path => new Response(null,{status:303,headers:{...headers,Location:path}});
const validId = /^[a-zA-Z0-9_-]{20,128}$/;

function page(request, heading, content, status=200, snapshotUrl='') {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Shared view · Turnkey</title>
${snapshotUrl ? `<meta property="og:image" content="${escape(snapshotUrl)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">` : ''}
${browserBrand}<link rel="stylesheet" href="/app/house.css"></head>
<body data-onboarding="consent"><main class="${snapshotUrl?'shared-snapshot':'home-content'}">
<h1>${escape(heading)}</h1>${content}</main></body></html>`;
  return new Response(request.method==='HEAD'?null:body,{status,headers:{...headers,
    'Content-Type':'text/html; charset=utf-8',
    'Content-Security-Policy':"default-src 'none'; img-src 'self' data:; style-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"}});
}

const actions = new Set(['list','create','publish','unpublish','invite','resend','cancel','decide','update','remove']);
async function api(request, directory, user, credential) {
  if (request.method !== 'POST') return answer({error:'Use POST.'},405);
  if (!user) return answer({error:'Sign in to share this project.'},403);
  let input;
  try { input = await readJsonRequest(request, 820000); }
  catch (error) { return answer({error:'Invalid sharing request.'},error.status || 400); }
  if (!actions.has(input?.action) || typeof input.projectId!=='string') return answer({error:'Choose a sharing action.'},400);
  const {action,...args} = input;
  if (action==='publish' && (typeof args.image!=='string' || args.image.length>800000 ||
      !args.image.startsWith('data:image/jpeg;base64,/9j/'))) return answer({error:'Choose a smaller JPEG image.'},400);
  if (['update','remove','cancel'].includes(action))
    return answer(await directory.changeProjectMember(user.subject,action,args,credential));
  const result = await directory.sharing(user.subject,action,args,credential);
  if (action==='list' && result.project && !result.verified)
    result.verifyUrl = signInPath(homePath(result.project));
  return answer(result);
}

function viewerLink(origin, {project,view,role}, requestId) {
  const url = new URL(homePath(project,view.revisionId),origin);
  url.searchParams.set('scope',view.scope);
  if (view.view==='plan') url.searchParams.set('view','plan');
  if (role==='owner' && validId.test(requestId)) url.searchParams.set('request',requestId);
  // Only members receive the destination. Keep the camera and sheet coordinates
  // in the fragment so they never enter request logs.
  if (view.walkthrough) {
    const {position,target,zoom} = view.pose;
    url.hash = new URLSearchParams({walkthrough:JSON.stringify([...position,...target,zoom])});
  } else if (view.pose || view.sheet) url.hash = new URLSearchParams({saved:JSON.stringify(view)});
  return url.pathname + url.search + url.hash;
}

async function openLink(request, url, directory, user, credential) {
  const [, ,shareId,resource,...extra] = url.pathname.split('/');
  const imageRequest = resource==='view.jpg';
  const unavailable = () => page(request,'View unavailable','<p>Ask the sender for a new link.</p>',404);
  if (!validId.test(shareId) || extra.length || (resource!==undefined && !imageRequest)) return unavailable();
  const subject = user?.subject ?? null;
  const path = url.pathname + url.search;
  const login = escape(signInPath(path));
  const result = await directory.sharing(subject,'resolve',{shareId},credential);
  if (result.error || imageRequest && result.role!=='public') return unavailable();
  if (result.role==='public') {
    if (!result.image) return unavailable();
    if (imageRequest) {
      const bytes = request.method==='HEAD' ? null : Uint8Array.from(atob(result.image.split(',')[1]),c=>c.charCodeAt(0));
      return new Response(bytes,{headers:{...headers,'Content-Type':'image/jpeg','Content-Security-Policy':"default-src 'none'; sandbox"}});
    }
    const imageUrl = url.origin+'/s/'+shareId+'/view.jpg';
    return page(request,'Shared view',`<img alt="Saved project view" src="${escape(imageUrl)}">`,200,imageUrl);
  }
  if (result.view && result.project && subject) return redirect(viewerLink(url.origin,result,url.searchParams.get('request')));
  if (subject && !result.emailEnabled && !['pending','declined','invited'].includes(result.access))
    return page(request,'Private view','<p>Access requests are unavailable. Ask the owner for an invitation.</p>');
  if (!subject || !result.verified) return page(request,'Private view',
    `<p>Sign in with your invited Google account to open this view or request access.</p>
<a class="home-primary" href="${login}">Continue with Google</a>`);
  if (result.access==='pending') return page(request,'Request pending','<p>We’ll email you when the owner decides.</p>');
  if (result.access==='declined') return page(request,'Request declined','<p>Contact the project owner if you need access.</p>');
  const invited = result.access==='invited';
  if (!invited && result.access!=='restricted') return unavailable();
  const action = invited ? 'accept' : 'request';
  if (request.method==='POST') {
    const body = request.headers.get('Content-Type')?.split(';')[0]==='application/x-www-form-urlencoded' &&
      await readOAuthBody(request);
    const fields = body && new URLSearchParams(await body.text());
    if (!fields || fields.get('action')!==action || fields.getAll('action').length!==1)
      return page(request,'View unavailable','<p>Reload this link and try again.</p>',400);
    const response = await directory.sharing(subject,action,{shareId,note:fields.get('note') ?? ''},credential);
    if (response.error) return page(request,'Couldn’t complete the request',`<p role="alert">${escape(response.error)}</p>
<a class="home-primary" href="${escape(url.pathname)}">Back</a>`,response.status || 400);
    return redirect(url.pathname);
  }
  const heading = invited?'Accept invitation':'Request access';
  return page(request,heading,`<p>${invited?'Accept to join this project with '+(result.invitationRole==='contributor'?'edit':'view')+' access and open the saved view.':
    'The owner will receive your verified email address and your note.'}</p>
<form method="post" action="${escape(url.pathname)}">
${invited?'':'<label>Note to the owner (optional)<textarea name="note" rows="4" maxlength="500"></textarea></label>'}
<button class="home-primary" name="action" value="${action}">${heading}</button></form>
<a class="home-secondary" href="${login}">Use another account</a>`);
}

export async function routeSharing(request, directory) {
  const url = new URL(request.url);
  if (request.method==='POST' && request.headers.get('Origin')!==url.origin)
    return answer({error:'Open this link on its original site.'},403);
  if (!['GET','HEAD','POST'].includes(request.method)) return answer({error:'Unsupported method.'},405);
  const json = url.pathname==='/api/sharing';
  try {
    const digest = await accountSessionDigest(request);
    const user = digest && await directory.getAccountSession(digest);
    const credential = user ? digest : undefined;
    return json ? await api(request,directory,user,credential) : await openLink(request,url,directory,user,credential);
  } catch {
    return json ? answer({error:'Sharing is unavailable. Try again later.'},503) :
      page(request,'View unavailable','<p>Try again later.</p>',503);
  }
}

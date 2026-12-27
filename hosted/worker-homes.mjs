import {routeSharing} from './worker-sharing.mjs';
import {recordViewerPerformance} from './worker-performance.mjs';
import {serveWorkspaceAsset} from './worker-workspace.mjs';
import {fetchAccountPage} from './worker-account-page.mjs';
import {accountDeletionPage} from './account-deletion-page.mjs';
import {projectMembersPath, projectMembersRoute, routeProjectMembers} from './worker-project-members.mjs';
import {reviewerHomePage} from './reviewer-page.mjs';
import {onboardingPage,designRequestsPage} from './browser-page.mjs';
import {landingPage, publicResource, isLandingVisit} from './public-site.mjs';
import {connectorPath, homePath, projectIssuerPath, signInPath} from '../shared/project-links.mjs';
import {REVIEW_NAME_MAX_LENGTH} from '../shared/collaboration-protocol.mjs';
import {isAccountIcon} from '../shared/account-icons.mjs';
import {canEditProject, canManageProjectMembers, projectMemberRole} from '../shared/project-members.mjs';
import {accountSessionDigest, legacyEditorSessionDigest} from '../server/account-google.mjs';
import {missing, privateHeaders} from './worker-storage.mjs';
import {readJsonRequest} from '../server/project-api.mjs';
import {canCopyMallorn, createAccountHome} from './worker-mallorn.mjs';

export function legacyDirectory(env) {
  return env.SESSION_DIRECTORY.get(env.SESSION_DIRECTORY.idFromName(env.SESSION_OBJECT));
}

async function account(request, env, directory) {
  if (directory) {
    const hash = await accountSessionDigest(request);
    const current = hash && await directory.getAccountSession(hash);
    if (current) return current;
  }
  if (!env.SESSION_DIRECTORY) return null;
  const legacy = await legacyEditorSessionDigest(request);
  const editor = legacy && await legacyDirectory(env).getEditorSession(legacy, null);
  return editor ? {...editor, legacyEditor:true} : null;
}

export async function loadAccountProfile(directory, current) {
  if (!current.legacyEditor) return {displayName:current.displayName, icon:current.icon};
  if (!directory) return {};
  try { return await directory.accountProfile(current.subject); }
  catch {
    // The directory can be upgraded independently of the app.
    try { return {displayName:await directory.accountDisplayName(current.subject)}; }
    catch { return {}; }
  }
}

const redirect = location => new Response(null, {status:302, headers:{...privateHeaders, Location:location}});
const answer = (value, status = 200) => Response.json(value, {status, headers:privateHeaders});
const canRead = request => ['GET','HEAD'].includes(request.method);
const unavailable = () => answer({error:'Project unavailable.'}, 404);

// Recheck the authority at the point of mutation, even if the account
// was removed while the request body was in flight.
const writeCredential = (request, env, user) => user.legacyEditor
  ? {legacyProjectId:env.PROJECT_ID} : accountSessionDigest(request);

async function changeAccountProfile(request, env, directory, user) {
  if (request.method !== 'POST') return new Response(null, {status:405, headers:{...privateHeaders, Allow:'POST'}});
  const signIn = () => answer({error:'Sign in to save your profile.'}, 403);
  if (!user?.subject || request.headers.get('Origin') !== new URL(request.url).origin)
    return signIn();
  let input;
  try { input = await readJsonRequest(request, 4096); }
  catch (error) { return answer({error:'Invalid account profile.'}, error.status || 400); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return answer({error:'Invalid account profile.'}, 400);
  const hasName = Object.hasOwn(input,'displayName'), hasIcon = Object.hasOwn(input,'icon');
  if (!hasName && !hasIcon) return answer({error:'Invalid account profile.'}, 400);
  const {displayName:value, icon} = input;
  let displayName;
  if (hasName) {
    displayName = typeof value === 'string' ? value.trim() : null;
    if (displayName === null || displayName.length > REVIEW_NAME_MAX_LENGTH || /[\x00-\x1f\x7f-\x9f]/.test(value))
      return answer({error:`Enter a display name of up to ${REVIEW_NAME_MAX_LENGTH} characters without line breaks or control characters.`}, 400);
  }
  if (hasIcon && icon !== '' && !isAccountIcon(icon)) return answer({error:'Choose an available profile icon.'}, 400);
  try {
    const credential = await writeCredential(request, env, user);
    if (hasIcon) {
      const profile = await directory.setAccountProfile(user.subject, {displayName, icon}, credential);
      return profile === false ? signIn() : answer(profile);
    }
    if (await directory.setAccountDisplayName(user.subject, displayName, credential) === false)
      return signIn();
  } catch {
    return answer({error:hasIcon ? 'Could not save your profile icon. Try again.' : 'Could not save your display name. Try again.'}, 503);
  }
  return answer({displayName});
}

export function projectStorage(env, id) {
  const namespace = id === env.PROJECT_ID ? env.PROJECTS : env.HOME_PROJECTS ?? env.PROJECTS;
  return {namespace, coordinator:namespace.get(namespace.idFromName(id))};
}

async function designRequests(request,env,directory,current) {
  const url=new URL(request.url);
  const id=url.searchParams.get('projectId');
  if (url.searchParams.getAll('projectId').length!==1 || !env.DESIGN_REQUEST_PROJECTS.includes(id)) return unavailable();
  if (current?.legacyEditor && !await directory.membership(current.subject,env.PROJECT_ID))
    return canRead(request) ? redirect(signInPath(url.pathname+url.search)) : answer({error:'Sign in to continue.'},403);
  const project=await directory.projectById(id);
  if (!project) return unavailable();
  const {coordinator}=projectStorage(env,id);
  const subject=current?.subject;
  const membership=subject && await directory.membership(subject,id);
  const identity={subject,member:canEditProject(membership?.role)};
  if (canRead(request)) {
    const result=await coordinator.productionDesignRequest('get_public_design',{projectId:id},identity);
    if (result.status!==200 || (!result.value.publicationId && !subject)) return unavailable();
    return designRequestsPage(request,{projectId:id,owner:result.owner,signedIn:Boolean(subject),
      homeUrl:membership || project.publicBranches?.length ? homePath(project) : undefined,
      signInUrl:signInPath(url.pathname+url.search)});
  }
  if (request.method!=='POST') return answer({error:'Use POST.'},405);
  if (request.headers.get('Origin')!==url.origin) return answer({error:'Open the design on its own site.'},403);
  let input;
  try { input=await readJsonRequest(request,256*1024); }
  catch (error) { return answer({error:'Invalid proposal.'},error.status||400); }
  if (typeof input?.name!=='string' || !input.args || typeof input.args!=='object' || Array.isArray(input.args))
    return answer({error:'Supply a design action and arguments.'},400);
  const result=await coordinator.productionDesignRequest(input.name,{...input.args,projectId:id},identity);
  return result.error ? answer({error:result.error.message,code:result.error.code,details:result.error.details},result.status) : answer(result.value);
}

// Only a browser request is a useful fallback for the home's location. A
// remote assistant's network would instead locate its own server.
// https://developers.cloudflare.com/workers/runtime-apis/request/#incomingrequestcfproperties
function browserRegion(cf) {
  switch (cf?.continent) {
    case 'NA':
    case 'EU': {
      // Split the two continents with east/west hints approximately. Never
      // forward the coordinate or guess a coast from missing data.
      if (typeof cf.longitude !== 'string' || !cf.longitude.trim()) return;
      const longitude = Number(cf.longitude);
      if (!Number.isFinite(longitude) || Math.abs(longitude) > 180) return;
      if (cf.continent === 'EU') return longitude < 16 ? 'weur' : 'eeur';
      return longitude < -100 || longitude > 170 ? 'wnam' : 'enam';
    }
    case 'AS':
      if (['JP','KR','TW'].includes(cf.country)) return 'apac-ne';
      if (['BN','ID','KH','LA','MM','MY','PH','SG','TH','TL','VN'].includes(cf.country)) return 'apac-se';
      if (['AE','BH','IL','IQ','IR','JO','KW','LB','OM','PS','QA','SA','SY','TR','YE'].includes(cf.country)) return 'me';
      return 'apac';
    case 'SA': return 'sam';
    case 'OC': return 'oc';
    case 'AF': return 'afr';
  }
}

async function changeHome(request, env, directory, user) {
  const {origin, pathname} = new URL(request.url);
  if (request.method !== 'POST') return answer({error:'Use POST.'}, 405);
  if (!user || request.headers.get('Origin') !== origin) return answer({error:'Sign in to continue.'}, 403);
  let input;
  try { input = await readJsonRequest(request, 4096); }
  catch (error) { return answer({error:'Invalid project request.'}, error.status || 400); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return answer({error:'Invalid project request.'}, 400);
  if (pathname === '/api/homes/retry') {
    if (typeof input.id !== 'string' || typeof input.revisionId !== 'string' || !input.revisionId) return unavailable();
    const access = await directory.membership(user.subject, input.id);
    if (!access) return unavailable();
    if (!canEditProject(access.role)) return answer({error:'Only an owner, admin or contributor can retry this preview.'}, 403);
    const project = await directory.projectById(input.id);
    if (!project) return unavailable();
    const {coordinator} = projectStorage(env, project.id);
    try {
      const result = await coordinator.retryFirstModel(input.revisionId);
      if (result.state === 'unavailable' || result.revisionId !== input.revisionId) return unavailable();
      return answer({url:homePath(project, input.revisionId)});
    } catch {
      return answer({error:'Could not retry this preview. Check its status and try again.'}, 503);
    }
  }
  const regional = pathname === '/api/homes/regional';
  const creating = regional || pathname === '/api/homes';
  if (creating && env.ALLOW_CREATION !== true) return unavailable();
  if (!creating && (pathname !== '/api/homes/select' || typeof input.id !== 'string')) return unavailable();
  const credential = await writeCredential(request, env, user);
  const result = creating
    ? await createAccountHome(env, directory, user.subject, input, credential, {
        regional, automaticRegion:regional && input.region === undefined ? browserRegion(request.cf) : undefined,
      })
    : await directory.changeHome(user.subject, 'select', input, credential);
  if (result.error) return answer({error:result.error, suggestion:result.suggestion}, result.status);
  return answer({url:homePath(result.project)});
}

export function modelPage(request, context, state, revisionId, role) {
  const {project, homes, canCreate, mcpPath, signOutUrl, displayName, icon} = context;
  return onboardingPage(request, {state, revisionId, homes, canCreate, signOutUrl, displayName, icon, title:project.name, projectId:project.id,
    canEdit:canEditProject(role ?? 'editor'), membersUrl:canManageProjectMembers(role) ? projectMembersPath(project.id) : undefined,
    projectUrl:new URL(homePath(project), request.url).href, mcpUrl:new URL(mcpPath, request.url).href});
}

const archiveSelectors = [
  'branch','projectBranch','designBranch','revision','version','projectRevision','designVersion',
  'checkpoint','projectCheckpoint','designCheckpoint','room','scope','view','option','floor','assembly',
  'cutaway','condition','compare','drawings','sheetLayout','previews','compareCamera','fallback',
];

function scopedConnectorRoute(path, id) {
  const resource = connectorPath(id), issuer = projectIssuerPath(id);
  return path === resource || path === '/.well-known/oauth-protected-resource'+resource ||
    path === '/.well-known/oauth-protected-resource'+issuer ||
    path === '/.well-known/oauth-authorization-server'+issuer || path.startsWith(issuer+'/');
}

// Claude Code starts logout discovery at the issuer URL. A 404 makes it
// fall back to the legacy root issuer, which cannot revoke directory grants.
// This document is for discovery only. Keep the actual MCP audiences intact.
// https://www.rfc-editor.org/rfc/rfc9728.html#section-3.3
async function issuerMetadata(request, directory, origin, path, projectId) {
  if (projectId) {
    // An archived project's issuer still supports logout. Let the directory
    // decide whether this issuer exists without fetching the home itself.
    const metadata = new Request(origin+'/.well-known/oauth-authorization-server'+path, {method:'HEAD'});
    if (!(await directory.fetch(metadata)).ok) return missing();
  }
  if (!canRead(request)) return new Response(null, {status:405, headers:{Allow:'GET, HEAD'}});
  const issuer = origin + path;
  const body = JSON.stringify({resource:issuer, authorization_servers:[issuer]});
  return new Response(request.method === 'HEAD' ? null : body, {
    headers:{'Content-Type':'application/json', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff'},
  });
}

// A request either ends at an account route or acquires exactly one project.
// Only bare-root navigation reads the preference. All unscoped legacy APIs
// and bookmarks belong to the original deployment, even after switching.
export async function resolveHome(request, env, {assets, fetchLegacy}) {
  const url = new URL(request.url);
  const {pathname, search, searchParams} = url;
  const originalId = env.PROJECT_ID;
  const legacyConnector = env.ORIGINAL_CONNECTOR === 'legacy';
  const directory = env.HOME_DIRECTORY?.get(env.HOME_DIRECTORY.idFromName(env.HOME_OBJECT));
  let session, membership;
  const user = () => session ??= account(request, env, directory);
  const signInUrl = signInPath(pathname + search);
  const legacySignOut = env.IDENTITY_ORIGIN ? url.origin === env.IDENTITY_ORIGIN : Boolean(fetchLegacy);
  function signOutPath(current) {
    if (!current) return undefined;
    if (!current.legacyEditor) return '/auth/sign-out';
    return legacySignOut ? '/api/editor/sign-out' : undefined;
  }
  async function accountOptions(current) {
    const signOutUrl = signOutPath(current);
    if (!signOutUrl || !directory) return {signOutUrl};
    return {signOutUrl, ...await loadAccountProfile(directory,current)};
  }
  const missingPage = async () => {
    const current = await user();
    return onboardingPage(request, {state:'missing', signInUrl:current ? undefined : signInUrl, ...await accountOptions(current)});
  };
  const canCreate = env.ALLOW_CREATION === true;
  let project = {id:originalId, name:env.PROJECT_TITLE || originalId};
  const root = pathname === '/' || pathname === '/index.html';
  let viewerPage = root;
  if (directory) {
    const publicSite = env.REDIRECT_HOME === true;
    const landing = publicSite && root && isLandingVisit(searchParams);
    if (publicSite && (url.origin === env.IDENTITY_ORIGIN ||
        (url.protocol === 'http:' && 'https://' + url.host === env.IDENTITY_ORIGIN))) {
      const resource = publicResource(request, url, landing, env);
      if (resource) return resource;
    }
    if (url.origin !== env.IDENTITY_ORIGIN) return missing();
    if (pathname === '/api/sharing' || pathname.startsWith('/s/')) return routeSharing(request,directory);
    if (pathname === '/api/viewer-performance') return recordViewerPerformance(request, url, user);
    if (pathname === projectMembersRoute) {
      const current = await user();
      return routeProjectMembers(request, directory, current, () => writeCredential(request, env, current));
    }
    if (pathname === '/auth/reviewer/home') return reviewerHomePage(request, env, directory);
    if (pathname === '/auth/delete-account')
      return accountDeletionPage(request, directory, {
        contact:env.PUBLIC_POLICIES?.approved === true ? env.PUBLIC_POLICIES.contact : undefined,
        legacyProjectId:legacyConnector ? originalId : undefined,
      });
    if (pathname === '/api/account/profile') return changeAccountProfile(request, env, directory, await user());
    if (pathname==='/design-requests' && searchParams.has('projectId') && env.DESIGN_REQUEST_PROJECTS?.length)
      return designRequests(request,env,directory,await user());
    if (legacyConnector && scopedConnectorRoute(pathname, originalId)) return missing();
    const probe = /^\/\.well-known\/oauth-protected-resource(\/oauth\/(?:account|projects\/([\w-]{1,128})))$/.exec(pathname);
    if (probe) return issuerMetadata(request, directory, url.origin, probe[1], probe[2]);
    if (/^\/(?:auth\/|oauth\/projects\/|\.well-known\/oauth-(?:protected-resource\/api\/projects\/|authorization-server\/oauth\/projects\/))/.test(pathname))
      return fetchAccountPage(directory, request, pathname);
    if (pathname === '/api/homes' || pathname.startsWith('/api/homes/'))
      return changeHome(request, env, directory, await user());
    if (pathname === '/new' || landing) {
      if (!canRead(request)) return new Response(null, {status:405, headers:{Allow:'GET, HEAD'}});
      let copyLayout;
      if (pathname === '/new' && (searchParams.has('template') || searchParams.has('layout'))) {
        copyLayout = searchParams.get('layout') ?? 'fireside';
        if (!canCopyMallorn(env) || searchParams.get('template') !== 'mallorn-house' ||
            searchParams.getAll('template').length !== 1 || searchParams.getAll('layout').length > 1 ||
            !['fireside','table-for-eight'].includes(copyLayout)) return missing();
      }
      const current = await user();
      if (!current) {
        // A first login may claim a home. Resolve that membership before showing the creation form.
        if (landing) return landingPage(request,env.PUBLIC_POLICIES);
        const afterLogin = copyLayout ? signInPath('/new?template=mallorn-house&layout='+copyLayout)
          : publicSite ? signInPath('/') : signInUrl;
        return onboardingPage(request, {state:'sign-in', signInUrl:afterLogin, copyLayout});
      }
      if (legacyConnector && current.legacyEditor && !await directory.membership(current.subject,originalId))
        return redirect(signInUrl);
      if (root) {
        const preferred = await directory.defaultHome(current.subject);
        if (preferred) return redirect(homePath(preferred));
        if (legacyConnector && current.legacyEditor) return redirect(signInPath('/'));
      }
      if (!canCreate) return root ? onboardingPage(request, {state:'no-homes', signInUrl, ...await accountOptions(current)}) : redirect('/');
      let pending;
      if (copyLayout) {
        try {
          pending = await directory.pendingMallorn(current.subject, copyLayout, await writeCredential(request, env, current));
        } catch {
          return onboardingPage(request, {state:'copy-unavailable', ...await accountOptions(current)});
        }
      }
      // An older directory returns just the array and ignores new fields.
      const list = await directory.homes(current.subject, {forCreation:true,
        credential:copyLayout ? undefined : await writeCredential(request, env, current)});
      return onboardingPage(request, {state:'create', canCreate, copyLayout, pending, ...await accountOptions(current),
        pendingHomes:list.pendingHomes, morePending:list.morePending,
        homes:Array.isArray(list) ? list : list.homes, supportsHomeRegion:list.supportsHomeRegion === true});
    }
    // Workspace bundles are application code shared by all authenticated homes.
    if (pathname.startsWith('/app/workspace/')) return serveWorkspaceAsset(request, user, assets);
    const api = /^\/api\/(?:projects|public)\/([\w-]+)(?:\/|$)/.exec(pathname);
    const workspace = ['/design','/design.html'].includes(pathname) || pathname.startsWith('/read-only/');
    const staticFile = /^\/[A-Za-z0-9_.-]+\.[A-Za-z0-9]+$/.test(pathname);
    const slug = !root && !workspace && !staticFile && /^\/([^/]+)\/?$/.exec(pathname)?.[1];
    viewerPage = root || Boolean(slug);
    const queryId = searchParams.get('projectId');
    const id = api?.[1] ?? ((root || workspace) ? queryId : null) ?? originalId;
    if (viewerPage) user().catch(() => {});
    // Keep the separate, later membership checks for evidence, sockets and writes.
    // Scoped MCP always authenticates its bearer token independently of cookies.
    const readApi = pathname.startsWith('/api/projects/'+id+'/') &&
      !pathname.startsWith('/api/projects/'+id+'/review/') && pathname !== '/api/projects/'+id+'/mcp';
    const sessionDigest = canRead(request) && !request.headers.has('Upgrade') &&
      (readApi || pathname.startsWith('/api/review-model/')) && await accountSessionDigest(request);
    const includePlacement = viewerPage || pathname === '/api/projects/'+id+'/presence' ||
      pathname === '/api/projects/'+id+'/review-layout/save';
    const options = includePlacement || sessionDigest
      ? {...(includePlacement && {includePlacement}), ...(sessionDigest && {sessionDigest})} : undefined;
    project = slug ? await directory.projectBySlug(slug,options) : await directory.projectById(id,options);
    // Older directories ignore the optional digest. Legacy editor sessions
    // also use the ordinary account and membership path below.
    if (sessionDigest && project && Object.hasOwn(project,'member')) {
      const {member,...details} = project;
      membership = Promise.resolve(member && {...member, role:projectMemberRole(member.role)});
      project = details;
    }
    if (!project || (queryId !== null && project.id !== queryId) || searchParams.getAll('projectId').length > 1)
      return viewerPage || workspace ? missingPage() : missing();
  }

  async function directoryMember() {
    const current = await user();
    if (!current) return null;
    if (!directory) return {...current, role:'editor'};
    const access = await directory.membership(current.subject, project.id);
    return access ? {...current, role:projectMemberRole(access.role)} : null;
  }
  const member = () => membership ??= directoryMember();
  const original = project.id === originalId;
  // A previously invited editor may first arrive via the original editor sign-in.
  // Let Google prove their email for the new directory before opening the original home.
  if (directory && legacyConnector && original && (viewerPage || ['/design','/design.html'].includes(pathname)) &&
      (await user())?.legacyEditor && !await member()) return redirect(signInUrl);
  const {namespace, coordinator} = projectStorage(env, project.id);
  function fetchOriginal() {
    if (!directory || !viewerPage || root) return fetchLegacy(request);
    const legacy = new URL('/', url);
    legacy.search = search;
    return fetchLegacy(new Request(legacy, request));
  }
  function fetchPublicArchive() {
    const target = new URL('/', url);
    for (const key of archiveSelectors) {
      if (searchParams.has(key)) target.searchParams.set(key, searchParams.get(key));
    }
    return fetchLegacy(new Request(target, {method:request.method}));
  }
  const context = {project, namespace, coordinator, member, directory, viewerPage, missingPage, canCreate, original,
    storage:{PROJECT_ID:project.id, PROJECT_ASSETS:env.PROJECT_ASSETS, SOURCE_OUTPUTS:env.SOURCE_OUTPUTS},
    mcpPath:'/mcp',
    compatibility:original && fetchLegacy ? fetchOriginal : undefined,
    publicCompatibility:original && fetchLegacy ? fetchPublicArchive : undefined};

  if (viewerPage) {
    const current = await user();
    // The page also needs the member's role. Look it up alongside the project list.
    if (directory && current) member().catch(() => {});
    if (directory) context.homes = current ? await directory.homes(current.subject) : null;
    Object.assign(context, await accountOptions(current));
  }
  return context;
}

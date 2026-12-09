import {onboardingPage} from './browser-page.mjs';
import {connectorPath, homePath, signInPath} from '../shared/project-links.mjs';
import {accountSessionDigest} from '../server/account-google.mjs';
import {missing, privateHeaders} from './worker-storage.mjs';
import {readJsonRequest} from '../server/project-api.mjs';

export function legacyDirectory(env) {
  return env.SESSION_DIRECTORY.get(env.SESSION_DIRECTORY.idFromName(env.SESSION_OBJECT));
}

async function account(request, env, directory) {
  const hash = await accountSessionDigest(request);
  if (!hash) return null;
  const current = await directory?.getAccountSession(hash);
  if (current) return current;
  return env.SESSION_DIRECTORY ? legacyDirectory(env).getEditorSession(hash, null) : null;
}

const redirect = location => new Response(null, {status:302, headers:{...privateHeaders, Location:location}});
const answer = (value, status = 200) => Response.json(value, {status, headers:privateHeaders});
const canRead = request => ['GET','HEAD'].includes(request.method);
const unavailable = () => answer({error:'Project unavailable.'}, 404);

async function changeHome(request, env, directory, user) {
  const {origin, pathname} = new URL(request.url);
  if (request.method !== 'POST') return answer({error:'Use POST.'}, 405);
  if (!user || request.headers.get('Origin') !== origin) return answer({error:'Sign in to continue.'}, 403);
  let input;
  try { input = await readJsonRequest(request, 4096); }
  catch (error) { return answer({error:'Invalid project request.'}, error.status || 400); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return answer({error:'Invalid project request.'}, 400);
  if (pathname === '/api/homes/retry') {
    if (typeof input.id !== 'string' || typeof input.revisionId !== 'string' || !input.revisionId ||
        !await directory.membership(user.subject, input.id)) return unavailable();
    const project = await directory.projectById(input.id);
    if (!project) return unavailable();
    const coordinator = env.PROJECTS.get(env.PROJECTS.idFromName(project.id));
    try {
      const result = await coordinator.retryFirstModel(input.revisionId);
      if (result.state === 'unavailable' || result.revisionId !== input.revisionId) return unavailable();
      return answer({url:homePath(project, input.revisionId)});
    } catch {
      return answer({error:'Could not retry this preview. Check its status and try again.'}, 503);
    }
  }
  const creating = pathname === '/api/homes';
  if (creating && env.ALLOW_CREATION !== true) return unavailable();
  if (!creating && (pathname !== '/api/homes/select' || typeof input.id !== 'string')) return unavailable();
  const result = await directory.changeHome(user.subject, creating ? 'create' : 'select', input);
  if (result.error) return answer({error:result.error, suggestion:result.suggestion}, result.status);
  return answer({url:homePath(result.project)});
}

export function modelPage(request, context, state, revisionId) {
  const {project, homes, canCreate} = context;
  return onboardingPage(request, {state, revisionId, homes, canCreate, title:project.name, projectId:project.id,
    projectUrl:new URL(homePath(project), request.url).href, mcpUrl:new URL(connectorPath(project.id), request.url).href});
}

// A request either ends at an account route or acquires exactly one project.
// Only bare-root navigation reads the preference. All unscoped legacy APIs
// and bookmarks belong to the original deployment, even after switching.
export async function resolveHome(request, env) {
  const url = new URL(request.url);
  const {pathname, search, searchParams} = url;
  const originalId = env.PROJECT_ID;
  const directory = env.HOME_DIRECTORY?.get(env.HOME_DIRECTORY.idFromName(env.HOME_OBJECT));
  let session;
  const user = () => session ??= account(request, env, directory);
  const signInUrl = signInPath(pathname + search);
  const missingPage = async () => onboardingPage(request, {state:'missing', signInUrl:await user() ? undefined : signInUrl});
  const canCreate = env.ALLOW_CREATION === true;
  let project = {id:originalId, name:env.PROJECT_TITLE || originalId};
  const root = pathname === '/' || pathname === '/index.html';
  let viewerPage = root;
  if (directory) {
    if (url.origin !== env.IDENTITY_ORIGIN) return missing();
    if (/^\/(?:auth\/|oauth\/projects\/|\.well-known\/oauth-(?:protected-resource\/api\/projects\/|authorization-server\/oauth\/projects\/))/.test(pathname))
      return directory.fetch(request);
    if (pathname === '/api/homes' || pathname.startsWith('/api/homes/'))
      return changeHome(request, env, directory, await user());
    if (pathname === '/new' || (root && !search && env.REDIRECT_HOME === true)) {
      if (!canRead(request)) return new Response(null, {status:405, headers:{Allow:'GET, HEAD'}});
      const current = await user();
      if (!current) return onboardingPage(request, {state:'sign-in', signInUrl});
      if (root) {
        const preferred = await directory.defaultHome(current.subject);
        if (preferred) return redirect(homePath(preferred));
      }
      if (!canCreate) return root ? onboardingPage(request, {state:'no-homes', signInUrl}) : redirect('/');
      return onboardingPage(request, {state:'create', canCreate, homes:await directory.homes(current.subject)});
    }
    // Workspace bundles are application code shared by all authenticated homes.
    if (pathname.startsWith('/app/workspace/')) {
      if (!canRead(request) || !/^\/app\/workspace\/bundle\/[A-Za-z0-9_.-]+\.(?:js|css)$/.test(pathname)) return missing();
      if (!await user()) return new Response(null, {status:403, headers:privateHeaders});
      return env.APP_ASSETS.fetch(request);
    }
    const api = /^\/api\/(?:projects|public)\/([\w-]+)(?:\/|$)/.exec(pathname);
    const workspace = ['/design','/design.html'].includes(pathname) || pathname.startsWith('/read-only/');
    const slug = !root && !workspace && /^\/([^/]+)\/?$/.exec(pathname)?.[1];
    viewerPage = root || Boolean(slug);
    const queryId = searchParams.get('projectId');
    const id = api?.[1] ?? ((root || workspace) ? queryId : null) ?? originalId;
    project = slug ? await directory.projectBySlug(slug) : await directory.projectById(id);
    if (!project || (queryId !== null && project.id !== queryId) || searchParams.getAll('projectId').length > 1)
      return viewerPage || workspace ? missingPage() : missing();
  }

  async function directoryMember() {
    const current = await user();
    if (!current || !directory) return current;
    return await directory.membership(current.subject, project.id) ? current : null;
  }
  let membership;
  const member = () => membership ??= directoryMember();
  const original = project.id === originalId;
  const coordinator = env.PROJECTS.get(env.PROJECTS.idFromName(project.id));
  const context = {project, coordinator, member, directory, viewerPage, missingPage, canCreate, original,
    storage:{PROJECT_ID:project.id, PROJECT_ASSETS:env.PROJECT_ASSETS, SOURCE_OUTPUTS:env.SOURCE_OUTPUTS},
    compatibility() {
      if (!original || !env.COMPATIBILITY) return missing();
      if (!directory || !viewerPage || root) return env.COMPATIBILITY.fetch(request);
      const legacy = new URL('/', url);
      legacy.search = search;
      return env.COMPATIBILITY.fetch(new Request(legacy, request));
    }};

  if (directory && viewerPage) {
    const current = await user();
    context.homes = current ? await directory.homes(current.subject) : null;
  }
  return context;
}

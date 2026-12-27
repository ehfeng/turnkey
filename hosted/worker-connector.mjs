import {handlePublicApi} from '../server/public-api.mjs';
import {hostedAccountService, serveAccountMcp} from './worker-account-mcp.mjs';
import {fetchAccountPage} from './worker-account-page.mjs';
import {readOAuthBody} from '../server/oauth-body.mjs';
import {missing} from './worker-storage.mjs';

const metadata = '/.well-known/oauth-protected-resource';

// Directory hosts give /mcp its own account issuer. Fixed hosts keep the
// original single-project authority and its existing grants.
export async function routeConnector(request, url, env, dispatch, ctx, homeToolGroup) {
  const {origin, pathname} = url;
  if (env.HOME_DIRECTORY) {
    if (origin !== env.IDENTITY_ORIGIN) return missing();
    const directory = env.HOME_DIRECTORY.get(env.HOME_DIRECTORY.idFromName(env.HOME_OBJECT));
    if (pathname.startsWith('/api/v1/')) {
      return handlePublicApi(request, hostedAccountService(request, env, directory, undefined, homeToolGroup));
    }
    if (pathname === '/mcp') {
      // Honor existing browser bookmarks for a home once named mcp.
      if (request.method === 'GET' && request.headers.get('Sec-Fetch-Mode') === 'navigate' &&
          await directory.projectBySlug('mcp')) return dispatch(request);
      if (url.searchParams.has('projectId') || request.headers.has('Upgrade')) return missing();
      return serveAccountMcp(request, env, directory, undefined, ctx, homeToolGroup);
    }
    if (pathname === metadata+'/mcp' || pathname === '/.well-known/oauth-authorization-server/oauth/account' ||
        pathname.startsWith('/oauth/account/')) return fetchAccountPage(directory, request, pathname);
    return dispatch(request);
  }
  const target = '/api/mcp';
  const endpoints = '/oauth';
  const discovery = pathname === metadata+'/mcp';
  const authorize = pathname === endpoints+'/authorize';
  if (pathname !== '/mcp' && !discovery && !authorize && pathname !== endpoints+'/token')
    return dispatch(request);
  if (origin !== env.IDENTITY_ORIGIN || !env.SESSION_DIRECTORY) return missing();
  if (pathname === '/mcp' || discovery) {
    url.pathname = discovery ? metadata+target : target;
    const response = await dispatch(new Request(url, request));
    if (discovery && request.method === 'GET' && response.status === 200) {
      const doc = await response.json();
      if (doc.resource !== origin+target) return missing();
      const headers = new Headers(response.headers);
      headers.delete('Content-Length');
      return Response.json({...doc, resource:origin+'/mcp'}, {headers});
    }
    const challenge = response.headers.get('WWW-Authenticate');
    if (!challenge) return response;
    const result = new Response(response.body, response);
    result.headers.set('WWW-Authenticate', challenge.replace(
      'resource_metadata="'+origin+metadata+target+'"', 'resource_metadata="'+origin+metadata+'/mcp"'));
    return result;
  }

  // Map only one exact resource on the original project's issuer. Leave
  // duplicate fields and foreign targets for the authority to reject.
  const translate = fields => {
    if (fields.getAll('resource').length !== 1 || fields.get('resource') !== origin+'/mcp') return false;
    fields.set('resource', origin+target);
    return true;
  };
  if (authorize && request.method === 'GET' && translate(url.searchParams))
    return dispatch(new Request(url, request));
  if (request.method !== 'POST' || request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded')
    return dispatch(request);

  const body = await readOAuthBody(request);
  if (!body) return Response.json({error:'invalid_request'}, {status:413, headers:{'Cache-Control':'no-store'}});
  const fields = new URLSearchParams(await body.text());
  const headers = new Headers(request.headers);
  headers.delete('Content-Length');
  return dispatch(new Request(url, {method:'POST', headers, body:translate(fields) ? fields : body}));
}

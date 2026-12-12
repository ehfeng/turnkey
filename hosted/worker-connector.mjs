import {readOAuthBody} from '../server/oauth-body.mjs';
import {connectorPath, projectIssuerPath} from '../shared/project-links.mjs';
import {missing} from './worker-storage.mjs';

const metadata = '/.well-known/oauth-protected-resource';

// The pinned identity Worker and existing coordinators key their registrations
// and grants by URL. Give the same resource a shorter public URL without moving
// credentials, changing the issuer or redirecting authenticated POSTs.
export async function routeConnector(request, url, env, dispatch) {
  const {origin, pathname} = url;
  const scoped = env.HOME_DIRECTORY && env.ORIGINAL_CONNECTOR !== 'legacy';
  const target = scoped ? connectorPath(env.PROJECT_ID) : '/api/mcp';
  const endpoints = scoped ? projectIssuerPath(env.PROJECT_ID) : '/oauth';
  const discovery = pathname === metadata+'/mcp';
  const authorize = pathname === endpoints+'/authorize';
  if (pathname !== '/mcp' && !discovery && !authorize && pathname !== endpoints+'/token')
    return dispatch(request);
  if (origin !== env.IDENTITY_ORIGIN || (!scoped && !env.SESSION_DIRECTORY)) return missing();
  // Existing browser bookmarks for a home once named mcp still open its viewer.
  if (pathname === '/mcp' && env.HOME_DIRECTORY && request.method === 'GET' &&
      request.headers.get('Sec-Fetch-Mode') === 'navigate') {
    const directory = env.HOME_DIRECTORY.get(env.HOME_DIRECTORY.idFromName(env.HOME_OBJECT));
    if (await directory.projectBySlug('mcp')) return dispatch(request);
  }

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

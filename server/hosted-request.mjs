import {acceptsRequestOrigin} from './request-origin.mjs';

const google = 'https://accounts.google.com';
const preview = /^\/api\/public\/[\w-]+\/preview\/[a-f0-9]{64}\/(?:scene\.json|viewer\.(?:css|js)|blobs\/[a-f0-9]{64})$/;

const projectDocument = /^\/api\/projects\/[\w-]+\/source-previews\/[a-f0-9]{64}\/index\.html$/;

// A link returned by MCP opens a document. The project service must still
// authenticate its reader. Never extend this to fetches or upgrades.
export function projectNavigation(request) {
  const h = request.headers;
  return request.method === 'GET' && !h.has('Origin') && !h.has('Upgrade') &&
    h.get('Sec-Fetch-Site') === 'cross-site' && h.get('Sec-Fetch-Mode') === 'navigate' &&
    h.get('Sec-Fetch-Dest') === 'document' && projectDocument.test(new URL(request.url).pathname);
}

// A browser may suppress Origin on a GET. A sibling can link to the main
// host's chooser and its login redirect, never issue a decision or an API call.
function page(url, site) {
  const path = url.pathname;
  if (site === null) return false;
  if (site === 'same-site') {
    const chooser = /^\/forks\/[a-z0-9.-]+$/;
    return path === '/' || chooser.test(path) ||
      (path === '/auth/google' && chooser.test(url.searchParams.get('returnTo')));
  }
  if (site === 'cross-site' && /^\/api\/public\/[\w-]+\/preview\/[a-f0-9]{64}\/index\.html$/.test(path)) return true;
  if (/^\/(?:api|app|mcp|\.well-known)(?:\/|$)/.test(path)) return false;
  if (path.startsWith('/oauth/'))
    return site === 'cross-site' && /^\/oauth\/(?:account\/|projects\/[\w-]+\/)?authorize$/.test(path);
  if (path.startsWith('/auth/'))
    return site === 'cross-site' && ['/auth/google','/auth/google/callback','/auth/reviewer',
      '/auth/reviewer/home','/auth/confirm-home-deletion'].includes(path);
  return true;
}

// Apply before account lookup, protocol dispatch, or any compatibility
// fallback. No sibling domain, including a preview host, is an authority.
export function rejectHostedRequest(request, {application=false}={}) {
  if (acceptsRequestOrigin(request)) return null;
  const h = request.headers;
  const site = h.get('Sec-Fetch-Site');
  if (application && !h.has('Upgrade') && (site === 'same-site' || site === 'cross-site' || site === null)) {
    const url = new URL(request.url);
    const {pathname} = url;
    const origin = h.get('Origin');
    const document = h.get('Sec-Fetch-Mode') === 'navigate' && h.get('Sec-Fetch-Dest') === 'document';
    if (projectNavigation(request)) return null;
    if (document && request.method === 'GET' && origin === null && page(url, site)) return null;

    // MCP cards load one code-only script with crossorigin="anonymous" and
    // no-referrer. Hosts may use an opaque sandbox or a distinct app origin.
    if (pathname === '/app/render-page.js' && (request.method === 'GET' || request.method === 'HEAD') &&
        !h.has('Cookie') && !h.has('Authorization') && !h.has('Referer') &&
        (!h.has('Sec-Fetch-Mode') || h.get('Sec-Fetch-Mode') === 'cors') &&
        (!h.has('Sec-Fetch-Dest') || h.get('Sec-Fetch-Dest') === 'script')) return null;

    // The retained editor uses Google's OIDC form_post. A no-referrer
    // document can send an opaque Origin. The authority checks state and nonce.
    if (request.method === 'POST' && pathname === '/api/editor/sign-in' &&
        site !== 'same-site' && (origin === google || (origin === 'null' && site === 'cross-site' && document)) &&
        (!h.has('Referer') || URL.parse(h.get('Referer'))?.origin === google) &&
        h.get('Content-Type')?.split(';')[0].trim().toLowerCase() === 'application/x-www-form-urlencoded')
      return null;

    // Only the published renderer uses a sandbox with an opaque origin.
    // Never exempt its HTML, authoring routes or a credentialed request.
    if (site !== 'same-site' && (origin === 'null' || origin === null) &&
        !h.has('Cookie') && !h.has('Authorization') && !h.has('Referer') &&
        (request.method === 'GET' || request.method === 'HEAD') && preview.test(pathname)) return null;
  }
  return new Response(null, {status:403, headers:{
    'Cache-Control':'private, no-store', 'Cross-Origin-Resource-Policy':'same-origin',
    'Vary':'Origin, Sec-Fetch-Site, Sec-Fetch-Mode, Sec-Fetch-Dest, Referer',
  }});
}

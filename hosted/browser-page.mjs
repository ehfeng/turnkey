const entities = {'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'};
const escape = value => String(value).replace(/[&<>"']/g, character => entities[character]);

// All browser assets and APIs are served through the selected project's host.
function localPath(value, base) {
  const url = new URL(value, base);
  if (url.origin !== base.origin || url.username || url.password || url.hash || url.pathname.startsWith('//'))
    throw Error('Expected a same-origin hosted project URL.');
  return url.pathname + url.search;
}

export function reviewPage(request, {
  projectId, title = projectId, revisionId, branch = 'main', output, reviewDataUrl,
  member = false, editorKey = '', workspaceUrl, signInUrl = '/edit', layoutApi = '/api/review-layout/',
  roomsApi = '/api/rooms', scriptUrl = '/app/house-review.js', styleUrl = '/app/house.css',
}) {
  if (!projectId || !revisionId || !output) throw Error('A project, selected revision, and model output are required.');
  const base = new URL(request.url);
  const directory = localPath(output, base);
  if (!directory.endsWith('/') || directory.includes('?')) throw Error('Expected a model output directory.');
  const versions = new URL('/design.html', base);
  versions.search = new URLSearchParams({projectId, revision: revisionId, branch});
  const room = base.searchParams.get('room');
  if (room) versions.searchParams.set('room', room);
  const attrs = {
    'project-id': projectId, 'project-revision': revisionId, branch, output: directory,
    'review-data': reviewDataUrl ? localPath(reviewDataUrl, base) : '',
    member: member ? 'true' : 'false', 'editor-key': member ? editorKey : '',
    'layout-api': member && layoutApi ? localPath(layoutApi, base) : '',
    'sign-in': signInUrl ? localPath(signInUrl, base) : '',
    'rooms-api': roomsApi ? localPath(roomsApi, base) : '',
  };
  const bodyAttributes = Object.entries(attrs).map(([key,value]) => `data-${key}="${escape(value)}"`).join(' ');
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)} · Turnkey</title>
<link rel="stylesheet" href="${escape(localPath(styleUrl, base))}">
<script type="module" src="${escape(localPath(scriptUrl, base))}"></script></head><body ${bodyAttributes}>
<header class="house-header"><div class="house-project"><h1>${escape(title)}</h1>
<a href="${escape(localPath(workspaceUrl ?? versions, base))}">Browse versions</a></div>
<div id="review-tools" role="group" aria-label="House review controls"></div></header>
<main id="review-stage" aria-label="House design"></main><p id="review-status" role="status">Opening design…</p></body></html>`;
  const socketOrigin = base.origin.replace(/^http/, 'ws');
  return new Response(request.method === 'HEAD' ? null : body, {headers: {
    'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store', Vary: 'Cookie',
    'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' blob: ${socketOrigin}; img-src 'self' data: blob:; frame-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'self'`,
  }});
}

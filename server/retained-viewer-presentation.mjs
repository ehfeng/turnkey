// The manifest and its raw files stay content-addressed. The Versions UI
// requests a separate presentation of the saved editor, never its bundles.
export const previewStylesheet = '/app/preview-typography.css';
const stylesheet = '<link rel="stylesheet" href="'+previewStylesheet+'" referrerpolicy="no-referrer">';

// Match only the inline Turnkey headers shipped with the saved editor.
// Earlier builds wrapped the wordmark in strong and used a plain heading.
const inlineSvg = String.raw`data:image/svg\+xml;base64,[A-Za-z0-9+/=]+`;
const picture = String.raw`<picture class="tk-brand">\s*<source media="\(max-width: 820px\)" srcset="${inlineSvg}">\s*`+
  String.raw`<img src="${inlineSvg}" alt="turnkey\.place">\s*</picture>`;
const earlyHeader = new RegExp(String.raw`(<header>\s*)<strong>\s*(?:Turnkey|${picture})\s*</strong>\s*(?=<h1 id="title">Project design</h1>)`);
const titledHeader = new RegExp(String.raw`(<header>\s*)${picture}\s*<div class="project-title">`);

export async function presentRetainedViewer(request, response, projectId) {
  const {pathname, searchParams:query} = new URL(request.url);
  const {headers} = response;
  const policy = headers.get('Cache-Control')?.toLowerCase().split(',').map(item=>item.trim());
  if (request.method !== 'GET' || response.status !== 200 || !response.body ||
      !/\/viewers\/[a-f0-9]{64}\/design\.html$/.test(pathname) ||
      query.get('projectId') !== projectId || query.getAll('projectId').length !== 1 ||
      !(query.get('revision') || query.get('checkpoint')) ||
      query.getAll('revision').length + query.getAll('checkpoint').length !== 1 ||
      !policy?.includes('private') || policy.includes('public') || policy.includes('no-transform') ||
      query.get('turnkeyTypography') !== '1' || query.getAll('turnkeyTypography').length !== 1 ||
      !/^text\/html(?:\s*;\s*charset=utf-8)?$/i.test(headers.get('Content-Type')) ||
      headers.has('Content-Disposition') || headers.has('Content-Encoding') ||
      headers.has('Content-Range') || headers.has('Content-Security-Policy')) return response;

  // Only the known Vite workspace has this structure. A base URL or policy
  // supplied by another renderer could change where styles are loaded from.
  const html = await response.clone().text();
  if (/<base\b|<meta\b[^>]*http-equiv/i.test(html) || html.includes(previewStylesheet) ||
      html.match(/<\/head>/g)?.length !== 1 || html.match(/<script\b/gi)?.length !== 1 ||
      !/<script type="module" (?:crossorigin )?src="\.\/bundle\/[\w.-]+\.js"><\/script>/.test(html) ||
      !/<link rel="stylesheet" (?:crossorigin )?href="\.\/bundle\/[\w.-]+\.css">/.test(html) ||
      !html.includes('<main id="workspace"')) return response;
  await response.body.cancel();
  const presentation = html.replace('</head>', stylesheet+'</head>')
    .replace(earlyHeader,'$1')
    .replace(titledHeader,'$1<div class="project-title" style="padding-inline-start:0;border-inline-start:0">');
  const page = new Response(presentation, response);
  page.headers.set('Cache-Control', 'private, no-store');
  for (const name of ['Content-Length','ETag','Last-Modified','Digest','Content-Digest','Repr-Digest','Content-MD5','Accept-Ranges'])
    page.headers.delete(name);
  return page;
}

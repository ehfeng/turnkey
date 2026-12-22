// The manifest and its raw files stay content-addressed. The Versions UI
// requests a separate presentation of the saved editor, never its bundles.
export const previewStylesheet = '/app/preview-typography.css';
const stylesheet = '<link rel="stylesheet" href="'+previewStylesheet+'" referrerpolicy="no-referrer">';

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
  const page = new Response(html.replace('</head>', stylesheet+'</head>'), response);
  page.headers.set('Cache-Control', 'private, no-store');
  for (const name of ['Content-Length','ETag','Last-Modified','Digest','Content-Digest','Repr-Digest','Content-MD5','Accept-Ranges'])
    page.headers.delete(name);
  return page;
}

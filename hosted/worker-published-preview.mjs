import {previewStylesResponse} from '../shared/preview-typography.mjs';

// Only the original fixed, sandboxed renderer needs this policy adjustment.
// Leave custom policies and explicit font restrictions intact.
export async function publishedPreview(request, response, assets) {
  if (response.status !== 200 || !assets) return response;
  const url = new URL(request.url);
  const origin = url.origin;
  const policy = "sandbox allow-scripts; default-src 'none'; script-src "+origin+"; style-src "+origin+
    "; connect-src "+origin+"; img-src data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
  if (response.headers.get('Content-Security-Policy') !== policy) return response;
  const type = response.headers.get('Content-Type')?.split(';')[0];
  if (url.pathname.endsWith('/index.html') && type === 'text/html') {
    const document = new Response(response.body, response);
    document.headers.set('Content-Security-Policy', policy+'; font-src data:');
    return document;
  }
  if (request.method !== 'GET' || type !== 'text/css') return response;
  const styles = await assets.fetch(new Request(new URL('/app/preview-typography.css', url)));
  if (!styles.ok || styles.headers.get('Content-Type')?.split(';')[0] !== 'text/css') return response;
  return previewStylesResponse(request, response, await styles.text());
}

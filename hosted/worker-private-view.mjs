import {accountSessionDigest, legacyEditorSessionDigest} from '../server/account-google.mjs';
import {RENDER_VERSION} from './browser-geometry.mjs';
import {digest, digestPattern} from './worker-storage.mjs';

const prefix = 'cache-v'+RENDER_VERSION+'-';
const encoder = new TextEncoder();

// Only derive this namespace after checking membership and resolving the output.
// It separates cached responses. A request reaching the Worker still needs authorization.
export async function privateViewSegment(request, projectId, revisionId, outputId, viewer, requested) {
  if (!viewer?.subject || !projectId || !revisionId || !digestPattern.test(outputId)) return '';
  const [account, editor] = await Promise.all([accountSessionDigest(request), legacyEditorSessionDigest(request)]);
  if (!account && !editor) return '';
  // Allow already-open v6 and v7 tabs to finish loading, with all the same checks.
  // Newly served pages always request the latest partition.
  const version = [6, 7].find(value => requested?.startsWith('cache-v'+value+'-')) ?? RENDER_VERSION;
  const key = JSON.stringify(['turnkey:private-view', version, projectId, revisionId, outputId,
    viewer.subject, account, editor]);
  return 'cache-v'+version+'-' + await digest(encoder.encode(key));
}

const archiveEntry = /<script type="module" src="\/api\/house-review-assets\/[a-f0-9]{64}\/house-review\.js"><\/script>\s*<\/head>\s*(<body(?:\s+data-[a-z-]+="[^"<>]*")+>)/;
const viewScript = /^\/app\/private-view\.js(?:\?v=[a-f0-9]{64})?$/;

// The compatibility service also returns redirects, public captures and older
// layouts. Only adapt the frozen viewer for this exact private selection.
export async function privateArchivePage(response, revisionId, outputId, segment, scriptUrl = '/app/private-view.js') {
  const {headers} = response;
  const policy = headers.get('Cache-Control')?.toLowerCase().split(',').map(value => value.trim());
  if (response.status !== 200 || !response.body || headers.has('Content-Encoding') ||
      !/^text\/html(?:\s*;\s*charset=utf-8)?$/i.test(headers.get('Content-Type')) ||
      !policy?.includes('private') || !policy.includes('no-store') || policy.includes('public') ||
      !segment?.startsWith(prefix) || !digestPattern.test(segment.slice(prefix.length)) ||
      !digestPattern.test(outputId) || !viewScript.test(scriptUrl)) return response;

  const html = await response.clone().text();
  const match = archiveEntry.exec(html);
  if (!match || html.match(/<script\b/gi)?.length !== 1 || html.match(/<body\b/gi)?.length !== 1) return response;
  const attrs = new Map();
  for (const [, name, value] of match[1].matchAll(/data-([a-z-]+)="([^"]*)"/g)) {
    if (attrs.has(name)) return response;
    attrs.set(name, value);
  }
  const directory = '/api/review-model/'+encodeURIComponent(revisionId)+'/'+outputId+'/';
  if (attrs.get('member') !== 'true' || attrs.get('project-revision') !== revisionId ||
      attrs.get('output') !== directory) return response;

  const body = match[1].replace('data-output="'+directory+'"', 'data-output="'+directory+segment+'/"');
  const script = '<script type="module" src="'+scriptUrl+'"></script>';
  const rewritten = html.slice(0, match.index) + script + match[0].replace(match[1], () => body) +
    html.slice(match.index + match[0].length);
  await response.body.cancel();
  const page = new Response(rewritten, response);
  for (const header of ['Content-Length', 'ETag', 'Last-Modified']) page.headers.delete(header);
  return page;
}

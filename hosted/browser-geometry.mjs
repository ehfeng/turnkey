// Bump this when the browser's geometry projection changes. A cache hit must
// describe exactly the bytes that a fresh request for this scene would use.
export const RENDER_VERSION = 5;
export const geometryPath = 'geometry/v'+RENDER_VERSION+'/';
const digest = /^[a-f0-9]{64}$/;

// Only rewrite the selected output's published mesh requests. Local drafts,
// catalog additions and older servers keep the existing fetch path.
export function geometryFetcher(output, projectId, state) {
  if (!state.geometryFiles || output.origin !== location.origin) return;
  const prefix = '/api/projects/'+encodeURIComponent(projectId)+'/review-model/';
  const published = '/api/public/'+encodeURIComponent(projectId)+'/preview/';
  const path = output.pathname;
  const isPublic = path.startsWith(published);
  const route = isPublic ? published : path.startsWith(prefix) ? prefix : '/api/review-model/';
  if (!path.startsWith(route)) return;
  const parts = path.slice(route.length).split('/');
  if (parts.length !== (isPublic ? 2 : 3) || parts.at(-1) || !digest.test(parts.at(-2))) return;
  const headers = {'X-Turnkey-Output':parts.at(-2)};
  if (!isPublic) headers['X-Turnkey-Revision'] = parts[0];
  const blobs = output.href+'blobs/';
  const base = (isPublic ? published : prefix)+geometryPath;
  return (url, options) => {
    const hash = url.startsWith(blobs) && url.slice(blobs.length).split('?')[0];
    const source = hash && state.geometryFiles[hash];
    if (!digest.test(hash) || !digest.test(source)) return fetch(url, options);
    return fetch(base+hash+'/'+source, {...options, headers});
  };
}

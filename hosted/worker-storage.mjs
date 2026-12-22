import {publicProjection, publicGeometry} from './worker-projection.mjs';
import {RENDER_VERSION} from './browser-geometry.mjs';
import {packGeometryBuffers} from '../shared/geometry-buffers.mjs';

export const digestPattern = /^[0-9a-f]{64}$/;
export async function digest(bytes) {
  const value = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(value), n => n.toString(16).padStart(2, '0')).join('');
}

const encoder = new TextEncoder();
const inventories = new WeakMap();
const projections = new WeakMap();
async function cached(cache, bucket, key, read, limit, valid = Boolean) {
  let entries = cache.get(bucket);
  if (!entries) cache.set(bucket, entries = new Map());
  if (entries.has(key)) return entries.get(key);
  if (entries.size >= limit) entries.delete(entries.keys().next().value);
  const pending = read();
  entries.set(key, pending);
  try {
    const result = await pending;
    if (!valid(result) && entries.get(key) === pending) entries.delete(key);
    return result;
  } catch (error) {
    if (entries.get(key) === pending) entries.delete(key);
    throw error;
  }
}

export const missing = () => new Response(null, {status:404, headers:{'Cache-Control':'no-store'}});
export const privateHeaders = {'Cache-Control':'private, no-store', Vary:'Cookie'};
function ifNoneMatch(request, hash) {
  return request.headers.get('If-None-Match')?.split(',').some(tag => tag.trim() === '*' || tag.trim().replace(/^W\//,'') === '"' + hash + '"');
}

const mediaTypes = {jpg:'image/jpeg', jpeg:'image/jpeg', png:'image/png', svg:'image/svg+xml', webp:'image/webp', avif:'image/avif', 'json.gz':'application/octet-stream'};
function reviewType(file) {
  if (['review.json','review-fixtures.json','review-evidence/manifest.json'].includes(file)) return 'application/json; charset=utf-8';
  const media = /^review-evidence\/[a-f0-9]{64}\.(json\.gz|png|jpg|jpeg|webp|avif|svg)$/.exec(file);
  return media && mediaTypes[media[1]];
}

export async function readInventory(env, hash) {
  if (!digestPattern.test(hash)) return null;
  const prefix = 'turnkey-projects/' + env.PROJECT_ID + '/review/files/';
  return cached(inventories, env.PROJECT_ASSETS, prefix+hash, async () => {
    const object = await env.PROJECT_ASSETS.get(prefix + hash);
    if (!object || object.size > 1024*1024) return null;
    const bytes = await object.arrayBuffer();
    if (await digest(bytes) !== hash) return null;
    let doc;
    try { doc = JSON.parse(new TextDecoder().decode(bytes)); } catch { return null; }
    if (doc?.schemaVersion !== 1 || !doc.files || !Object.hasOwn(doc.files,'review.json')) return null;
    const entries = Object.entries(doc.files);
    if (entries.length > 2048 || entries.some(([file, record]) => !reviewType(file) ||
        !digestPattern.test(record?.sha256) || !Number.isSafeInteger(record.byteLength) || record.byteLength <= 0 || record.byteLength > 25*1024*1024 ||
        file.startsWith('review-evidence/') && file !== 'review-evidence/manifest.json' && !file.startsWith('review-evidence/'+record.sha256+'.'))) return null;
    return doc.files;
  }, 12);
}

export async function reviewFile(request, env, inventoryHash, path, isPublic) {
  const type = reviewType(path);
  if (!type) return missing();
  const files = await readInventory(env, inventoryHash);
  const record = files && Object.hasOwn(files,path) && files[path];
  if (!record) return missing();
  const key = 'turnkey-projects/' + env.PROJECT_ID + '/review/files/'+record.sha256;
  const cachedByClient = ifNoneMatch(request, record.sha256);
  const object = request.method==='HEAD' || cachedByClient ? await env.PROJECT_ASSETS.head(key) : await env.PROJECT_ASSETS.get(key);
  if (!object || record.byteLength !== object.size) return missing();
  const headers = {...privateHeaders, 'Content-Type':type, 'X-Content-Type-Options':'nosniff',
    'Cross-Origin-Resource-Policy':'same-origin', ETag:'"'+record.sha256+'"'};
  // Project visibility can change, even for immutable content.
  if (isPublic) headers['Cache-Control']='private, no-cache';
  if (type==='image/svg+xml') headers['Content-Security-Policy']="sandbox; default-src 'none'; style-src 'unsafe-inline'";
  if (cachedByClient) return new Response(null,{status:304,headers});
  headers['Content-Length']=String(object.size);
  if (request.method==='HEAD') return new Response(null,{headers});
  if (object.checksums?.sha256) {
    const hex=Array.from(new Uint8Array(object.checksums.sha256), n=>n.toString(16).padStart(2,'0')).join('');
    if (hex!==record.sha256) return missing();
    return new Response(object.body,{headers});
  }
  const bytes=await object.arrayBuffer();
  if (await digest(bytes)!==record.sha256) return missing();
  return new Response(bytes,{headers});
}

async function retainedScene(env, outputId) {
  const prefix = 'turnkey-source/' + env.PROJECT_ID + '/';
  return cached(projections, env.SOURCE_OUTPUTS, prefix+outputId, async () => {
    const item = await env.SOURCE_OUTPUTS.get(prefix+'manifests/'+outputId);
    if (!item) return {failure:'manifest_missing'};
    const {files} = await item.json();
    if (!digestPattern.test(files?.['scene.json']) || await digest(encoder.encode(JSON.stringify(files)))!==outputId)
      return {failure:'manifest_invalid'};
    const scene = await env.SOURCE_OUTPUTS.get(prefix+'files/'+files['scene.json']);
    if (!scene) return {failure:'scene_missing'};
    const bytes = await scene.arrayBuffer();
    if (await digest(bytes)!==files['scene.json']) return {failure:'scene_invalid'};
    const projected = publicProjection(JSON.parse(new TextDecoder().decode(bytes)));
    // Native previews can retain a different file under the same logical
    // asset ID. Expose only geometry referenced by the projected scene.
    const geometryFiles = {};
    for (const hash of projected.hashes) {
      const file = files['blobs/'+hash];
      if (digestPattern.test(file)) geometryFiles[hash] = file;
    }
    projected.scene.geometryFiles = geometryFiles;
    return {files, hashes:projected.hashes, scene: JSON.stringify(projected.scene)};
  }, 4, result => !result.failure);
}

// Verify the retained scene before mounting the viewer. The subsequent model
// request reuses the validated projection from the project-scoped cache.
export async function modelFailure(env, outputId) {
  return (await retainedScene(env, outputId)).failure;
}

const privateModelPolicy = 'private, no-cache, must-revalidate';

export async function modelFile(request, env, outputId, path, isPublic, {expectedFile,version,privateView} = {}) {
  const geometry = /^blobs\/([a-f0-9]{64})$/.exec(path);
  if (!geometry && path !== 'scene.json') return missing();
  const retained = await retainedScene(env, outputId);
  if (retained.failure) return missing();
  const headers = {...privateHeaders, 'X-Content-Type-Options':'nosniff','Content-Type':'application/json',
    'Referrer-Policy':'no-referrer','Content-Security-Policy':"sandbox; default-src 'none'"};
  if (isPublic) Object.assign(headers,{'Cache-Control':'public, max-age=3600','Access-Control-Allow-Origin':'*','Cross-Origin-Resource-Policy':'cross-origin'});
  // Internal still renders pass only a method and never use the browser cache.
  const privateBrowser = !isPublic && request.headers;
  function cachePrivateModel() {
    // Always stale for ordinary reads. Only a newly authorized viewer opts
    // into force-cache for its own exact session, revision and output.
    headers['Cache-Control'] = privateView ? 'private, max-age=0' : privateModelPolicy;
    if (privateView) headers.Vary = 'Cookie, X-Turnkey-View, X-Turnkey-Output, X-Turnkey-Revision';
  }
  if (!geometry) {
    if (privateBrowser) {
      // A viewer upgrade can change the projection of the same retained scene.
      const tag = retained.sceneTag ??= await digest(encoder.encode(retained.scene));
      cachePrivateModel();
      headers.ETag = '"'+tag+'"';
      if (ifNoneMatch(request,tag)) return new Response(null,{status:304,headers});
    }
    return new Response(request.method==='HEAD'?null:retained.scene,{headers});
  }
  const hash = geometry[1];
  if (!retained.hashes.has(hash)) return missing();
  const sourceHash = retained.files[path];
  const versioned = expectedFile !== undefined;
  if (versioned && (sourceHash !== expectedFile || !digestPattern.test(sourceHash))) return missing();
  let reuseDirect = false;
  if (versioned || (privateBrowser && digestPattern.test(sourceHash))) {
    // Only published geometry has a long freshness lifetime.
    if (isPublic) {
      delete headers.Vary;
      headers['Cache-Control'] = 'private, max-age=7776000, immutable'; // 90 days
    } else cachePrivateModel();
    const tag = (versioned ? version : 'direct-v'+RENDER_VERSION)+'-'+hash+'-'+sourceHash;
    headers.ETag = '"'+tag+'"';
    if (ifNoneMatch(request,tag)) {
      if (versioned) return new Response(null,{status:304,headers});
      // Direct blob URLs can also resolve to an uncached legacy projection.
      reuseDirect = true;
    }
  }
  // Only the versioned browser endpoint packs attributes. Keep retained
  // files, direct blob reads and server-side stills in ordinary Three.js JSON.
  const compact = versioned && version !== 'v5';
  function projectedResponse(document) {
    const body = JSON.stringify(compact ? packGeometryBuffers(document) : document);
    return new Response(body,{headers});
  }
  // Projection v5 preserves sliding panels. Rebuild from retained source
  // when a precomputed projection predates this version.
  const bucket = env.SOURCE_OUTPUTS;
  const read = key => reuseDirect && bucket.head ? bucket.head(key) : bucket.get(key);
  const cachedObject = sourceHash === hash && await read('turnkey-public/render-v5/geometry/'+hash);
  if (cachedObject) {
    if (reuseDirect) return new Response(null,{status:304,headers});
    if (request.method==='HEAD') return new Response(null,{headers});
    // Avoid materializing unusually large precomputed files in a Worker.
    // Clients also accept plain attributes streamed from storage.
    if (compact && cachedObject.size <= 24*1024*1024) return projectedResponse(await cachedObject.json());
    return new Response(cachedObject.body,{headers});
  }
  const item = digestPattern.test(sourceHash) && await read('turnkey-source/'+env.PROJECT_ID+'/files/'+sourceHash);
  if (!item) {
    // Older projections lack newer interaction hints. Keep source-less
    // archives available, preferring their most recent retained projection.
    if (headers.ETag) {
      headers['Cache-Control'] = 'private, no-store';
      delete headers.ETag;
    }
    const legacy = (sourceHash !== hash ? await env.SOURCE_OUTPUTS.get('turnkey-public/render-v5/geometry/'+hash) : null)
      ?? await env.SOURCE_OUTPUTS.get('turnkey-public/render-v4/geometry/'+hash)
      ?? await env.SOURCE_OUTPUTS.get('turnkey-public/render-v3/geometry/'+hash)
      ?? await env.SOURCE_OUTPUTS.get('turnkey-public/render-v2/geometry/'+hash);
    return legacy ? new Response(request.method==='HEAD'?null:legacy.body,{headers}) : missing();
  }
  if (reuseDirect) return new Response(null,{status:304,headers});
  const bytes = await item.arrayBuffer();
  if (await digest(bytes)!==sourceHash) return missing();
  if (request.method==='HEAD') return new Response(null,{headers});
  return projectedResponse(publicGeometry(JSON.parse(new TextDecoder().decode(bytes))));
}

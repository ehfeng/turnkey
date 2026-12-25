import {viewAssetRevisions} from '../lib/house-model.mjs';
import {parseView} from '../shared/render-view.mjs';
import {digest, digestPattern, missing, modelFile, privateHeaders} from './worker-storage.mjs';

const encode = new TextEncoder();
const failed = status => new Response(null,{status,headers:privateHeaders});
const jpegHeaders = {...privateHeaders,'Content-Type':'image/jpeg','X-Content-Type-Options':'nosniff'};
const idle = new Map();
const ttl = 30_000;
const budget = 4 * 1024 * 1024;
export const to64 = bytes => {
  if (bytes.toBase64) return bytes.toBase64();
  let text = '';
  for (let i=0;i<bytes.length;i+=8192) text += String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(text);
};

// Only our built viewer is executable. Keep the browser off the network and
// transfer projected model data as values. No URLs, cookies or OAuth tokens.
function script(bundle, payload, width) {
  // Browser Run can reset the viewport between script calls. Pin the stage
  // in CSS so a resumed page retains its original drawing buffer.
  const setup = bundle ? `
    await page.setViewportSize({width:${width},height:${width*3/4}});
    await page.setContent(\`<!doctype html><meta http-equiv="Content-Security-Policy"
      content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src blob:; img-src data: blob:">
      <style>body,html,canvas {width:${width}px;height:${width*3/4}px;margin:0;overflow:hidden}</style><body>\`);
    await page.addScriptTag({content:${JSON.stringify(bundle)}});` : '';
  return `async ({page}) => {
    ${setup}
    return page.evaluate(data => window.turnkeyRender(data), JSON.parse(${JSON.stringify(JSON.stringify(payload))}));
  }`;
}

// https://developers.cloudflare.com/browser-run/script/ (binding, return values and limits)
async function execute(browser, session, code) {
  const options = session.id ? {sessionId:session.id,targetId:session.target} : {keepAlive:ttl};
  const response = await browser.script(code,{library:'playwright',timeout:30000,...options});
  if (!session.id) {
    session.id=response.headers.get('cf-browser-session-id');
    session.target=response.headers.get('cf-browser-target-id');
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw Error('Browser Run request failed.');
  }
  const responseData = await response.json();
  if (responseData.success !== true || typeof responseData.result !== 'string') throw Error('Invalid render response.');
  return responseData.result;
}

function geometryHashes(state, room) {
  const assets = new Map(state.catalog.assets.map(a=>[a.id,a.sha256]));
  const hashes = new Set();
  for (const id of viewAssetRevisions(state.model,state.design,room,state.roomContext)) {
    const hash = assets.get(id) ?? id;
    hashes.add(state.presentationAssets[hash] ?? hash);
  }
  return hashes;
}

// Split large models across calls to the same page. A Browser Run script is
// limited to 10 MiB including JSON encoding. Keep only one batch in flight.
async function loadPage(browser, session, storage, output, state, room, view, bundle) {
  let chunks=[], size=0, sent=0;
  const send = async final => {
    const payload = final ? {chunks,state,view} : {chunks};
    const code = script(bundle,payload,view.width);
    if (encode.encode(JSON.stringify(code)).length > 9*1024*1024) throw Error('Render input too large.');
    const result = await execute(browser,session,code);
    bundle = null;
    chunks = []; size = 0;
    if (!final && (result!=='loaded' || !session.id || !session.target)) throw Error('Incomplete render transfer.');
    return result;
  };
  for (const hash of geometryHashes(state,room)) {
    const response = await modelFile({method:'GET'},storage,output,'blobs/'+hash,false);
    if (!response.ok) throw Error('Geometry unavailable.');
    const compressed = response.body.pipeThrough(new CompressionStream('gzip'));
    const bytes = new Uint8Array(await new Response(compressed).arrayBuffer());
    sent += bytes.length;
    if (sent>48*1024*1024) throw Error('Render exceeds transfer budget.');
    for (let i=0;i<bytes.length;i+=budget) {
      const piece = bytes.subarray(i,i+budget);
      if (size+piece.length>budget) await send(false);
      chunks.push({hash,bytes:to64(piece),last:i+piece.length===bytes.length});
      size+=piece.length;
    }
  }
  return send(true);
}

function decodeJpeg(value) {
  if (!value.startsWith('/9j/') || value.length>4*1024*1024) throw Error('Invalid image.');
  const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(value) : Uint8Array.from(atob(value),c=>c.charCodeAt(0));
  if (bytes.at(-2)!==255 || bytes.at(-1)!==217) throw Error('Truncated image.');
  return bytes;
}

async function capture(browser, key, storage, output, state, room, view, bundle) {
  // Only lease idle pages. Concurrent requests cannot change one another's
  // camera. Sessions expire at the provider even if this isolate is evicted.
  const previous = idle.get(key);
  idle.delete(key);
  const close = async session => {
    if (session?.id) await browser.closeSession(session.id).catch(()=>{});
  };
  let session = {};
  try {
    if (previous && previous.until>Date.now()) {
      session = previous;
      try {
        return decodeJpeg(await execute(browser,session,script(null,{chunks:[],view},view.width)));
      } catch {
        await close(session);
        session = {};
      }
    }
    return decodeJpeg(await loadPage(browser,session,storage,output,state,room,view,bundle));
  } catch (error) {
    await close(session);
    session = {};
    throw error;
  } finally {
    if (session.id && session.target) {
      const displaced = idle.get(key) ?? (idle.size>=8 && idle.get(idle.keys().next().value));
      if (displaced) {
        idle.delete(displaced.key);
        await close(displaced);
      }
      idle.set(key,{...session,key,until:Date.now()+ttl-2000});
    } else await close(session);
  }
}

// Decode and hash the bundle once per isolate. A failed load is not retained.
const renderers = new WeakMap();
async function loadRenderer(assets) {
  let renderer = renderers.get(assets);
  if (!renderer) {
    const asset = await assets.fetch(new Request('https://turnkey.invalid/app/render-page.js'));
    if (!asset.ok) return null;
    const bundle = await asset.text();
    renderer = {bundle,version:await digest(encode.encode(bundle))};
    renderers.set(assets,renderer);
  }
  return renderer;
}

// Callers authenticate membership before entering here. Never accept an output
// ID from the client, even on an image cache hit.
export async function renderView(env, projectId, coordinator, revisionId, options) {
  if (!env.BROWSER || !/^[A-Za-z0-9_-]{1,128}$/.test(projectId)) return missing();
  let view;
  try { view=parseView(options); } catch { return failed(400); }
  try {
    const selection=await coordinator.browserSelection({revision:revisionId,branch:'main'},false);
    const output=selection?.outputId;
    if (selection?.revisionId!==revisionId || !digestPattern.test(output)) return missing();
    const storage={PROJECT_ID:projectId,SOURCE_OUTPUTS:env.SOURCE_OUTPUTS};
    const scene=await modelFile({method:'GET'},storage,output,'scene.json',false);
    if (!scene.ok) return missing();
    const state=await scene.json();
    const [kind,id]=view.scope.split('/');
    if (id && !state.model[kind==='room'?'rooms':'levels'].some(item=>item.id===id)) return missing();
    const renderer=await loadRenderer(env.APP_ASSETS);
    if (!renderer) return failed(503);
    const {bundle,version}=renderer;
    const key=await digest(encode.encode(JSON.stringify([projectId,output,version,view.scope,view.width])));
    const path='turnkey-source/'+projectId+'/renders/v1/'+key+'/'+view.angle+'-'+view.zoom+'.jpg';
    const cached=await env.SOURCE_OUTPUTS.get(path);
    if (cached) return new Response(cached.body,{headers:jpegHeaders});
    const bytes=await capture(env.BROWSER,key,storage,output,state,kind==='room'?id:null,view,bundle);
    // Caching is optional when a bucket is temporarily unavailable for writes.
    try {
      if (env.HOME_DIRECTORY && projectId!==env.PROJECT_ID) {
        if (!await coordinator.cacheHomeRender(projectId,path,bytes)) return missing();
      } else await env.SOURCE_OUTPUTS.put(path,bytes,{httpMetadata:{contentType:'image/jpeg'}});
    }
    catch { console.warn('Unable to cache rendered view.'); }
    return new Response(bytes,{headers:jpegHeaders});
  } catch {
    return failed(503);
  }
}

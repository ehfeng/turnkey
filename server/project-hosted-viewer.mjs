import {projectError} from '../shared/project.mjs';
import {matchesEntity, privateCacheHeaders} from './project-api.mjs';

const digest=/^[a-f0-9]{64}$/;
const pathPattern=/^(?:design\.html|bundle\/[a-zA-Z0-9_.-]+)$/;
const unavailable=()=>projectError(503,'viewer_unavailable','A complete, trusted editor build is required to initialize this project.');

// Only deployment-owned static files are eligible to execute as a viewer.
// The public API for file uploads cannot register an executable manifest.
export function createHostedViewer({projectId,sql,transaction,retained,staticAssets}) {
  sql.exec('CREATE TABLE IF NOT EXISTS project_viewer_files(project TEXT NOT NULL,build TEXT NOT NULL,path TEXT NOT NULL,sha256 TEXT NOT NULL,PRIMARY KEY(project,build,path))');
  const lookup=(build,path)=>Array.from(sql.exec('SELECT sha256 FROM project_viewer_files WHERE project=? AND build=? AND path=?',projectId,build,path))[0]?.sha256;
  let preparation;
  async function staticFile(path) {
    let url=new URL(path,'https://turnkey-assets.invalid/');
    // A Workers Assets binding can canonicalize design.html to /design.
    // Follow its same-binding redirects and verify the final file's digest.
    for (let step=0;step<4;step++) {
      const response=await staticAssets?.fetch(new Request(url,{redirect:'manual'}));
      if (response?.ok) return response;
      if (![301,302,303,307,308].includes(response?.status) || !response.headers.get('Location')) break;
      const next=new URL(response.headers.get('Location'),url);
      if (next.origin!==url.origin) break;
      url=next;
    }
    throw unavailable();
  }
  async function install() {
    const manifest=await (await staticFile('turnkey-viewer.json')).json().catch(()=>{throw unavailable();});
    const {buildId,sourcePrefix='',files}=manifest;
    if (manifest.schemaVersion!==1 || !digest.test(buildId) || !['','project-editor/'].includes(sourcePrefix) ||
        !Array.isArray(files) || files[0]?.path!=='design.html' || files.length<2 || !files.some(f=>f.path?.endsWith('.js'))) throw unavailable();
    const entries=files.map(({path,sha256,byteLength,mimeType})=>{
      if (!pathPattern.test(path) || !digest.test(sha256) || !Number.isSafeInteger(byteLength) || byteLength<0) throw unavailable();
      return {path,sha256,byteLength,mimeType};
    });
    if (new Set(entries.map(f=>f.path)).size!==entries.length) throw unavailable();
    const computed=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(entries)));
    if (Array.from(new Uint8Array(computed),b=>b.toString(16).padStart(2,'0')).join('')!==buildId) throw unavailable();
    if (entries.every(f=>lookup(buildId,f.path)===f.sha256 && retained.info(f.sha256))) return buildId;
    for (const file of entries) {
      const bytes=new Uint8Array(await (await staticFile(sourcePrefix+file.path)).arrayBuffer());
      if (bytes.length!==file.byteLength) throw unavailable();
      await retained.put(file,bytes);
    }
    transaction(()=>{
      for (const file of entries) {
        sql.exec('INSERT OR IGNORE INTO project_viewer_files VALUES(?,?,?,?)',projectId,buildId,file.path,file.sha256);
        if (lookup(buildId,file.path)!==file.sha256) throw unavailable();
      }
    });
    return buildId;
  }

  return {
    ensureCurrent() {return preparation??=install().catch(e=>{preparation=undefined;throw e;});},
    has(build) {return digest.test(build) && Boolean(lookup(build,'design.html'));},
    async serve(request,path) {
      const slash=path.indexOf('/'), build=path.slice(0,slash), name=path.slice(slash+1);
      const hash=slash>0 && digest.test(build) && pathPattern.test(name) && lookup(build,name);
      if (!hash) return new Response(null,{status:404,headers:{'Cache-Control':'no-store'}});
      const etag='"'+hash+'"', headers=privateCacheHeaders(etag);
      const unchanged=matchesEntity(request,etag), headOnly=request.method==='HEAD' || unchanged;
      const blob=await retained.get(hash,{headOnly});
      if (!blob) throw unavailable();
      if (unchanged) return new Response(null,{status:304,headers});
      return new Response(headOnly?null:blob.body,{headers:{...headers,'Content-Type':blob.mimeType,
        'Content-Length':String(blob.byteLength),'X-Content-Type-Options':'nosniff'}});
    },
  };
}

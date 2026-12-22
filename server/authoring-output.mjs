import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Design preview</title><link rel="stylesheet" href="./viewer.css"></head><body><main aria-label="3D design preview"></main><p id="status" role="status">Loading design…</p><script defer src="./viewer.js"></script></body></html>`;
const css = `html,body,main,canvas{width:100%;height:100%;margin:0;display:block}
body{background:#e8ede7;color:#202923;font:16px system-ui}
#status{position:fixed;inset:45% auto auto 50%;transform:translateX(-50%);padding:.65em 1em;border-radius:.5em;background:white}
.stage-floor-navigation{position:absolute;top:.75rem;left:.75rem;padding:.45em .7em;border:1px solid #b6c2b8;border-radius:.4rem;background:white;color:inherit;font:inherit;cursor:pointer}
.placement-issues{position:fixed;left:.75rem;bottom:.75rem;max-width:min(32rem,85vw);max-height:35vh;overflow:auto;padding:.65em 1em;background:white;color:#472f13;border:1px solid #9d7948;border-radius:.5em}
.placement-issues summary{cursor:pointer}
.room-camera{position:fixed;top:.75rem;left:50%;transform:translateX(-50%);display:flex;width:max-content;max-width:calc(100% - 1.5rem);box-sizing:border-box;padding:.2rem;border:1px solid #b6c2b8;border-radius:.55rem;background:white}
.room-camera button{padding:.45rem .7rem;min-height:2.5rem;background:transparent;color:inherit;font:500 14px system-ui;border:0;border-radius:.35rem;cursor:pointer}
.room-camera button:last-child{border-left:1px solid #d3ddd6;border-radius:0 .35rem .35rem 0}
.room-camera button:hover,.room-camera button:focus-visible{background:#e8ede7}
.room-camera button:active{background:#244d41;color:white}
@media(max-width:410px){.room-camera button{padding:.35rem .4rem;font-size:13px}}
`;
let bundle;
// A copied draft URL can lose its query string. Restore the only valid
// camera scope before loading the viewer, even on an opaque preview origin.
function openDraft(roomId) {
  const url=new URL(location.href);
  const params=url.searchParams;
  if(params.get('scope')==='room/'+roomId && !params.has('revision')) return true;
  params.set('scope','room/'+roomId);
  params.delete('revision');
  location.replace(url.href);
  return false;
}
function viewerScript() {
  if (!bundle) {
    bundle = build({configFile:false,envFile:false,publicDir:false,logLevel:'silent',
      root:fileURLToPath(new URL('../',import.meta.url)),
      build:{write:false,lib:{entry:fileURLToPath(new URL('../preview/source-preview.mjs',import.meta.url)),name:'TurnkeySourcePreview',formats:['iife']}}
    }).then(result => (Array.isArray(result) ? result[0] : result).output.find(entry => entry.type==='chunk').code)
      .catch(error => {bundle=undefined;throw error;});
  }
  return bundle;
}
export async function sourcePreviewOutput(compiled) {
  const files = new Map([['index.html',Buffer.from(html)],['viewer.css',Buffer.from(css)],['viewer.js',Buffer.from(await viewerScript())],
    ['scene.json',Buffer.from(JSON.stringify(compiled.state))]]);
  if(compiled.draftRoomId) {
    const label=compiled.profile?.geometry?.detail?.assets ? 'Room draft · Reduced detail' : 'Room draft';
    files.set('viewer.js',Buffer.concat([Buffer.from('if(('+openDraft.toString()+')('+JSON.stringify(compiled.draftRoomId)+')){\n'),
      files.get('viewer.js'),Buffer.from('\n}')]));
    files.set('index.html',Buffer.from(html.replace('</body>','<aside class="draft-label">'+label+'</aside></body>')));
    files.set('viewer.css',Buffer.from(css+'.draft-label{position:fixed;right:1rem;bottom:1rem;padding:.35rem .65rem;border-radius:.4rem;background:#18312de6;color:white;font:500 .85rem system-ui;pointer-events:none}'));
  }
  for (const [id,bytes] of compiled.blobs) files.set('blobs/'+id,bytes);
  const manifest = {files:Object.fromEntries([...files.keys()].sort().map(path=>[path,hash(files.get(path))]))};
  return {outputId:hash(JSON.stringify(manifest.files)),manifest,files,
    ...(compiled.renderWarnings?.length ? {renderWarnings:compiled.renderWarnings} : {}),
    ...(compiled.state.draftPlacementDiagnostics?.length ? {diagnostics:compiled.state.draftPlacementDiagnostics} : {}),
    roomFingerprints:compiled.roomFingerprints,sharedFingerprint:compiled.sharedFingerprint};
}

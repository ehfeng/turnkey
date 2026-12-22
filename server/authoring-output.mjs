import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';
import {reviewNavigationStyles} from '../preview/review-navigation-styles.mjs';
import {inlineIcons} from './viewer-brand.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Design preview · turnkey.place</title>
${inlineIcons}
<link rel="stylesheet" id="tk-preview-styles" href="./viewer.css"></head><body><main aria-label="3D design preview"></main><p id="status" role="status">Loading design…</p><script defer src="./viewer.js"></script></body></html>`;
// Source previews serve a single, self-contained stylesheet under a strict CSP.
const brand = readFileSync(new URL('../preview/brand.css',import.meta.url),'utf8')
  .replace(/url\("\.\/brand\/([a-z0-9-]+\.woff2)\?inline"\)/g, (_,name) => {
    const font=readFileSync(new URL('../preview/brand/'+name,import.meta.url));
    return 'url("data:font/woff2;base64,'+font.toString('base64')+'")';
  });
const css = `${brand}
html,body,main,canvas{width:100%;height:100%;margin:0;display:block}
body{background:var(--parchment);color:var(--espresso);font:16px/1.5 var(--sans)}
#status{position:fixed;inset:45% auto auto 50%;transform:translateX(-50%);padding:.65em 1em;border-radius:.5em;background:var(--paper)}
.stage-floor-navigation{position:absolute;top:.75rem;left:.75rem;padding:.45em .7em;border:1px solid var(--linen);border-radius:.4rem;background:var(--paper);color:inherit;font:500 14px/1.4 var(--sans);cursor:pointer}
.placement-issues{position:fixed;left:.75rem;bottom:.75rem;max-width:min(32rem,85vw);max-height:35vh;overflow:auto;padding:.65em 1em;background:var(--paper);border:1px solid var(--terracotta);border-radius:.5em}
.placement-issues summary{cursor:pointer}
.room-camera{position:fixed;top:.75rem;left:50%;transform:translateX(-50%);display:flex;width:max-content;max-width:calc(100% - 1.5rem);box-sizing:border-box;padding:.2rem;border:1px solid var(--linen);border-radius:.55rem;background:var(--paper)}
.room-camera button{padding:.45rem .7rem;min-height:2.5rem;background:transparent;color:inherit;font:500 14px/1.35 var(--sans);border:0;border-radius:.35rem;cursor:pointer}
.room-camera button:last-child{border-left:1px solid var(--linen);border-radius:0 .35rem .35rem 0}
.room-camera button:hover,.stage-floor-navigation:hover{background:var(--wash)}
.room-camera button:active,.stage-floor-navigation:active{background:var(--terracotta);color:var(--parchment)}
@media(max-width:410px){.room-camera button{padding:.35rem .4rem;font-size:13px}}
${reviewNavigationStyles}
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
    files.set('viewer.css',Buffer.from(css+'.draft-label{position:fixed;right:1rem;bottom:1rem;padding:.35rem .65rem;border-radius:.4rem;background:var(--espresso);color:var(--parchment);font:500 .85rem/1.5 var(--sans);pointer-events:none}'));
  }
  for (const [id,bytes] of compiled.blobs) files.set('blobs/'+id,bytes);
  const manifest = {files:Object.fromEntries([...files.keys()].sort().map(path=>[path,hash(files.get(path))]))};
  return {outputId:hash(JSON.stringify(manifest.files)),manifest,files,
    ...(compiled.renderWarnings?.length ? {renderWarnings:compiled.renderWarnings} : {}),
    ...(compiled.state.draftPlacementDiagnostics?.length ? {diagnostics:compiled.state.draftPlacementDiagnostics} : {}),
    roomFingerprints:compiled.roomFingerprints,sharedFingerprint:compiled.sharedFingerprint};
}

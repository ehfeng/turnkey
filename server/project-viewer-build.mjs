// Node build-time release inventory. Canonical paths and metadata also identify
// the local backup's retained viewer, independently of its deployment prefix.
import {createHash} from 'node:crypto';
import {readFile,readdir} from 'node:fs/promises';
import {join,extname} from 'node:path';

const mime={'.html':'text/html; charset=utf-8','.js':'application/javascript','.css':'text/css'};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
export function viewerFile(path,bytes) {
  return {path,sha256:hash(bytes),byteLength:Buffer.byteLength(bytes),mimeType:mime[extname(path)] ?? 'application/octet-stream'};
}
export function viewerManifest(files,sourcePrefix='') {
  const sorted=[...files].sort((a,b)=>a.path===b.path?0:a.path==='design.html'?-1:b.path==='design.html'?1:a.path<b.path?-1:1);
  return {schemaVersion:1,buildId:hash(JSON.stringify(sorted)),sourcePrefix,files:sorted};
}
export async function inventoryViewer(webRoot,copyFile) {
  const paths=['design.html',...(await readdir(join(webRoot,'bundle'),{withFileTypes:true})).filter(entry=>entry.isFile()).map(entry=>'bundle/'+entry.name)];
  const files=[];
  for (const path of paths) {
    const bytes=await readFile(join(webRoot,path)), entry=viewerFile(path,bytes);
    await copyFile?.(entry,bytes);
    files.push(entry);
  }
  return viewerManifest(files);
}

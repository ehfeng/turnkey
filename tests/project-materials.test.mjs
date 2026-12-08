import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {serveProjectMaterial} from '../hosted/project-materials.mjs';

const hash = bytes=>createHash('sha256').update(bytes).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value));
function collection() {
  const store = new Map(), objects={};
  const base='turnkey-projects/atrium/materials/files/';
  const add = data => {
    const bytes=Buffer.isBuffer(data)?data:encode(data);
    const id=hash(bytes);
    const packed=Buffer.concat([Buffer.from('pad'),bytes]);
    const pack=hash(packed);
    store.set(base+pack,packed); objects[id]={pack,offset:3,byteLength:bytes.length};
    return id;
  };
  const newer=add([['site note.txt','file',add(Buffer.from('measured'))],['empty','file',add(Buffer.alloc(0))]]);
  const older=add([['site note.txt','file',add(Buffer.from('estimate'))]]);
  const index={schemaVersion:1,defaultRevision:'final',branches:{main:'final'},tags:{sketch:{revision:'draft'}},revisions:{
    draft:{title:'Draft',parents:[],tree:older}, final:{title:'Measured',parents:['draft'],tree:newer},
  },objects};
  const digest=hash(encode(index)); store.set(base+digest,encode(index));
  const revision={id:'accepted',projectId:'atrium',state:{records:{evidence:[{id:'turnkey:project-materials',sha256:digest}]}}};
  const bucket={async get(key,opts) {
    const data=store.get(key); if (!data) return null;
    const range=opts?.range;
    const bytes=range?data.subarray(range.offset,range.offset+range.length):data;
    return {arrayBuffer:async()=>Uint8Array.from(bytes).buffer};
  }};
  const route=(path,query='',method='GET',getRevision=()=>revision) =>
    serveProjectMaterial(new Request('https://example.test/files/'+encodeURI(path)+query,{method}),
      {bucket,projectId:'atrium',revisionId:'accepted',getRevision,path});
  return {route,store};
}
test('lists private project materials and retrieves exact original or historical bytes',async()=>{
  const {route}=collection();
  const index=await (await route('')).json();
  assert.equal(index.sourceRevision,'final'); assert.deepEqual(index.entries.map(row=>row.name),['site note.txt','empty']);
  const history=await (await route('','?history=1')).json(); assert.equal(history.revisions.length,2); assert.equal(history.tags.sketch.revision,'draft');
  const file=await route('site note.txt','?sourceRevision=draft');
  assert.equal(await file.text(),'estimate'); assert.match(file.headers.get('Content-Disposition'),/attachment/);
  assert.match(file.headers.get('Cache-Control'),/private/);
  assert.equal(await (await route('empty')).text(),''); assert.equal((await route('missing')).status,404);
  assert.equal((await route('site note.txt','','HEAD')).headers.get('Content-Length'),'8');
});
test('rejects requests outside the bound project or material tree and detects damaged data',async()=>{
  const {route,store}=collection();
  assert.equal((await route('x/../y')).status,404); assert.equal((await route('','?sourceRevision=missing')).status,404);
  assert.equal((await route('','','POST')).status,405);
  assert.equal((await route('','','GET',()=>({id:'wrong',projectId:'atrium'}))).status,404);
  for(const [key,value] of store)if(value.toString()==='padmeasured')store.set(key,Buffer.from('padcorrupt!'));
  assert.equal((await route('site note.txt')).status,503);
});

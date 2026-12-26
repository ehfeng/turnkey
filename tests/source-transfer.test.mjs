import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createCloudflareSourceHost} from '../server/source-cloudflare.mjs';
import {createRetainedProjectBlobs} from '../server/project-coordinator-assets.mjs';
import {decodeAssetPacket} from '../server/source-asset-packet.mjs';
import {transferBatch} from '../server/source-transfer.mjs';
import {digest,remote,repositoryId,runtimeDigest} from './fixtures/asset-transfer.mjs';

const projectId='atrium',commit='c'.repeat(40);
const inputs=new Map(Array.from({length:33},(_,i)=>{
  const bytes=Buffer.from('tile '+i);
  return [digest(bytes),bytes];
}));
const large=Buffer.alloc(65537);
inputs.set(digest(large),large);
const hashes=[...inputs.keys()],sceneFingerprint=digest('scene');
const files=Object.fromEntries([...hashes.slice().sort().map(h=>['blobs/'+h,h]),['index.html',digest('index')],
  ['scene.json',sceneFingerprint],['viewer.css',digest('css')],['viewer.js',digest('js')]]);
const outputId=digest(JSON.stringify(files));

// R2Bucket.list(options) on Workers returns objects with key and size. A
// truncated page can be shorter than limit, and only then carries a cursor.
// https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#list
function fixture(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const sql={exec:(query,...args)=>db.prepare(query).all(...args)};
  const events=[],stored=new Map();
  const bucket={
    async list({prefix,limit,cursor}) {
      events.push('list');
      assert.equal(limit,1000);
      const items=[...stored].filter(([key])=>key.startsWith(prefix)).map(([key,bytes])=>({key,size:bytes.length}));
      if(!cursor) return {objects:items.slice(0,4),truncated:true,cursor:'page2'};
      assert.equal(cursor,'page2');
      return {objects:items.slice(4),truncated:false};
    },
    head(key){events.push('head');return stored.has(key)?{size:stored.get(key).length}:null;},
    get(key){
      if(!stored.has(key)) return null;
      const bytes=stored.get(key);
      return {size:bytes.length,body:new Response(bytes).body,json:()=>JSON.parse(bytes)};
    },
    put(key,bytes){stored.set(key,bytes);}
  };
  const retained=createRetainedProjectBlobs({sql,bucket,projectId});
  for(const [hash,bytes] of inputs) {
    sql.exec('INSERT INTO project_retained_blobs VALUES(?,?,?,?)',projectId,hash,'application/json',bytes.length);
    stored.set('projects/atrium/blobs/'+hash,bytes);
  }
  for(const hash of Object.values(files)) stored.set('turnkey-source/atrium/files/'+hash,inputs.get(hash)??Buffer.from('file'));
  const repo={info:async()=>({id:repositoryId,remote}),createToken:async()=>({id:'t',plaintext:'fixture'}),revokeToken(){}};
  const seen=new Map();
  const config={missing:hashes,batch:1};
  const compute={async fetch(req) {
    const [,,id,action,sha]=new URL(req.url).pathname.split('/');
    if(req.method==='DELETE') return Response.json({id});
    if(action==='assets') {
      events.push(sha?'single':'batch');
      const bytes=Buffer.from(await req.arrayBuffer());
      for(const [key,data] of sha?[[sha,bytes]]:decodeAssetPacket(bytes)) {
        assert.equal(digest(data),key);assert(!seen.has(key));seen.set(key,data);
      }
      return Response.json({id});
    }
    if(action==='build') {
      const inventory=config.files??files;
      return Response.json({status:'ready',runtimeDigest,outputId:digest(JSON.stringify(inventory)),manifest:{files:inventory}});
    }
    if(action==='output') {
      events.push('output');
      const data=config.output;
      return new Response(data,{headers:{'Content-Length':String(data.length)}});
    }
    if(action==='checkout') return Response.json({id,runtimeDigest,commit});
    assert.equal((await req.json()).assetBatch,1);
    return Response.json({id,checkoutCommit:commit,runtimeDigest,missingAssets:config.missing,assetBatch:config.batch});
  }};
  const host=createCloudflareSourceHost({projectId,retained,compute,bucket,artifacts:{get:async()=>repo},
    name:'model',id:repositoryId,initialCommit:commit,runtimeDigest,previewSecret:'z'.repeat(40),previewOrigin:'https://preview.invalid'});
  const build=()=>host.build({projectId,sourceCommit:commit,state:{model:{meshes:hashes.map(assetRevision=>({assetRevision}))}},cacheOwner:'editor'});
  return {build,seen,config,stored,bucket,events,verify:()=>host.verifyRetainedPreview({outputId,sceneFingerprint})};
}

test('only negotiated small inputs travel together, large and legacy inputs stream individually',async t=>{
  for(const batch of [1,undefined]) {
    const f=fixture(t);
    f.config.batch=batch;
    assert.equal((await f.build()).outputId,outputId);
    assert.equal(f.events.filter(v=>v==='batch').length,batch?3:0);
    assert.equal(f.events.filter(v=>v==='single').length,batch?1:34);
    assert.deepEqual(f.seen,inputs);
    assert.equal(f.events.filter(v=>v==='head').length,0);
    assert.equal(await f.verify(),true);
    f.stored.delete('turnkey-source/atrium/files/'+hashes.at(-1));
    assert.equal(await f.verify(),false);
    f.stored.set('turnkey-source/atrium/manifests/'+outputId,JSON.stringify({files:{...files,'viewer.js':digest('tampered')}}));
    assert.equal(await f.verify(),false);
  }
});

test('a paginated input inventory honors registered lengths and falls back to individual checks',async t=>{
  const f=fixture(t);
  f.config.missing=[];
  await f.build();
  assert.deepEqual(f.events,['list','list','list','list']);
  f.bucket.list=async()=>({objects:[],truncated:true});
  await f.build();
  assert.equal(f.events.filter(v=>v==='head').length,hashes.length+Object.keys(files).length);
  f.bucket.list=async()=>{throw Error('unavailable');};
  assert.equal(await f.verify(),true);
  const g=fixture(t);
  g.config.missing=[];
  g.stored.set('projects/atrium/blobs/'+hashes[11],Buffer.from('short'));
  await assert.rejects(g.build(),/registered archive object/);
  assert.equal(g.events.filter(v=>v==='head').length,1);
});

test('a slow item does not stall another lane, and failure drains started work before cleanup',async()=>{
  const gate=Promise.withResolvers(),stopped=[];
  await assert.rejects(transferBatch([1,2,3,4,5],async n=>{
    if(n===1) await gate.promise;
    if(n===5) {gate.resolve();throw Error('failed');}
    stopped.push(n);
  }),/failed/);
  assert.deepEqual(stopped,[2,3,4,1]);
});


test('output aliases transfer a new digest once and preserve both paths in the manifest',async t=>{
  const {build,events,config,stored,bucket}=fixture(t);
  config.missing=[];
  config.output=Buffer.from('shared glazing');
  const hash=digest(config.output);
  config.files={...files,['blobs/'+hashes[0]]:hash,['blobs/'+hashes[1]]:hash};
  const prefix='turnkey-source/atrium/';
  const put=bucket.put;
  bucket.put=async(key,body,opts)=>{
    if(key===prefix+'files/'+hash) {
      assert.equal(opts.sha256,hash);
      body=Buffer.from(await new Response(body).arrayBuffer());
      assert.deepEqual(body,config.output);
    }
    put(key,body);
  };
  const result=await build();
  assert.deepEqual(JSON.parse(stored.get(prefix+'manifests/'+result.outputId)).files,config.files);
  assert.equal(events.filter(e=>e==='output').length,1);
  await build();
  assert.equal(events.filter(e=>e==='output').length,1);
});

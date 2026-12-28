import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createCloudflareSourceHost,prepackSourceInputs} from '../server/source-cloudflare.mjs';
import {withComputeTiming} from '../server/source-compute-timing.mjs';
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

test('cold restoration reserves a transfer lane only until the restore finishes',async()=>{
  const gate=Promise.withResolvers(),last=Promise.withResolvers(),entered=[];
  const finished=transferBatch([1,2,3,4],async n=>{
    entered.push(n);
    await last.promise;
  },gate.promise);
  assert.deepEqual(entered,[1,2,3]);
  gate.resolve();
  await gate.promise;
  assert.deepEqual(entered,[1,2,3,4]);
  last.resolve();
  await finished;
});

// R2Bucket.list(options) on Workers returns objects with key and size. A
// truncated page can be shorter than limit, and only then carries a cursor.
// https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#list
function fixture(t,options={}) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let reads=0;
  const sql={exec(query,...args) {
    if(query.startsWith('SELECT')) reads++;
    return db.prepare(query).all(...args);
  }};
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
    const job=await req.json();
    if(options.maxInventoryEntries<hashes.length) {
      assert.equal(job.assetBatch,undefined);
      assert.equal(job.retainedAssets,undefined);
      assert.equal(job.freshAssets,undefined);
      return Response.json({id,checkoutCommit:commit,runtimeDigest});
    }
    assert.equal(job.assetBatch,1);
    if(config.start) await config.start(job);
    const start=Response.json({id,checkoutCommit:commit,runtimeDigest,missingAssets:config.missing,assetBatch:config.batch});
    return config.timing ? withComputeTiming(start,config.timing) : start;
  }};
  const host=createCloudflareSourceHost({...options,projectId,retained,compute,bucket,artifacts:{get:async()=>repo},
    name:'model',id:repositoryId,initialCommit:commit,runtimeDigest,previewSecret:'z'.repeat(40),previewOrigin:'https://preview.invalid'});
  const state={model:{meshes:hashes.map(assetRevision=>({assetRevision}))}};
  const build=(cleanBuild=false)=>host.build({projectId,sourceCommit:commit,state,cacheOwner:'editor',cleanBuild});
  return {build,seen,config,stored,bucket,events,state,retained,sql,reads:()=>reads,scope:()=>host.previewInputScope({state}),
    verify:()=>host.verifyRetainedPreview({outputId,sceneFingerprint})};
}

test('the transport inventory cap falls back to verified single uploads, including clean builds',async t=>{
  for(const clean of [false,true]) {
    const f=fixture(t,{maxInventoryEntries:hashes.length-1});
    await f.build(clean);
    assert.deepEqual(f.seen,inputs);
    assert.equal(f.events.filter(e=>e==='single').length,hashes.length);
  }
});

// R2Bucket.list and head return numeric byte sizes. A short page can be
// truncated. Only a positive match skips HEAD when using partial results.
// https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#list
test('a bounded output scan checks unresolved files individually, including a broken page',async t=>{
  for(const maxPages of [1,2]) {
    const f=fixture(t,{outputListing:{minFiles:4,maxPages}});
    f.config.missing=[];
    const {list,head}=f.bucket;
    let pages=0,heads=0;
    f.bucket.list=async options=>{
      if(!options.prefix.endsWith('/files/')) return list(options);
      pages++;
      if(options.cursor) throw Error('Unavailable');
      const page=await list(options);
      page.objects[1].size=0;
      page.objects[2].size='10';
      return page;
    };
    f.bucket.head=key=>{
      if(key.includes('/files/')) heads++;
      return head(key);
    };
    const result=await f.build();
    assert.equal(pages,maxPages);
    assert.equal(result.profile.host.listedOutputFileCount,2);
    assert.equal(heads,Object.keys(files).length-2);
    assert.equal(result.profile.host.writtenFiles,0);
  }
});

test('input registration and storage verification are batched and overlap private job setup',async t=>{
  const f=fixture(t),listed=Promise.withResolvers();
  f.config.missing=[];
  const list=f.bucket.list;
  f.bucket.list=options=>{
    if(options.prefix.includes('/blobs/')) listed.resolve();
    return list(options);
  };
  f.config.start=()=>listed.promise;
  assert.deepEqual(f.scope(),[...inputs].map(([hash,data])=>[hash,data.length]));
  assert.equal(f.reads(),1);
  assert.equal((await f.build()).outputId,outputId);
  assert.equal(f.reads(),3);
  assert.equal(f.events.filter(e=>e==='head').length,0);
  f.sql.exec('DELETE FROM project_retained_blobs WHERE sha256=?',hashes[0]);
  assert.ok(!f.scope().some(([hash])=>hash===hashes[0]));
});

test('clean jobs batch fresh reads, reject reuse and fall back for old compute',async t=>{
  const f=fixture(t);
  f.config.start=job=>{
    assert.deepEqual(job.freshAssets,hashes);
    assert.equal(job.retainedAssets,undefined);
  };
  await prepackSourceInputs(f);
  f.config.missing=hashes.slice(1);
  await assert.rejects(f.build(true),/invalid input inventory/);
  assert.equal(f.seen.size,0);
  f.config.missing=hashes;
  const reads=f.reads();
  await f.build(true);
  assert.deepEqual(f.seen,inputs);
  assert.equal(f.reads()-reads,1+hashes.length); // registrations and every original
  assert.equal(f.events.filter(e=>e==='batch').length,3);
  f.config.batch=f.config.missing=undefined;
  f.seen.clear();
  f.events.length=0;
  await f.build(true);
  assert.equal(f.events.filter(e=>e==='single').length,hashes.length);
  assert.deepEqual(f.seen,inputs);
});

test('private ingest seeds packs across cold builds and exposes bounded timing and transfer counters',async t=>{
  const logs=[];
  t.mock.method(console,'info',event=>logs.push(event));
  const f=fixture(t);
  const {retained,state,bucket,sql}=f;
  assert.equal((await prepackSourceInputs({retained,state})).packetWrites,3);
  const prefix='projects/atrium/source-packets/';
  const packs=[...f.stored.keys()].filter(key=>key.startsWith(prefix));
  assert.equal(packs.length,3);
  const key=packs[0].slice(prefix.length);
  assert.equal(await retained.get(key),null);
  const other=createRetainedProjectBlobs({projectId:'neighbor',sql,bucket});
  assert.equal(await other.getPacket(key),null);
  await assert.rejects(other.getPacket('../'+key),/Invalid input packet/);
  f.config.timing={computeState:'ready',computePrewarm:true,computeStartupMs:3890,computeWaitMs:0};
  const {profile}=await f.build();
  assert.deepEqual(f.seen,inputs);
  for(const record of [logs[0],profile.host]) {
    for(const [field,value] of Object.entries(f.config.timing)) assert.equal(record[field],value);
    assert.equal(record.inputAssets,34);
    assert.equal(record.cachedAssets,0);
    assert.equal(record.packedAssets,33);
    assert.equal(record.packetReads,3);
    assert.equal(record.packetWrites,0);
    assert.ok(record.prepareMs>=0 && record.jobMs>=0);
    assert.ok(!JSON.stringify(record).includes(key));
  }
  f.stored.delete('projects/atrium/blobs/'+hashes[0]);
  f.seen.clear();
  await assert.rejects(f.build(),/registered archive object/);
  assert.equal(logs.at(-1).packetReads,0);
});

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

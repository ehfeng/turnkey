import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,readdir,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createInputAssetCache} from '../server/source-asset-cache.mjs';
import {createCloudflareSourceHost} from '../server/source-cloudflare.mjs';
import {createSourceComputeServer} from '../server/source-compute-node.mjs';
import {digest,dispatch,remote,repositoryId,runtimeDigest,transferFixture} from './fixtures/asset-transfer.mjs';

const original=Buffer.from('etched glass'),sha=digest(original);
async function hosted(t) {
  const fixture=await transferFixture(createCloudflareSourceHost,createSourceComputeServer);
  t.after(()=>fixture.close());
  fixture.blobs.set(sha,original);
  return fixture;
}

test('only unchanged retained inputs skip upload, with fresh ownership and storage checks',async t=>{
  const {transfer,blobs,options,directory}=await hosted(t);
  const changed=Buffer.from('linen'),next=digest(changed);
  blobs.set(next,changed);
  assert.equal((await transfer([sha,sha])).uploads,1);
  const {reads,uploads,heads,bytes}=await transfer([sha,next]);
  assert.deepEqual({reads,uploads,heads,bytes},{reads:1,uploads:1,heads:1,bytes:changed.length});
  assert.equal((await transfer([sha],{cacheOwner:'editor'})).uploads,1);
  assert.equal((await transfer([sha],{projectId:'museum'},{projectId:'museum'})).uploads,1);
  assert.equal((await transfer([sha],{cacheOwner:undefined})).uploads,1);
  assert.equal((await transfer([sha],{cleanBuild:true})).uploads,1);
  const privateOwner={cacheOwner:'inspector'};
  await transfer([sha],{...privateOwner,cleanBuild:true});
  assert.equal((await transfer([sha],privateOwner)).uploads,1,'clean runs do not seed the cache');
  const retained={...options.retained,async get(key,{headOnly}) {
    assert.equal(key,sha);assert.equal(headOnly,true);
    throw Error('Registered object missing');
  }};
  await assert.rejects(transfer([sha],{},{retained}),/Registered object missing/);
  blobs.delete(sha);
  assert.equal((await transfer([sha])).heads,0,'removed inputs cannot be restored');
  assert.ok(!(await readdir(directory)).some(name=>name.startsWith('turnkey-build-')));
});

test('legacy hosts still upload all inputs and invalid compute inventories are rejected',async t=>{
  const {transfer,options,server}=await hosted(t);
  await transfer([sha]);
  const legacy={get:options.retained.get};
  assert.equal((await transfer([sha],{},{retained:legacy})).uploads,1);
  const emulate=reply=>({async fetch(req) {
    const path=new URL(req.url).pathname;
    if(req.method==='POST' && /^\/jobs\/[^/]+$/.test(path)) {
      const {repositoryId}=await req.json();
      const start=new Request(req.url,{method:'POST',body:JSON.stringify({repositoryId})});
      const response=await dispatch(server,start);
      return reply?Response.json(reply(await response.json())):response;
    }
    return options.compute.fetch(req);
  }});
  assert.equal((await transfer([sha],{},{compute:emulate()})).uploads,1);
  for(const reply of [
    doc=>({...doc,missingAssets:[sha,sha]}),doc=>({...doc,missingAssets:[digest('other')]}),
    doc=>({...doc,missingAssets:'wrong'}),()=>({id:randomUUID(),missingAssets:[]})
  ]) await assert.rejects(transfer([sha],{},{compute:emulate(reply)}),/invalid input inventory/);
});

test('a cached input never supplies the bytes for a Git attachment',async t=>{
  const {transfer,options,server}=await hosted(t);
  await transfer([sha]);
  const steps=[];
  const compute={async fetch(req) {
    const path=new URL(req.url).pathname;
    if(path==='/git') {
      steps.push('git');
      return Response.json({commit:'b'.repeat(40)});
    }
    if(req.method==='POST') assert.deepEqual(await req.clone().json(),{repositoryId});
    steps.push(req.method);
    return dispatch(server,req);
  }};
  const repo={info:async()=>({id:repositoryId,remote}),createToken:async()=>({plaintext:'fixture',id:'fixture'}),revokeToken:async()=>{}};
  const host=createCloudflareSourceHost({...options,artifacts:{get:async()=>repo},compute});
  await host.repository.edit('a'.repeat(40),[{op:'attach',sha256:sha}]);
  assert.deepEqual(steps,['POST','PUT','git','DELETE']);
});

test('inventory admission is independent of cache capacity and controlled by the host',async t=>{
  const config={remotes:{[repositoryId]:remote},runtimeDigest};
  for(const option of [{maxInventoryEntries:-1},{inputAssetCache:{immutableLinks:'true'}},
    {inputAssetCache:{maxEntries:1.5}},{inputAssetCache:{maxBytes:-1}}]) {
    assert.throws(()=>createSourceComputeServer({...config,...option}),TypeError);
  }
  const inputAssetCache={immutableLinks:true,maxEntries:1,maxBytes:original.length};
  const server=createSourceComputeServer({...config,inputAssetCache,maxInventoryEntries:2});
  t.after(()=>server.close());
  const request=(id,body,hash)=>dispatch(server,new Request('https://compute.invalid/jobs/'+id+(hash?'/assets/'+hash:''),{
    method:hash?'PUT':'POST',body:hash?body:JSON.stringify(body)
  }));
  const input={repositoryId,cacheOwner:digest('editor'),checkoutCommit:'a'.repeat(40),runtimeDigest,assetBatch:1,
    maxInventoryEntries:4,inputAssetCache:{maxEntries:4,maxBytes:1024}};
  const next=Buffer.from('pine'),keys=[sha,digest(next)];
  for(const field of ['retainedAssets','freshAssets']) {
    assert.equal((await request(randomUUID(),{...input,[field]:[...keys,digest('clay')]})).status,400);
  }
  const id=randomUUID(),job={...input,retainedAssets:keys};
  assert.deepEqual((await (await request(id,job)).json()).missingAssets,keys);
  assert.equal((await request(id,original,sha)).status,200);
  assert.equal((await request(id,next,keys[1])).status,200);
  assert.deepEqual((await (await request(randomUUID(),job)).json()).missingAssets,[sha]);
  assert.deepEqual((await (await request(randomUUID(),{...input,freshAssets:keys})).json()).missingAssets,keys);
});

function testModes(name,run) {
  test('private copies '+name,t=>run(t,false));
  test('immutable links '+name,t=>run(t,true));
}

testModes('only restore verified uploads in the same repository and owner scope',async(t,immutableLinks)=>{
  const server=createSourceComputeServer({remotes:{[repositoryId]:remote,annex:remote},runtimeDigest,inputAssetCache:{immutableLinks}});
  t.after(()=>server.close());
  const request=(path,body,method='POST')=>dispatch(server,new Request('http://fixture'+path,{
    method,body:Buffer.isBuffer(body)?body:JSON.stringify(body)
  }));
  const input={repositoryId,cacheOwner:digest('editor'),retainedAssets:[sha]};
  const job=()=>'/jobs/'+randomUUID();
  for(const retainedAssets of [[sha,sha],['../x'],[42],null])
    assert.equal((await request(job(),{...input,retainedAssets})).status,400);
  assert.equal((await request(job(),{...input,repositoryId:'elsewhere'})).status,403);
  const invalid=job();
  await request(invalid,input);
  const failed=await request(invalid+'/assets/'+sha,Buffer.from('bad'),'PUT');
  assert.match((await failed.json()).error,/digest mismatch/);
  assert.equal((await request(invalid+'/assets/'+sha,original,'PUT')).status,404);
  const paths=[job(),job()];
  await Promise.all(paths.map(async path=>{
    assert.deepEqual((await (await request(path,input)).json()).missingAssets,[sha]);
    assert.equal((await request(path+'/build',{...input,remote})).status,409);
  }));
  await Promise.all(paths.map(async path=>{
    assert.equal((await request(path+'/assets/'+sha,original,'PUT')).status,200);
    await request(path,undefined,'DELETE');
  }));
  const warm=job();
  await Promise.all([warm,job()].map(async path=>assert.deepEqual((await (await request(path,input)).json()).missingAssets,[])));
  assert.equal((await request(warm+'/assets/'+sha,original,'PUT')).status,409);
  assert.equal((await request(warm+'/build',{...input,remote,cleanBuild:true})).status,409);
  assert.equal((await request(warm+'/build',{...input,remote,cacheOwner:digest('another')})).status,409);
  assert.equal((await request('/git',{operation:'edit',repositoryId,attachmentJob:warm,args:{edits:[{op:'attach'}]}})).status,400);
  assert.deepEqual((await (await request(job(),{...input,repositoryId:'annex'})).json()).missingAssets,[sha]);
});

test('restoring mixed sizes fills an open lane and keeps misses in request order',async t=>{
  const root=await mkdtemp(join(tmpdir(),'parallel-inputs-'));
  const cache=createInputAssetCache({parent:root});
  t.after(async()=>{await cache.close();await rm(root,{recursive:true,force:true});});
  const path=join(root,'tile');
  await writeFile(path,original);
  await cache.remember('scope',sha,path,original.length);
  const pending=Promise.withResolvers();
  const keys=Array.from({length:6},(_,i)=>digest('tile'+i));
  const active=new Set();
  t.mock.method(cache,'attach',async(scope,key)=>{
    active.add(key);
    assert.ok(active.size<=4);
    if(key===keys[0]) await pending.promise;
    if(key===keys[5]) pending.resolve();
    active.delete(key);
    return key===keys[2];
  });
  assert.deepEqual([...await cache.restore('scope',keys,root)],keys.filter(key=>key!==keys[2]));
});

testModes('preserve pinned files across concurrent restores, collisions and cleanup',async(t,immutableLinks)=>{
  const root=await mkdtemp(join(tmpdir(),'input-sharing-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const cache=createInputAssetCache({parent:root,...(immutableLinks?{immutableLinks}:{})});
  const [source,a,b]=['source','one','two'].map(name=>join(root,name));
  await writeFile(source,original);
  await cache.remember('owner',sha,source,original.length);
  const attach=path=>cache.attach('owner',sha,path);
  assert.deepEqual(await Promise.all([attach(a),attach(b)]),[true,true]);
  assert.equal((await stat(a)).ino===(await stat(b)).ino,immutableLinks);
  if(!immutableLinks) await writeFile(a,'independent');
  assert.equal(await attach(a),false,'existing files must be left alone');
  assert.equal(await readFile(a,'utf8'),immutableLinks?original.toString():'independent');
  await rm(a);
  assert.equal(await attach(a),true);
  await cache.close();
  assert.deepEqual(await readFile(b),original);
});

testModes('survive eviction and reject damaged cache entries',async(t,immutableLinks)=>{
  const root=await mkdtemp(join(tmpdir(),'input-cache-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const cache=createInputAssetCache({parent:root,maxEntries:2,maxBytes:8,immutableLinks});
  const file=()=>join(root,randomUUID());
  const put=async value=>{
    const path=file();
    await writeFile(path,value);
    await cache.remember('owner',digest(value),path,value.length);
    await rm(path);
  };
  const hit=(value,path=file())=>cache.attach('owner',digest(value),path);
  await put('aaa');await put('bbb');
  const pinned=file();
  assert.ok(await hit('aaa',pinned));
  await put('ccc');
  assert.equal(await hit('bbb'),false,'entry limit evicts the least recently used input');
  assert.ok(await hit('aaa'));
  await put('123456');
  assert.equal(await hit('aaa'),false,'byte limit evicts independent of entry count');
  await put('oversized');
  assert.equal(await hit('oversized'),false);
  const cacheDir=join(root,(await readdir(root)).find(name=>name.startsWith('turnkey-inputs-')));
  assert.equal((await readdir(cacheDir)).length,1);
  await writeFile(join(cacheDir,(await readdir(cacheDir))[0]),'654321');
  const rejected=file();
  assert.equal(await hit('123456',rejected),false);
  await assert.rejects(readFile(rejected),{code:'ENOENT'});
  assert.deepEqual(await readdir(cacheDir),[]);
  await put('aaa');
  await rm(join(cacheDir,(await readdir(cacheDir))[0]));
  assert.equal(await hit('aaa'),false);
  await put('aaa');
  assert.ok(await hit('aaa'),'a missing entry can be repaired');
  await cache.close();
  await assert.rejects(readdir(cacheDir),{code:'ENOENT'});
  assert.equal(await readFile(pinned,'utf8'),'aaa');
});

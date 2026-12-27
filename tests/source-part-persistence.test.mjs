import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createPartCache,openPartCache} from '../server/source-part-cache.mjs';
import {restoreParts,saveParts,partLimits,partGrant} from '../server/source-part-persistence.mjs';
import {digest,repositoryId,runtimeDigest} from './fixtures/asset-transfer.mjs';

const prefix='turnkey-source/atrium/',cacheOwner=digest('surveyor'),secret='s'.repeat(48);
const scope=JSON.stringify([repositoryId,runtimeDigest,cacheOwner]),policy=[digest('prepared-policy')];
const bytes=Buffer.from('{"object":{"name":"window"}}'),hash=digest(bytes),files={['blobs/'+hash]:hash};
const marker=digest('unchanged'),original=digest('west'),duplicate=digest('east');
const credentials={prefix,secret,cacheOwner,repositoryId,runtimeDigest};
const grant={job:'private',partGrant:await partGrant(credentials)};

async function fixture(t) {
  const directory=await mkdtemp(join(tmpdir(),'turnkey-test-index-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const storage=new Map([[prefix+'files/'+hash,bytes]]);
  const reads=[],packets=[];
  const bucket={
    get(name){reads.push(name);return storage.has(name)?new Response(storage.get(name)):null;},
    put(name,data){storage.set(name,Buffer.from(data));}
  };
  function open(selected=scope,settings=policy,session=grant) {
    const cache=createPartCache();
    t.after(()=>cache.close());
    const parts=cache.persistence(selected,settings,session);
    const options={bucket,prefix,secret,cacheOwner,scope:parts.scope,...session,async call(path,body,method) {
      assert.equal(path,'jobs/private/parts');
      assert.equal(method,'PUT');
      const packet=Buffer.from(await new Response(body).arrayBuffer());
      packets.push(packet);
      // Exercise a fragmented header with geometry in the final chunk.
      const restored=await parts.receive([packet.subarray(0,7),packet.subarray(7,48),packet.subarray(48)]);
      return Response.json({restored});
    }};
    return {cache,parts,options,worker:()=>openPartCache(cache.snapshot(selected,directory))};
  }
  const seed=open();
  const snapshot=seed.cache.snapshot(scope,directory),writer=openPartCache(snapshot);
  await writer.putPrepared(marker,{unchanged:true});
  for(const key of [original,duplicate]) await writer.putPrepared(key,{unchanged:false,bytes});
  await writer.putPrepared(digest('not retained'),{unchanged:false,bytes:Buffer.from('other')});
  await writer.put(digest('raw'),{object:{}});
  writer.putAnalysis(digest('validated'),true,'validated');
  const updates=writer.updates();
  await seed.cache.promote(scope,snapshot,updates,true);
  const manifest=seed.parts.manifest(files,updates),save={...seed.options,manifest,files};
  assert.equal(await saveParts(save),3);
  return {open,directory,storage,reads,packets,save,index:[...storage.keys()].at(-1)};
}

test('a restart restores signed strict keys from immutable outputs with one read per digest',async t=>{
  const {open,storage,reads,packets,index,save}=await fixture(t);
  assert.equal(storage.size,2);
  assert.ok(!storage.get(index).includes(bytes));
  const {cache,worker,options,parts}=open();
  assert.ok(parts.restore);
  assert.equal(await restoreParts(options),3);
  assert.deepEqual(reads,[index,prefix+'files/'+hash]);
  assert.equal(packets.length,2);
  const restored=worker();
  assert.deepEqual(await restored.getPrepared(marker),{unchanged:true});
  for(const key of [original,duplicate]) assert.deepEqual((await restored.getPrepared(key)).bytes,bytes);
  assert.equal(restored.getAnalysis(digest('validated')),undefined);
  assert.equal(await restored.get(digest('raw')),null);
  assert.equal(await restored.getPrepared(digest('not retained')),null);
  assert.equal(cache.persistence(scope,policy,grant).restore,false);
  assert.deepEqual(parts.manifest(files,restored.updates()),[]);
  const previous=storage.get(index);
  for(const invalid of [{manifest:[]},{files:{}},{manifest:[{keys:[original],digest:hash,size:partLimits.item+1}]}])
    assert.equal(await saveParts({...save,...invalid}),0);
  assert.equal(storage.get(index),previous);
});

test('wrong editor, repository, runtime, policy, project or signature cannot restore an index',async t=>{
  const {open,storage,packets,index}=await fixture(t);
  for(const target of [
    open(JSON.stringify(['foreign',runtimeDigest,cacheOwner])),
    open(JSON.stringify([repositoryId,digest('new'),cacheOwner])),
    open(JSON.stringify([repositoryId,runtimeDigest,digest('other')])),
    open(scope,[]),
  ]) assert.equal(await restoreParts(target.options),0);
  const {options}=open();
  const copied={get:()=>new Response(storage.get(index))};
  for(const override of [{prefix:prefix+'other/'},{cacheOwner:digest('other')},{secret:'a'.repeat(48)}])
    assert.equal(await restoreParts({...options,bucket:copied,...override}),0);
  storage.get(index)[0]^=1;
  assert.equal(await restoreParts(options),0);
  storage.set(index,Buffer.alloc(65536));
  assert.equal(await restoreParts(options),0);
  assert.deepEqual(packets,[]);
});

test('bad blobs miss without replacing a local entry, draft jobs cannot export, and stale packets fail closed',async t=>{
  const {open,storage,directory,packets}=await fixture(t);
  const {cache,options,parts,worker}=open();
  const snapshot=cache.snapshot(scope,directory),local=openPartCache(snapshot);
  const newer=Buffer.from('{"object":{"name":"newer"}}');
  await local.putPrepared(original,{unchanged:false,bytes:newer});
  await cache.promote(scope,snapshot,local.updates(),true);
  assert.equal(await restoreParts(options),2);
  assert.deepEqual((await worker().getPrepared(original)).bytes,newer);
  const other=open(scope,[digest('other')]);
  for(const packet of packets) assert.equal(await other.parts.receive([packet]),0);
  const full=packets.at(-1);
  for(const broken of [full.subarray(0,-1),Buffer.concat([full,Buffer.from('x')]),Buffer.alloc(16000)])
    assert.equal(await open().parts.receive([broken]),0);
  storage.set(prefix+'files/'+hash,Buffer.alloc(bytes.length));
  const damaged=open();
  assert.equal(await restoreParts(damaged.options),1);
  assert.equal(await damaged.worker().getPrepared(original),null);
  const draft=cache.snapshot(scope,directory,'gallery',true),editor=openPartCache(draft);
  await editor.putPrepared(digest('temporary'),{unchanged:true});
  await cache.promote(scope,draft,editor.updates(),false);
  assert.deepEqual(parts.manifest(files,editor.updates()),[]);
});

test('neither a guessed group nor a valid packet for another job authenticates a restore',async t=>{
  for(const changed of [{cacheOwner:digest('new')},{runtimeDigest:digest('new')},{repositoryId:'next'},{prefix:'foreign/'},{secret:'x'.repeat(48)}])
    assert.notEqual(await partGrant({...credentials,...changed}),grant.partGrant);
  assert.equal(await partGrant({...credentials,secret:''}),undefined);
  const {open,packets}=await fixture(t);
  const {options}=open();
  assert.equal(await restoreParts(options),3);
  const {parts,worker}=open();
  for(const packet of packets) {
    const end=packet.indexOf(10);
    const [scope,group,signature]=JSON.parse(packet.subarray(0,end));
    const forged=(description,tag)=>Buffer.concat([Buffer.from(JSON.stringify([scope,description,tag])+'\n'),packet.subarray(end+1)]);
    assert.equal(await parts.receive([forged(group,digest('guess'))]),0);
    assert.equal(await parts.receive([forged({...group,keys:[digest('forged')]},signature)]),0);
    for(const session of [{...grant,job:'other'},{...grant,partGrant:digest('wrong')}])
      assert.equal(await open(undefined,undefined,session).parts.receive([packet]),0);
  }
  for(const key of [marker,original,digest('forged')]) assert.equal(await worker().getPrepared(key),null);
});

test('unavailable or slow storage is a bounded miss with no late transfers',async t=>{
  const {open,packets,save}=await fixture(t);
  const {options}=open();
  assert.equal(await restoreParts({...options,bucket:{}}),0);
  assert.equal(await restoreParts({...options,bucket:{get(){throw Error('offline');}}}),0);
  assert.equal(await saveParts({...save,bucket:{get(){},put(){throw Error('offline');}}}),0);
  t.mock.timers.enable({apis:['setTimeout']});
  const pending=Promise.withResolvers(),started=Promise.withResolvers();
  const job=restoreParts({...options,bucket:{get(name){
    if(name.includes('/prepared/')) return options.bucket.get(name);
    started.resolve();
    return pending.promise;
  }}});
  await started.promise;
  t.mock.timers.tick(3000);
  assert.equal(await job,1); // the marker group completed before the timeout
  pending.resolve(new Response(bytes));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(packets.length,1);
});

test('large parts stream alone and two bounded small reads share a single compute writer',async t=>{
  const {open,storage,save}=await fixture(t);
  const {options}=open(),manifest=[],files={};
  const sizes=[1024*1024,512*1024,256*1024,...Array(6).fill(164*1024)];
  for(const [i,size] of sizes.entries()) {
    const data=Buffer.alloc(size,i),hash=digest(data);
    files['blobs/'+hash]=hash;
    manifest.push({keys:[digest('part-'+i)],digest:hash,size});
    // Last body is longer than advertised. A missing size on GET must
    // never turn a small transfer into an unbounded allocation.
    storage.set(prefix+'files/'+hash,i===sizes.length-1?Buffer.alloc(size+1):data);
  }
  assert.equal(await saveParts({...save,manifest,files}),sizes.length);
  const tick=()=>new Promise(resolve=>setImmediate(resolve)),paired=Promise.withResolvers();
  let reads=0,writes=0,peakReads=0,peakWrites=0,peakConnections=0,streamed=0,largestBuffer=0;
  function sample() {
    peakReads=Math.max(peakReads,reads);
    peakWrites=Math.max(peakWrites,writes);
    peakConnections=Math.max(peakConnections,reads+writes);
  }
  const bucket={async get(name) {
    if(name.includes('/prepared/')) return options.bucket.get(name);
    reads++;sample();
    const data=storage.get(name);
    if(reads===2) paired.resolve();
    if(data.length<=256*1024) await paired.promise;
    await tick();
    let offset=0;
    return {body:new ReadableStream({
      pull(controller) {
        if(offset===data.length) {reads--;controller.close();return;}
        const next=Math.min(offset+65536,data.length);
        controller.enqueue(data.subarray(offset,next));
        offset=next;
      },
      cancel(){reads--;}
    })};
  }};
  const call=async(path,body,method)=>{
    writes++;sample();
    try {
      await tick();
      if(body instanceof Uint8Array) {
        largestBuffer=Math.max(largestBuffer,body.length);
        if(body.at(-1)===3) throw Error('Interrupted upload');
      } else streamed++;
      return await options.call(path,body,method);
    } finally {writes--;}
  };
  assert.equal(await restoreParts({...options,bucket,call}),sizes.length-2);
  assert.deepEqual({reads,writes,peakReads,peakWrites,peakConnections,streamed},
    {reads:0,writes:0,peakReads:2,peakWrites:1,peakConnections:2,streamed:2});
  assert.ok(largestBuffer>=256*1024 && largestBuffer<=256*1024+partLimits.header);
});

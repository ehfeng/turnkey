import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createPartCache,openPartCache} from '../server/source-part-cache.mjs';

const owner=JSON.stringify(['workshop','runtime','editor']);
const key=n=>n.toString(16).padStart(64,'0');
const doc={object:{uuid:'retained',userData:{value:1}}};

async function fixture(t) {
  const cache=createPartCache();
  const directory=await mkdtemp(join(tmpdir(),'turnkey-test-parts-'));
  t.after(async()=>{await cache.close();await rm(directory,{recursive:true,force:true});});
  function begin(scope=owner,draftRoomId,draftPreview) {
    const snapshot=cache.snapshot(scope,directory,draftRoomId,draftPreview);
    const worker=openPartCache(structuredClone(snapshot));
    return {worker,snapshot,commit:strictValidated=>cache.promote(scope,snapshot,worker.updates(),strictValidated)};
  }
  return begin;
}

test('room snapshots can see strict results, never the reverse or another room or owner',async t=>{
  const begin=await fixture(t);
  const draft=begin(owner,'loft');
  await draft.worker.putPrepared(key(1),{unchanged:true});
  draft.worker.putAnalysis(key(2),true);
  await draft.commit();
  assert.deepEqual(await begin(owner,'loft').worker.getPrepared(key(1)),{unchanged:true});
  assert.equal(begin(owner,'loft').worker.getAnalysis(key(2)),undefined);
  for(const snapshot of [begin(),begin(owner,'hall'),begin('other','loft')])
    assert.equal(await snapshot.worker.getPrepared(key(1)),null);
  const strict=begin();
  await strict.worker.putPrepared(key(1),{unchanged:false,bytes:Buffer.from('strict')});
  await strict.commit();
  for(const room of [undefined,'loft','hall'])
    assert.equal((await begin(owner,room).worker.getPrepared(key(1))).bytes.toString(),'strict');
});

test('whole-house drafts expose scoped prepared bytes without raw documents or arbitrary analyses',async t=>{
  const begin=await fixture(t);
  const house=begin(owner,undefined,true);
  await house.worker.put(key(1),doc);
  await house.worker.putPrepared(key(2),{unchanged:true});
  house.worker.putAnalysis(key(3),true);
  await house.commit();
  for(const scoped of [begin(),begin(owner,'hall'),begin('neighbor',undefined,true)]) {
    assert.equal(await scoped.worker.getPrepared(key(2)),null);
    assert.equal(scoped.worker.getAnalysis(key(3)),undefined);
  }
  const repeated=begin(owner,undefined,true);
  assert.equal(await repeated.worker.get(key(1)),null);
  assert.equal(repeated.worker.getAnalysis(key(3)),undefined);
  assert.deepEqual(await repeated.worker.getPrepared(key(2)),{unchanged:true});
  const strict=begin();
  strict.worker.putAnalysis(key(4),true);
  await strict.worker.putPrepared(key(5),{unchanged:true});
  await strict.commit();
  const next=begin(owner,undefined,true);
  assert.equal(next.worker.getAnalysis(key(4)),undefined);
  assert.deepEqual(await next.worker.getPrepared(key(5)),{unchanged:true});
});

test('drafts can read only successful document checks from a strict build in the same scope',async t=>{
  const begin=await fixture(t);
  const strict=begin();
  strict.worker.putAnalysis(key(1),true,'validated');
  strict.worker.putAnalysis(key(2),true,'emptyProjection');
  strict.worker.putAnalysis(key(3),false,'validated');
  await strict.commit(true);
  for(const room of [undefined,'loft']) {
    const draft=begin(owner,room,true);
    assert.deepEqual([...draft.snapshot.analysis.keys()],[key(1)]);
    assert.equal(draft.worker.getAnalysis(key(1)),true);
    draft.worker.putAnalysis(key(4),true,'validated');
    await draft.commit(false);
    assert.equal(begin().worker.getAnalysis(key(4)),undefined);
    assert.equal(begin(owner,room,true).worker.getAnalysis(key(4)),undefined);
  }
  for(const scope of [['other','runtime','editor'],['workshop','next','editor'],['workshop','runtime','neighbor']]) {
    assert.equal(begin(JSON.stringify(scope),undefined,true).worker.getAnalysis(key(1)),undefined);
  }
  const unverified=begin();
  unverified.worker.putAnalysis(key(5),true,'validated');
  await unverified.commit(false);
  assert.equal(begin(owner,undefined,true).worker.getAnalysis(key(5)),undefined);
});

test('raw part geometry is private, independent and invisible until promoted',async t=>{
  const begin=await fixture(t);
  const first=begin();
  await first.worker.put(key(0),doc);
  assert.equal(await begin().worker.get(key(0)),null);
  await first.commit();
  for(const scope of [['other','runtime','editor'],['workshop','next','editor'],['workshop','runtime','neighbor']]) {
    assert.equal(await begin(JSON.stringify(scope)).worker.get(key(0)),null);
  }
  const next=begin();
  const copy=await next.worker.get(key(0));
  assert.deepEqual(copy,doc);
  copy.object.userData.value++;
  assert.deepEqual(await next.worker.get(key(0)),doc);
  assert.equal(await next.worker.get(key(1)),null);
  assert.deepEqual(next.worker.updates().hits,[key(0)]);
});

test('damaged and evicted part snapshots miss even on same-size JSON and a fresh replacement',async t=>{
  const begin=await fixture(t);
  const first=begin();
  await first.worker.put(key(0),doc);
  await first.commit();
  const reader=begin();
  const path=reader.snapshot.entries.get(key(0)).path;
  await writeFile(path,JSON.stringify(doc).replace('value":1','value":2'));
  assert.equal(await reader.worker.get(key(0)),null);
  await writeFile(path,'{}');
  assert.equal(await reader.worker.get(key(0)),null);
  await rm(path);
  assert.equal(await reader.worker.get(key(0)),null);
  await reader.worker.put(key(0),doc);
  await reader.commit();
  assert.equal(await reader.worker.get(key(0)),null);
  assert.deepEqual(await begin().worker.get(key(0)),doc);
});

test('bounded admission and eviction preserve recently used parts',async t=>{
  const begin=await fixture(t);
  const first=begin();
  await first.worker.put('../invalid',doc);
  await Promise.all(Array.from({length:130},(_,i)=>first.worker.put(key(i),doc)));
  assert.equal(first.worker.updates().staged.length,128);
  await first.commit();
  const second=begin();
  const [oldest,nextOldest]=second.snapshot.entries.keys();
  assert.deepEqual(await second.worker.get(oldest),doc);
  await second.worker.put(key(128),doc);
  await second.commit();
  const last=begin();
  assert.equal(last.snapshot.entries.size,128);
  assert.equal(await last.worker.get(nextOldest),null);
  assert.deepEqual(await last.worker.get(oldest),doc);
  assert.deepEqual(await last.worker.get(key(128)),doc);
});

test('prepared canonical bytes and unchanged markers are private and separate from raw JSON',async t=>{
  const begin=await fixture(t),first=begin();
  const bytes=Buffer.from(JSON.stringify({...doc,unchanged:true}));
  const prepared={unchanged:false,bytes,digest:createHash('sha256').update(bytes).digest('hex')};
  await first.worker.putPrepared(key(0),prepared);
  await first.worker.putPrepared(key(1),{unchanged:true,bytes});
  await first.worker.put(key(2),{unchanged:true});
  assert.equal(await begin().worker.getPrepared(key(0)),null);
  await first.commit();
  const {worker,snapshot}=begin();
  assert.equal(await begin('another editor').worker.getPrepared(key(0)),null);
  assert.equal(await worker.get(key(0)),null);
  assert.equal(await worker.get(key(1)),null);
  assert.equal(await worker.getPrepared(key(2)),null);
  assert.deepEqual(await worker.get(key(2)),{unchanged:true});
  const hit=await worker.getPrepared(key(0));
  assert.deepEqual(hit,prepared);
  hit.bytes.fill(0);
  assert.deepEqual(await worker.getPrepared(key(0)),prepared);
  assert.equal(snapshot.entries.get(key(1)).size,1);
  assert.deepEqual(await worker.getPrepared(key(1)),{unchanged:true});
  await writeFile(snapshot.entries.get(key(0)).path,Buffer.alloc(bytes.length));
  await writeFile(snapshot.entries.get(key(1)).path,Buffer.from([1]));
  assert.equal(await worker.getPrepared(key(0)),null);
  assert.equal(await worker.getPrepared(key(1)),null);
});

test('analysis values stay private to validated snapshots, preserve numbers and isolate mutations',async t=>{
  const begin=await fixture(t);
  const first=begin(),stale=begin();
  const measure={bounds:[0,-0,12.5],placement:{id:'column'}};
  first.worker.putAnalysis(key(1),measure);
  first.worker.putAnalysis(key(2),false);
  first.worker.putAnalysis(key(3),true);
  first.worker.putAnalysis('invalid',true);
  first.worker.putAnalysis(key(4),()=>{});
  first.worker.putAnalysis(key(5),'x'.repeat(65536));
  measure.bounds[2]=13;
  assert.equal(begin().worker.getAnalysis(key(1)),undefined);
  await first.commit();
  stale.worker.putAnalysis(key(1),true);
  await stale.commit();
  for(const scope of [['other','runtime','editor'],['workshop','next','editor'],['workshop','runtime','neighbor']]) {
    assert.equal(begin(JSON.stringify(scope)).worker.getAnalysis(key(1)),undefined);
  }
  const {worker,snapshot}=begin();
  assert.equal(snapshot.analysis.size,3);
  const copy=worker.getAnalysis(key(1));
  assert.deepEqual(copy.bounds,[0,-0,12.5]);
  copy.placement.id='changed';
  assert.equal(worker.getAnalysis(key(1)).placement.id,'column');
  assert.equal(worker.getAnalysis(key(2)),false);
  assert.equal(worker.getAnalysis(key(3)),true);
  assert.deepEqual(worker.updates().analysisHits,[key(1),key(2),key(3)]);
});

test('analysis admission and eviction bound both the number and size of entries',async t=>{
  const begin=await fixture(t),first=begin();
  for(let i=0;i<2050;i++) first.worker.putAnalysis(key(i),true);
  assert.equal(first.worker.updates().analysisWrites.size,2048);
  await first.commit();
  const next=begin();
  assert.equal(next.worker.getAnalysis(key(0)),true);
  next.worker.putAnalysis(key(2050),false);
  await next.commit();
  const recent=begin();
  assert.equal(recent.worker.getAnalysis(key(0)),true);
  assert.equal(recent.worker.getAnalysis(key(1)),undefined);
  const large='x'.repeat(65000);
  for(let i=0;i<160;i++) recent.worker.putAnalysis(key(3000+i),large);
  assert.equal(recent.worker.updates().analysisWrites.size,129);
  await recent.commit();
  const replace=begin();
  replace.worker.putAnalysis(key(4000),large);
  await replace.commit();
  const end=begin();
  assert.equal(end.worker.getAnalysis(key(3000)),undefined);
  assert.equal(end.worker.getAnalysis(key(4000)),large);
  assert.equal(end.snapshot.analysis.size,129);
});

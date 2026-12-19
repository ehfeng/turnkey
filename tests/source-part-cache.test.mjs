import test from 'node:test';
import assert from 'node:assert/strict';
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
  function begin(scope=owner) {
    const snapshot=cache.snapshot(scope,directory);
    const worker=openPartCache(structuredClone(snapshot));
    return {worker,snapshot,commit:()=>cache.promote(scope,snapshot,worker.updates())};
  }
  return begin;
}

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

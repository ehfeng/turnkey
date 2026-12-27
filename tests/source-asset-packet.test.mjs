import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {createSourceComputeServer} from '../server/source-compute-node.mjs';
import {decodeAssetPacket,encodeAssetPacket,packetByteLimit,packetLimit,smallAssetLimit} from '../server/source-asset-packet.mjs';
import {digest,dispatch,remote,repositoryId,runtimeDigest} from './fixtures/asset-transfer.mjs';

const item=data=>[digest(data),Buffer.from(data)];
const tile=item('porcelain'),glass=item('frosted glass'),stone=item('basalt');
const checkoutCommit='a'.repeat(40),cacheOwner=digest('studio');
function fixture(t) {
  const server=createSourceComputeServer({remotes:{[repositoryId]:remote},runtimeDigest});
  t.after(()=>server.close());
  const request=(path,method,body)=>dispatch(server,new Request('http://fixture'+path,{method,body,duplex:'half'}));
  return async (entries=[tile,glass],overrides={})=>{
    const id=randomUUID(),path='/jobs/'+id;
    const start=await request(path,'POST',JSON.stringify({repositoryId,cacheOwner,checkoutCommit,runtimeDigest,
      retainedAssets:entries.map(([sha])=>sha),assetBatch:1,...overrides}));
    assert.equal(start.status,201);
    return {id,reply:await start.json(),packet:bytes=>request(path+'/assets','PUT',bytes),
      single:([sha,bytes])=>request(path+'/assets/'+sha,'PUT',bytes),
      build:cleanBuild=>request(path+'/build','POST',JSON.stringify({remote,repositoryId,cacheOwner,commit:checkoutCommit,cleanBuild})),
      clear:()=>request(path,'DELETE')};
  };
}

test('asset packets have a bounded, byte-exact, big-endian wire format',()=>{
  const full=Array.from({length:packetLimit},(_,i)=>item(Buffer.alloc(smallAssetLimit,i)));
  const encoded=encodeAssetPacket(full);
  assert.equal(encoded.byteLength,1024*1024+16*68);
  assert.equal(packetByteLimit,encoded.byteLength);
  assert.deepEqual([...encoded.slice(64,68)],[0,1,0,0]);
  assert.equal(new TextDecoder().decode(encoded.slice(0,64)),full[0][0]);
  const sliced=Buffer.concat([Buffer.of(1),encoded]).subarray(1);
  assert.deepEqual([...decodeAssetPacket(sliced)],full);
  for(const entries of [[],[tile,tile],[...full,tile],[item(Buffer.alloc(smallAssetLimit+1))],
    [['A'.repeat(64),tile[1]]],[[tile[0],tile[1].buffer]],[[tile[0]]]])
    assert.throws(()=>encodeAssetPacket(entries),/Invalid input asset packet/);
});

test('only a negotiated missing inventory on a pinned checkout admits packets',async t=>{
  const create=fixture(t);
  for(const overrides of [{checkoutCommit:undefined},{retainedAssets:undefined},{assetBatch:undefined},{assetBatch:true},{assetBatch:2}]) {
    const job=await create([tile],overrides);
    assert.equal(job.reply.assetBatch,undefined);
    assert.equal((await job.packet(encodeAssetPacket([tile]))).status,409);
    await job.clear();
  }
  const job=await create([tile,glass,stone]);
  assert.equal(job.reply.assetBatch,1);
  const bytes=encodeAssetPacket([tile,glass]);
  const stream=new ReadableStream({start(controller) {
    for(const chunk of [bytes.slice(0,66),bytes.slice(66,73),bytes.slice(73)]) controller.enqueue(chunk);
    controller.close();
  }});
  const result=await job.packet(stream);
  assert.equal(result.status,200);
  assert.deepEqual(await result.json(),{id:job.id,assetBatch:1});
  assert.equal((await job.build()).status,409,'a packet cannot hide other missing inputs');
  assert.equal((await job.single(stone)).status,200);
  await job.clear();
  const warm=await create([tile,glass,stone]);
  assert.deepEqual(warm.reply.missingAssets,[]);
  assert.equal((await warm.packet(bytes)).status,409);
  assert.equal((await warm.single(tile)).status,404);
  const other=await create([tile,glass],{cacheOwner:digest('other')});
  assert.deepEqual(other.reply.missingAssets,[tile[0],glass[0]]);
  await other.clear();
});

test('clean input packets require all original bytes and never restore or seed cache entries',async t=>{
  const create=fixture(t),seed=await create([tile]);
  assert.equal((await seed.single(tile)).status,200);
  await seed.clear();
  const freshAssets=[tile[0],glass[0]];
  const fresh=await create([],{retainedAssets:undefined,freshAssets});
  assert.deepEqual(fresh.reply.missingAssets,freshAssets);
  assert.equal((await fresh.build(true)).status,409);
  assert.equal((await fresh.packet(encodeAssetPacket([tile,glass]))).status,200);
  for(const flag of [undefined,false,'true']) assert.equal((await fresh.build(flag)).status,409);
  await fresh.clear();
  const warm=await create();
  assert.deepEqual(warm.reply.missingAssets,[glass[0]]);
  await warm.clear();
});

test('invalid, duplicate and unexpected packet members cancel the job without seeding any cache entries',async t=>{
  const create=fixture(t);
  const valid=encodeAssetPacket([tile,glass]),first=encodeAssetPacket([tile]);
  const badHash=valid.slice(),badLength=valid.slice(),badBytes=valid.slice();
  badHash[0]=255;
  new DataView(badLength.buffer).setUint32(64,smallAssetLimit+1);
  badBytes[badBytes.length-1]^=1;
  for(const packet of [new Uint8Array(),valid.slice(0,-1),Buffer.concat([valid,Buffer.of(0)]),Buffer.concat([first,first]),
    badHash,badLength,badBytes,encodeAssetPacket([tile,stone]),Buffer.alloc(packetByteLimit+1)]) {
    const job=await create();
    assert.deepEqual(job.reply.missingAssets,[tile[0],glass[0]]);
    const result=await job.packet(packet);
    assert.ok(result.status>=400);
    if(packet===badBytes)assert.match((await result.json()).error,/digest mismatch/);
    assert.equal((await job.single(tile)).status,404);
  }
  const last=await create();
  assert.deepEqual(last.reply.missingAssets,[tile[0],glass[0]]);
  await last.clear();
});

test('disjoint concurrent packets can finish in either order but one input cannot be supplied twice',async t=>{
  const create=fixture(t),job=await create();
  const replies=await Promise.all([tile,glass].map(row=>job.packet(encodeAssetPacket([row]))));
  assert.deepEqual(replies.map(r=>r.status),[200,200]);
  assert.equal((await job.packet(encodeAssetPacket([tile]))).status,409);
  assert.equal((await job.single(glass)).status,404);
  const duplicate=await create([stone]);
  const race=await Promise.all([1,2].map(()=>duplicate.packet(encodeAssetPacket([stone]))));
  assert.ok(race.some(r=>r.status===409));
  assert.ok(race.filter(r=>r.ok).length<=1);
  assert.equal((await duplicate.single(stone)).status,404);
});

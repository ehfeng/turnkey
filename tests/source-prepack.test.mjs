import assert from 'node:assert/strict';
import test from 'node:test';
import {digest} from './fixtures/asset-transfer.mjs';
import {decodeAssetPacket,encodeAssetPacket,packetByteLimit,smallAssetLimit} from '../server/source-asset-packet.mjs';
import {prepackInputs,uploadInputs} from '../server/source-transfer.mjs';

function fixture(count=28) {
  const blobs=new Map(),packets=new Map(),reads=[],writes=[],uploads=[];
  for(let i=0;i<count;i++) {
    const bytes=Buffer.from('porch tile '+i);
    blobs.set(digest(bytes),bytes);
  }
  const large=Buffer.alloc(smallAssetLimit+1,123);
  blobs.set(digest(large),large);
  const inputs=[...blobs.keys()];
  const asset=bytes=>bytes?{byteLength:bytes.length,body:new Response(bytes).body}:null;
  const retained={
    async info(hash) {return blobs.has(hash)?{byteLength:blobs.get(hash).length}:null;},
    async verifiedHeads(hashes) {return new Set(hashes.filter(h=>blobs.has(h)));},
    async get(hash) {reads.push(hash);return asset(blobs.get(hash));},
    async putPacket(key,bytes) {writes.push(key);packets.set(key,bytes.slice());},
    async getPacket(key) {reads.push('packet/'+key);return asset(packets.get(key));}
  };
  async function upload(options={}) {
    reads.length=writes.length=uploads.length=0;
    const metrics={};
    await uploadInputs({retained,inputs,batch:true,missing:new Set(inputs),metrics,...options,
      async put(path,body) {
        const records=path ? [[path.slice(1),new Uint8Array(await new Response(body).arrayBuffer())]] : decodeAssetPacket(body);
        for(const [hash,bytes] of records) {
          assert.equal(digest(bytes),hash);
          assert.equal(path!=='',bytes.length>smallAssetLimit || options.batch===false);
          uploads.push(hash);
        }
      }
    });
    return metrics;
  }
  return {retained,inputs,blobs,packets,reads,writes,uploads,upload};
}

test('ingested packets survive input reordering and fresh compute caches, while large blobs stream',async()=>{
  const f=fixture();
  assert.deepEqual(await prepackInputs(f),{packetReads:2,packetWrites:2,packedAssets:0});
  const large=f.inputs.at(-1);
  assert.ok(!f.reads.includes(large));
  assert.deepEqual(await f.upload({inputs:f.inputs.slice().reverse()}),{packetReads:2,packetWrites:0,packedAssets:28});
  assert.equal(f.reads.length,3);
  assert.ok(f.reads.includes(large));
  assert.deepEqual(f.uploads.sort(),f.inputs.slice().sort());
  assert.deepEqual(await prepackInputs(f),{packetReads:2,packetWrites:0,packedAssets:28});
});

test('packets are filled once on first use and skipped for partial hits, warm, disabled and legacy uploads',async()=>{
  const f=fixture();
  assert.equal((await f.upload()).packetWrites,2);
  assert.equal((await f.upload()).packedAssets,28);
  const only=f.inputs[0];
  assert.equal((await f.upload({missing:new Set([only])})).packetReads,0);
  assert.deepEqual(f.reads,[only]);
  assert.deepEqual(f.uploads,[only]);
  assert.equal((await f.upload({missing:new Set()})).packetReads,0);
  assert.deepEqual(f.reads,[]);
  for(const options of [{packs:false},{batch:false},{missing:undefined,batch:false}]) {
    assert.equal((await f.upload(options)).packetReads,0);
    assert.deepEqual(f.reads.sort(),f.inputs.slice().sort());
    assert.deepEqual(f.uploads.sort(),f.inputs.slice().sort());
  }
});

test('corrupt, unrelated or unreadable packets fall back to authenticated originals, and storage failures are nonfatal',async()=>{
  const f=fixture(16);
  await prepackInputs(f);
  const [[key,valid]]=f.packets;
  const tampered=valid.slice();
  tampered[tampered.length-1]^=1;
  const other=Buffer.from('other room');
  const unexpected=encodeAssetPacket([...decodeAssetPacket(valid)].slice(1).concat([[digest(other),other]]));
  for(const invalid of [undefined,tampered,valid.slice(0,-1),unexpected,new Uint8Array(packetByteLimit+1)]) {
    f.packets.set(key,invalid);
    assert.deepEqual(await f.upload(),{packetReads:1,packetWrites:1,packedAssets:0});
    assert.deepEqual(f.packets.get(key),valid);
    assert.deepEqual(f.uploads.sort(),f.inputs.slice().sort());
  }
  f.retained.getPacket=f.retained.putPacket=async()=>{throw Error('unavailable');};
  assert.deepEqual(await f.upload(),{packetReads:1,packetWrites:0,packedAssets:0});
  assert.deepEqual(f.uploads.sort(),f.inputs.slice().sort());
});

test('a packet never proves permission or replaces a missing original',async()=>{
  for(const change of [
    f=>{f.retained.verifiedHeads=undefined;},
    f=>{f.retained.verifiedHeads=async()=>new Set(f.inputs.slice(1));},
    f=>{f.retained.verifiedHeads=async()=>{throw Error('listing unavailable');};},
    f=>{f.retained.info=()=>null;},
    f=>{f.retained.info=undefined;}
  ]) {
    const f=fixture();
    await prepackInputs(f);
    change(f);
    assert.equal((await f.upload()).packetReads,0);
    assert.deepEqual(f.reads.sort(),f.inputs.slice().sort());
  }
  const f=fixture();
  await prepackInputs(f);
  f.blobs.delete(f.inputs[0]);
  await assert.rejects(f.upload(),/no longer retained/);
  assert.ok(f.reads.every(key=>!key.startsWith('packet/')));
  assert.ok(!f.uploads.includes(f.inputs[0]));
});

test('a corrupted original cannot populate the packet cache',async()=>{
  const f=fixture(16);
  f.blobs.get(f.inputs[0])[0]^=1;
  await assert.rejects(f.upload(),/digest mismatch/);
  assert.equal(f.packets.size,0);
});

test('custom stores can provide bounded binary inputs and packets without streams',async()=>{
  const f=fixture(16);
  const get=f.retained.get;
  f.retained.get=async hash=>{
    const asset=await get(hash);
    if(asset.byteLength<=smallAssetLimit) asset.body=f.blobs.get(hash);
    return asset;
  };
  assert.equal((await f.upload()).packetWrites,1);
  f.retained.getPacket=async key=>{
    const packet=f.packets.get(key);
    return {byteLength:packet.length,body:packet.buffer};
  };
  assert.equal((await f.upload()).packedAssets,16);
});

test('ingest and cold transfer share a four-lane bound on storage I/O',async()=>{
  const f=fixture(104);
  let pending=0,peak=0;
  for(const method of ['get','getPacket','putPacket']) {
    const original=f.retained[method];
    f.retained[method]=async(...args)=>{
      peak=Math.max(peak,++pending);
      try {
        await new Promise(resolve=>setImmediate(resolve));
        return await original(...args);
      } finally {pending--;}
    };
  }
  await prepackInputs(f);
  assert.ok(peak>0 && peak<=4);
  peak=0;
  await f.upload();
  assert.ok(peak>0 && peak<=4);
  assert.deepEqual(f.uploads.sort(),f.inputs.slice().sort());
});

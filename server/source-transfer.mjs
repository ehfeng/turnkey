import {sha256Hex} from '../shared/digest.mjs';
import {decodeAssetPacket,encodeAssetPacket,packetByteLimit,packetLimit,smallAssetLimit} from './source-asset-packet.mjs';

// Leave room for checkout and other requests on the Worker's connection pool.
// Drain in-flight transfers before a job (or its Git credential) can be removed.
export async function transferBatch(items,transfer,restoreJob) {
  const queue=[...items];
  let next=0,failed=false;
  async function run() {
    while(!failed && next<queue.length) {
      try {await transfer(queue[next++]);}
      catch(error) {failed=true;throw error;}
    }
  }
  // A cold part restore can hold a storage stream and a compute request.
  // Give it one of the four lanes, then reclaim that lane immediately.
  const workers=Array.from({length:Math.min(queue.length,restoreJob?3:4)},run);
  if(restoreJob && queue.length>3) workers.push(restoreJob.then(run));
  const results=await Promise.allSettled(workers);
  const failure=results.find(row=>row.status==='rejected');
  if(failure) throw failure.reason;
}

async function readSmall(body,size) {
  if(body instanceof ArrayBuffer || body instanceof Uint8Array) {
    if(body.byteLength!==size) throw Error('Incomplete retained input.');
    return new Uint8Array(body);
  }
  const data=new Uint8Array(size);
  let offset=0;
  for await(const bytes of body) {
    data.set(bytes,offset);
    offset+=bytes.length;
  }
  if(offset!==size) throw Error('Incomplete retained input.');
  return data;
}

// Packets are a project-local read optimization. They cannot establish either
// ownership or availability of an original. Only plan a packet when the
// registry and storage listing still account for every requested blob.
async function packetPlan(retained,inputs,verifiedHeads) {
  if(typeof retained.getPacket!=='function' || typeof retained.verifiedHeads!=='function' ||
    typeof retained.info!=='function' || inputs.length<2 || new Set(inputs).size!==inputs.length) return;
  try {
    const verified=verifiedHeads ?? await retained.verifiedHeads(inputs);
    if(!inputs.every(hash=>verified?.has(hash))) return;
    const registered=retained.registeredSizes?.(inputs);
    const sizes=new Map(),large=[];
    for(const hash of inputs) {
      const size=registered ? registered.get(hash) : (await retained.info(hash))?.byteLength;
      if(!Number.isSafeInteger(size) || size<0) return;
      if(size>0 && size<=smallAssetLimit) sizes.set(hash,size);
      else large.push(hash);
    }
    const small=[...sizes.keys()].sort(),groups=[];
    if(small.length<2) return;
    for(let i=0;i<small.length;) {
      // Keep the negotiated packet transport even for the tail. Borrow a
      // member from its neighbor if it would otherwise contain just one.
      const count=small.length-i===packetLimit+1?packetLimit-1:packetLimit;
      groups.push(small.slice(i,i+count));
      i+=count;
    }
    return {sizes,groups,large};
  } catch { /* Listing and metadata are optional. Fall back to direct reads. */ }
}

async function cachedPacket(retained,key,group,sizes) {
  try {
    const item=await retained.getPacket(key);
    if(!item) return;
    const size=item.byteLength;
    if(!Number.isSafeInteger(size) || size<=0 || size>packetByteLimit) {
      await item.body?.cancel?.();
      return;
    }
    const bytes=await readSmall(item.body,size);
    const entries=decodeAssetPacket(bytes);
    if(entries.size!==group.length) return;
    for(const hash of group) {
      const data=entries.get(hash);
      if(data?.length!==sizes.get(hash) || await sha256Hex(data)!==hash) return;
    }
    return bytes;
  } catch { /* A missing, stale or damaged packet is a cache miss. */ }
}

async function packetFor(retained,group,sizes,metrics) {
  // The format version and sorted content identities survive runtime upgrades.
  const key=await sha256Hex(new TextEncoder().encode('asset-packet-v1:'+group.join(',')));
  metrics.packetReads++;
  const cached=await cachedPacket(retained,key,group,sizes);
  if(cached) {
    metrics.packedAssets+=group.length;
    return cached;
  }
  // Read sequentially within each lane. Nested parallel transfers could hold
  // all the Worker's connections while waiting for a packet to fill.
  const entries=[];
  for(const hash of group) {
    const asset=await retained.get(hash);
    if(!asset) throw Error('A requested input is no longer retained by this project.');
    const bytes=await readSmall(asset.body,sizes.get(hash));
    if(await sha256Hex(bytes)!==hash) throw Error('Retained input digest mismatch.');
    entries.push([hash,bytes]);
  }
  const packet=encodeAssetPacket(entries);
  if(typeof retained.putPacket==='function') {
    try {
      await retained.putPacket(key,packet);
      metrics.packetWrites++;
    } catch { /* Upload the verified bytes even if caching is unavailable. */ }
  }
  return packet;
}

function resetCounts(metrics) {
  metrics.packedAssets=metrics.packetReads=metrics.packetWrites=0;
}

// Optional ingest step. Existing projects can instead fill packets during
// their first negotiated all-miss upload.
export async function prepackInputs({retained,inputs,metrics={}}) {
  resetCounts(metrics);
  if(typeof retained.putPacket!=='function') return metrics;
  const plan=await packetPlan(retained,[...inputs]);
  if(plan) await transferBatch(plan.groups,group=>packetFor(retained,group,plan.sizes,metrics));
  return metrics;
}

export async function uploadInputs({retained,inputs,missing,batch,put,packs=true,metrics={},verifiedHeads,restoreJob}) {
  resetCounts(metrics);
  if(packs && batch && missing?.size===inputs.length && inputs.every(hash=>missing.has(hash))) {
    const plan=await packetPlan(retained,inputs,verifiedHeads);
    if(plan) {
      await transferBatch([...plan.groups,...plan.large],async item=>{
        if(Array.isArray(item)) await put('',await packetFor(retained,item,plan.sizes,metrics));
        else {
          const asset=await retained.get(item);
          if(!asset) throw Error('A requested input is no longer retained by this project.');
          await put('/'+item,asset.body);
        }
      },restoreJob);
      return;
    }
  }
  const hits=missing ? inputs.filter(hash=>!missing.has(hash)) : [];
  const verified=hits.length && (verifiedHeads ?? await retained.verifiedHeads?.(hits));
  // At most one partially filled packet plus one per active transfer. Large
  // inputs keep streaming end-to-end and never enter a packet.
  let packet=[];
  async function flush() {
    if(!packet.length) return;
    const entries=packet;
    packet=[];
    await put('',encodeAssetPacket(entries));
  }
  await transferBatch(inputs,async hash=>{
    const hit=missing && !missing.has(hash);
    if(hit && verified?.has(hash)) return;
    const asset=await retained.get(hash,hit?{headOnly:true}:undefined);
    if(missing && !asset) throw Error('A requested input is no longer retained by this project.');
    if(!asset || hit) return;
    const size=asset.byteLength;
    if(batch && Number.isSafeInteger(size) && size>0 && size<=smallAssetLimit && asset.body?.getReader) {
      const bytes=await readSmall(asset.body,size);
      packet.push([hash,bytes]);
      if(packet.length===packetLimit) await flush();
    } else await put('/'+hash,asset.body);
  },restoreJob);
  await flush();
}

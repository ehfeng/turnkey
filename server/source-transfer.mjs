import {encodeAssetPacket,packetLimit,smallAssetLimit} from './source-asset-packet.mjs';

// Leave room for checkout and other requests on the Worker's connection pool.
// Drain in-flight transfers before a job (or its Git credential) can be removed.
export async function transferBatch(items,transfer) {
  const queue=[...items];
  let next=0,failed=false;
  async function run() {
    while(!failed && next<queue.length) {
      try {await transfer(queue[next++]);}
      catch(error) {failed=true;throw error;}
    }
  }
  const results=await Promise.allSettled(Array.from({length:Math.min(queue.length,4)},run));
  const failure=results.find(row=>row.status==='rejected');
  if(failure) throw failure.reason;
}

async function readSmall(body,size) {
  const data=new Uint8Array(size);
  let offset=0;
  for await(const bytes of body) {
    data.set(bytes,offset);
    offset+=bytes.length;
  }
  if(offset!==size) throw Error('Incomplete retained input.');
  return data;
}

export async function uploadInputs({retained,inputs,missing,batch,put}) {
  const hits=missing ? inputs.filter(hash=>!missing.has(hash)) : [];
  const verified=hits.length && await retained.verifiedHeads?.(hits);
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
  });
  await flush();
}

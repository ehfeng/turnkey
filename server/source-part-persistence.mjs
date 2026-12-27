// One private index per editor, pointing only to already retained geometry.
// The index can be replaced or evicted. Each referenced file is immutable.
// Never persist V8 data, validation reports or local paths in this format.
const hash=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const encoder=new TextEncoder();
export const partLimits=Object.freeze({entries:128,bytes:256*1024*1024,item:48*1024*1024,header:12*1024});
const indexLimit=32*1024;
const bufferedLimit=256*1024;
const signingKey=secret=>crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
async function sign(key,message) {
  const bytes=new Uint8Array(await crypto.subtle.sign('HMAC',key,encoder.encode(message)));
  return Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
}

// Give compute a private namespace without giving it the preview secret.
// Neither the coordinator nor compute returns this key to a tool caller.
export async function partGrant({prefix,secret,cacheOwner,repositoryId,runtimeDigest}) {
  if(!prefix || !repositoryId || !hash(cacheOwner) || !hash(runtimeDigest) ||
      typeof secret!=='string' || secret.length<32) return;
  try {
    return await sign(await signingKey(secret),JSON.stringify(['turnkey-part-grant-v1',prefix,cacheOwner,repositoryId,runtimeDigest]));
  } catch { /* An unavailable signing key disables persistence. */ }
}

export const partMessage=(job,scope,group)=>JSON.stringify(['turnkey-part-transfer-v1',job,scope,group]);

export function validPartGroup(group) {
  const {keys,digest,size}=group??{};
  return Array.isArray(keys) && keys.length>0 && keys.length<=partLimits.entries &&
    keys.every(hash) && new Set(keys).size===keys.length && (digest===null ? size===0 :
      hash(digest) && Number.isSafeInteger(size) && size>0 && size<=partLimits.item);
}

function validManifest(groups,files) {
  if(!Array.isArray(groups) || !groups.length || groups.length>partLimits.entries) return false;
  const seen=new Set();
  let bytes=0;
  for(const group of groups) {
    if(!validPartGroup(group)) return false;
    const {keys,digest,size}=group;
    if(files && digest && files['blobs/'+digest]!==digest) return false;
    bytes+=keys.length*(size||1);
    if(bytes>partLimits.bytes || seen.size+keys.length>partLimits.entries) return false;
    for(const key of keys) {
      if(seen.has(key)) return false;
      seen.add(key);
    }
  }
  return true;
}

// The private coordinator authenticates the compiler's index. Neither the
// cache key nor a hash of user-supplied output bytes can grant provenance.
async function binding({bucket,prefix,secret,scope,cacheOwner}) {
  if(typeof bucket?.get!=='function' || !hash(scope) || !hash(cacheOwner) ||
      typeof secret!=='string' || secret.length<32) return;
  const key=await signingKey(secret);
  const name=prefix+'prepared/v1/'+cacheOwner;
  const message=manifest=>encoder.encode(JSON.stringify(['turnkey-prepared-v1',name,scope,manifest]));
  return {name,key,message};
}

// Bound the optional wait. An outstanding storage request may still settle
// later, so check the deadline again before forwarding or starting more I/O.
async function optional(ms,run,completed=()=>0) {
  let timer,expired=false;
  const timeout=new Promise(resolve=>{timer=setTimeout(()=>{expired=true;resolve(completed());},ms);});
  try {return await Promise.race([timeout,run(()=>expired)]);}
  catch {return 0;}
  finally {clearTimeout(timer);}
}

export function saveParts(options) {
  return optional(1000,async expired=>{
    const {manifest,files,bucket}=options;
    if(!files || !validManifest(manifest,files)) return 0;
    const index=await binding(options);
    if(!index) return 0;
    const bytes=encoder.encode(JSON.stringify(manifest));
    if(bytes.length+32>indexLimit) return 0;
    const signed=new Uint8Array(32+bytes.length);
    signed.set(new Uint8Array(await crypto.subtle.sign('HMAC',index.key,index.message(manifest))));
    signed.set(bytes,32);
    if(expired()) return 0;
    await bucket.put(index.name,signed);
    return manifest.reduce((n,group)=>n+group.keys.length,0);
  });
}

async function readIndex(object) {
  if(!object?.body) return;
  if(object.size>indexLimit) {await object.body.cancel();return;}
  const data=new Uint8Array(indexLimit);
  let offset=0;
  for await(const chunk of object.body) {
    if(offset+chunk.length>indexLimit) return;
    data.set(chunk,offset);
    offset+=chunk.length;
  }
  if(offset<=32) return;
  return {signature:data.subarray(0,32),manifest:JSON.parse(new TextDecoder().decode(data.subarray(32,offset)))};
}

async function packet({bucket,prefix,scope,job},group,key,expired) {
  const signature=await sign(key,partMessage(job,scope,group));
  if(expired()) return;
  const header=encoder.encode(JSON.stringify([scope,group,signature])+'\n');
  if(!group.digest) return header;
  const object=await bucket.get(prefix+'files/'+group.digest);
  if(!object?.body) return;
  if(expired() || (object.size!==undefined && object.size!==group.size)) {
    await object.body.cancel();
    return;
  }
  // Fully release a small GET before starting a PUT. Enforce the signed
  // length even when the storage adapter doesn't advertise a size.
  if(group.size<=bufferedLimit) {
    const bytes=new Uint8Array(header.length+group.size);
    bytes.set(header);
    let offset=header.length;
    for await(const chunk of object.body) {
      if(expired() || offset+chunk.length>bytes.length) return;
      bytes.set(chunk,offset);
      offset+=chunk.length;
    }
    return offset===bytes.length ? bytes : undefined;
  }
  // A large GET streams directly to compute with backpressure.
  const reader=object.body.getReader();
  return new ReadableStream({
    start(controller){controller.enqueue(header);},
    async pull(controller) {
      const {done,value}=await reader.read();
      if(done) controller.close();
      else controller.enqueue(value);
    },
    cancel(){return reader.cancel();}
  });
}

export function restoreParts(options) {
  let count=0;
  return optional(3000,async expired=>{
    const {bucket,call,job,partGrant}=options;
    if(!job || !hash(partGrant)) return 0;
    const index=await binding(options);
    if(!index || expired()) return 0;
    const item=await readIndex(await bucket.get(index.name));
    if(!item || !validManifest(item.manifest) ||
        !await crypto.subtle.verify('HMAC',index.key,item.signature,index.message(item.manifest))) return 0;
    const key=await signingKey(partGrant);
    let writes=Promise.resolve();
    async function transfer(group) {
      try {
        const body=await packet(options,group,key,expired);
        if(!body) return;
        // Compute accepts one packet at a time. An individual failure must
        // leave the queue usable for the remaining independent groups.
        writes=writes.then(async()=>{
          if(expired()) return;
          const {restored}=await (await call('jobs/'+job+'/parts',body,'PUT')).json();
          if(Number.isSafeInteger(restored) && restored>0 && restored<=group.keys.length) count+=restored;
        }).catch(()=>{});
        await writes;
      } catch { /* A miss runs the original builder. */ }
    }
    // At most two connections. One large streaming GET + PUT, or two
    // small lanes each holding a GET, a bounded buffer or a PUT.
    const small=[];
    for(const group of item.manifest.sort((a,b)=>(b.size||Infinity)-(a.size||Infinity))) {
      if(expired()) break;
      if(group.size && group.size<=bufferedLimit) small.push(group);
      else await transfer(group);
    }
    const pending=small.values();
    async function lane() {
      for(const group of pending) {
        if(expired()) break;
        await transfer(group);
      }
    }
    await Promise.all([lane(),lane()]);
    return count;
  },()=>count);
}

// Private to one compute server. The project/runtime container selects its
// repository; neither guest code nor the HTTP client supplies cache paths.
import {createHash,createHmac,randomUUID,timingSafeEqual} from 'node:crypto';
import {mkdtemp,readFile,rename,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deserialize,serialize} from 'node:v8';
import {partLimits,partMessage,validPartGroup} from './source-part-persistence.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const validKey=key=>typeof key==='string' && /^[a-f0-9]{64}$/.test(key);
const {entries:maxEntries,bytes:maxBytes,item:maxItem}=partLimits;
const stagedPath=(directory,key)=>join(directory,'part-'+key);
const unchangedMarker=Buffer.from([0]);
const maxAnalyses=2048,maxAnalysisBytes=8*1024*1024,maxAnalysisItem=64*1024;
const analysisSize=data=>typeof data==='boolean'?1:data instanceof Uint8Array?data.byteLength:0;

// Worker-side cache. Read only the snapshot from the trusted parent and
// stage misses inside this job so failure, timeout and DELETE discard them.
export function openPartCache({directory,entries,analysis=new Map(),draftRoomId,draftScope}) {
  const hits=new Set(),staged=[],reserved=new Set();
  const analysisHits=new Set(),analysisWrites=new Map();
  let bytes=0,analysisBytes=0;
  async function verified(entry) {
    if((await stat(entry.path)).size!==entry.size) return null;
    const data=await readFile(entry.path);
    return data.length===entry.size && digest(data)===entry.digest ? data : null;
  }
  async function stage(key,format,data) {
    if(!validKey(key) || reserved.has(key) || reserved.size>=maxEntries) return;
    try {
      const size=Buffer.byteLength(data);
      if(!size || size>maxItem || bytes+size>maxBytes) return;
      const hash=digest(data);
      reserved.add(key);
      bytes+=size;
      await writeFile(stagedPath(directory,key),data,{flag:'wx',mode:0o600});
      staged.push({key,format,size,digest:hash});
    } catch {} // Optional storage must not fail an otherwise valid build.
  }
  return {
    draftRoomId,draftPreview:Boolean(draftScope),
    async get(key) {
      const entry=entries.get(key);
      if(entry?.format!=='raw') return null;
      try {
        const data=await verified(entry);
        if(!data) return null;
        const doc=JSON.parse(data);
        hits.add(key);
        return doc;
      } catch {return null;}
    },
    async put(key,document) {
      try {await stage(key,'raw',JSON.stringify(document));} catch {}
    },
    // Only the trusted compiler assigns a format. A builder can return any
    // JSON object, including one that looks like an unchanged marker.
    async getPrepared(key) {
      const entry=entries.get(key);
      if(entry?.format!=='canonical' && entry?.format!=='unchanged') return null;
      try {
        const bytes=await verified(entry);
        const unchanged=entry.format==='unchanged';
        if(!bytes || (unchanged && !bytes.equals(unchangedMarker))) return null;
        hits.add(key);
        return unchanged ? {unchanged} : {unchanged,bytes,digest:entry.digest};
      } catch {return null;}
    },
    async putPrepared(key,{unchanged,bytes}) {
      if(unchanged===true) await stage(key,'unchanged',unchangedMarker);
      else if(unchanged===false && bytes instanceof Uint8Array) await stage(key,'canonical',bytes);
    },
    // Analyses never go to disk or the guest runtime. Encoding non-boolean
    // values preserves exact numbers, bounds storage and isolates mutations.
    getAnalysis(key) {
      const entry=analysis.get(key);
      if(!entry) return;
      try {
        const value=typeof entry.data==='boolean'?entry.data:deserialize(entry.data);
        analysisHits.add(key);
        return value;
      } catch {return;}
    },
    putAnalysis(key,value,kind) {
      if(!validKey(key) || value===undefined || analysisWrites.has(key) || analysisWrites.size>=maxAnalyses) return;
      try {
        const data=typeof value==='boolean'?value:serialize(value);
        const size=analysisSize(data);
        if(size>maxAnalysisItem || analysisBytes+size>maxAnalysisBytes) return;
        analysisWrites.set(key,{data,documentCheck:kind==='validated' && value===true});
        analysisBytes+=size;
      } catch {} // Uncacheable data is still usable in this build.
    },
    updates:()=>({hits:[...hits],staged,analysisHits:[...analysisHits],analysisWrites})
  };
}

// This endpoint is private to the trusted coordinator, which authenticates
// the index before sending any keys. Independently bind each packet to the
// negotiated scope and check its exact bytes before touching the live cache.
async function readPacket(stream,scope,job,partGrant) {
  const header=Buffer.alloc(partLimits.header);
  let length=0,group,offset=0,data;
  for await(let chunk of stream) {
    if(!group) {
      const newline=chunk.indexOf(10),n=newline<0?chunk.length:newline;
      if(length+n>header.length) return;
      header.set(chunk.subarray(0,n),length);
      length+=n;
      if(newline<0) continue;
      const [binding,description,signature]=JSON.parse(header.toString('utf8',0,length));
      if(binding!==scope || !validPartGroup(description) || !validKey(signature)) return;
      const expected=createHmac('sha256',partGrant).update(partMessage(job,scope,description)).digest();
      if(!timingSafeEqual(expected,Buffer.from(signature,'hex'))) return;
      group=description;
      data=Buffer.allocUnsafe(group.size);
      chunk=chunk.subarray(n+1);
    }
    if(offset+chunk.length>data.length) return;
    data.set(chunk,offset);
    offset+=chunk.length;
  }
  if(!group || offset!==data.length || (group.digest && digest(data)!==group.digest)) return;
  return {keys:group.keys,data:group.digest?data:unchangedMarker,format:group.digest?'canonical':'unchanged',
    hash:group.digest??digest(unchangedMarker)};
}

export function createPartCache() {
  const entries=new Map(),analyses=new Map();
  const attempted=new Set();
  let bytes=0,analysisBytes=0,root,closed=false,tail=Promise.resolve();
  function enqueue(fn) {
    tail=tail.then(fn).catch(()=>{});
    return tail;
  }
  async function drop(id) {
    const item=entries.get(id);
    if(!item) return;
    await rm(item.path,{force:true});
    entries.delete(id);
    bytes-=item.size;
  }
  return {
    persistence(scope,policy,{job,partGrant}={}) {
      if(!validKey(partGrant) || !job) return;
      const binding=digest(JSON.stringify(['prepared-v1',scope,policy]));
      const restore=!attempted.has(binding) && !closed;
      attempted.add(binding);
      if(attempted.size>maxEntries) attempted.delete(attempted.values().next().value);
      let receiving=false,remaining=maxEntries,budget=maxBytes;
      return {
        scope:binding,restore,
        manifest(files,updates) {
          // Only strict prepared outputs touched by this build can be
          // exported. A warm hit alone needs no write to remote storage.
          if(!files || !updates?.staged?.length) return [];
          const groups=new Map();
          for(const key of new Set([...updates.hits,...updates.staged.map(row=>row.key)])) {
            const entry=entries.get(JSON.stringify([scope,key]));
            if(!entry?.strict) continue;
            const unchanged=entry.format==='unchanged';
            if(!unchanged && (entry.format!=='canonical' || files['blobs/'+entry.digest]!==entry.digest)) continue;
            const hash=unchanged?null:entry.digest;
            if(!groups.has(hash)) groups.set(hash,{keys:[],digest:hash,size:unchanged?0:entry.size});
            groups.get(hash).keys.push(key);
          }
          return [...groups.values()];
        },
        async receive(stream) {
          if(!restore || closed || receiving || remaining<=0) return 0;
          receiving=true;
          let restored=0;
          try {
            const packet=await readPacket(stream,binding,job,partGrant);
            if(!packet) return 0;
            const {keys,data,format,hash}=packet;
            remaining-=keys.length;
            budget-=keys.length*data.length;
            if(remaining<0 || budget<0) return 0;
            await enqueue(async()=>{
              // A late or concurrent cold restore cannot evict or replace
              // a newer local result. All restored entries are ordinary hits
              // on the next snapshot, with the usual read-time verification.
              for(const key of keys) {
                if(closed || entries.size>=maxEntries || bytes+data.length>maxBytes) break;
                const id=JSON.stringify([scope,key]);
                if(entries.has(id)) continue;
                root??=await mkdtemp(join(tmpdir(),'turnkey-parts-'));
                const path=join(root,randomUUID());
                await writeFile(path,data,{flag:'wx',mode:0o600});
                entries.set(id,{scope,key,path,format,size:data.length,digest:hash,strict:true});
                bytes+=data.length;
                restored++;
              }
            });
          } catch { /* Rebuild on malformed input or unavailable storage. */ }
          finally {receiving=false;}
          return restored;
        }
      };
    },
    snapshot(scope,directory,draftRoomId,draftPreview=false) {
      // Drafts may consume strict geometry. Draft-only entries stay separate
      // across rooms, whole-house previews and every strict/review build.
      const draftScope=draftRoomId ? JSON.stringify([scope,'room',draftRoomId]) :
        draftPreview ? JSON.stringify([scope,'house']) : undefined;
      const selected=new Map();
      if(draftScope) for(const entry of entries.values()) if(entry.scope===draftScope) selected.set(entry.key,entry);
      for(const entry of entries.values()) if(entry.scope===scope) selected.set(entry.key,entry);
      const analysis=new Map();
      // Only a strict check of the exact document bytes can help a draft.
      // Keep measurements, projections and other analyses in strict builds.
      for(const item of analyses.values()) {
        if(item.scope===scope && (!draftScope || item.documentCheck)) analysis.set(item.key,item);
      }
      return {scope,directory,entries:selected,analysis,draftRoomId,draftScope};
    },
    promote(scope,snapshot,updates,strictValidated=false) {
      return enqueue(async()=>{
        if(closed || !updates || snapshot.scope!==scope) return;
        // A complete, strictly validated house can publish its new writes as
        // before. Hits never move between scopes.
        const target=strictValidated && !snapshot.draftRoomId ? scope : snapshot.draftScope || scope;
        for(const key of updates.hits) {
          const id=JSON.stringify([snapshot.entries.get(key)?.scope,key]),entry=entries.get(id);
          if(entry && entry===snapshot.entries.get(key)) {
            entries.delete(id);
            entries.set(id,entry);
          }
        }
        for(const {key,format,size,digest} of updates.staged) {
          if(!validKey(key)||!validKey(digest)||!Number.isSafeInteger(size)||size<1||size>maxItem) continue;
          if(!['raw','canonical','unchanged'].includes(format) || (target!==scope && format==='raw')) continue;
          const id=JSON.stringify([target,key]);
          const source=stagedPath(snapshot.directory,key);
          if((await stat(source)).size!==size) continue;
          root??=await mkdtemp(join(tmpdir(),'turnkey-parts-'));
          await drop(id);
          while(entries.size>=maxEntries || bytes+size>maxBytes) await drop(entries.keys().next().value);
          // Use a unique destination so an older reader can never open a
          // replacement through its snapshot. Concurrent eviction is a miss.
          const path=join(root,randomUUID());
          await rename(source,path);
          entries.set(id,{scope:target,key,path,format,size,digest,strict:strictValidated===true && target===scope});
          bytes+=size;
        }
        if(target!==scope) return; // Draft-only jobs never publish analyses.
        for(const key of updates.analysisHits??[]) {
          const id=JSON.stringify([scope,key]),item=analyses.get(id);
          if(item && item===snapshot.analysis.get(key)) {
            analyses.delete(id);
            analyses.set(id,item);
          }
        }
        for(const [key,{data,documentCheck}] of updates.analysisWrites??[]) {
          const size=analysisSize(data);
          if(!validKey(key)||!size||size>maxAnalysisItem) continue;
          if(documentCheck && (strictValidated!==true || data!==true)) continue;
          const id=JSON.stringify([scope,key]),prior=analyses.get(id);
          // A later writer may already have populated this key.
          if(prior && prior!==snapshot.analysis.get(key)) continue;
          if(prior) {
            analyses.delete(id);
            analysisBytes-=analysisSize(prior.data);
          }
          while(analyses.size>=maxAnalyses || analysisBytes+size>maxAnalysisBytes) {
            const oldest=analyses.keys().next().value;
            analysisBytes-=analysisSize(analyses.get(oldest).data);
            analyses.delete(oldest);
          }
          analyses.set(id,{scope,key,data,documentCheck});
          analysisBytes+=size;
        }
      });
    },
    close() {
      closed=true;
      return enqueue(async()=>{
        entries.clear();
        analyses.clear();
        if(root) await rm(root,{recursive:true,force:true});
      });
    }
  };
}

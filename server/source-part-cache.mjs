// Private to one compute server. The project/runtime container selects its
// repository; neither guest code nor the HTTP client supplies cache paths.
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rename,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {deserialize,serialize} from 'node:v8';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const validKey=key=>typeof key==='string' && /^[a-f0-9]{64}$/.test(key);
const maxEntries=128,maxBytes=256*1024*1024,maxItem=48*1024*1024;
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

export function createPartCache() {
  const entries=new Map(),analyses=new Map();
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
          entries.set(id,{scope:target,key,path,format,size,digest});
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

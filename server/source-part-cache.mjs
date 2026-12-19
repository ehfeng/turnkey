// Private to one compute server. The project/runtime container selects its
// repository; neither guest code nor the HTTP client supplies cache paths.
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp,readFile,rename,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const validKey=key=>typeof key==='string' && /^[a-f0-9]{64}$/.test(key);
const maxEntries=128,maxBytes=256*1024*1024,maxItem=48*1024*1024;
const stagedPath=(directory,key)=>join(directory,'part-'+key);

// Worker-side cache. Read only the snapshot from the trusted parent and
// stage misses inside this job so failure, timeout and DELETE discard them.
export function openPartCache({directory,entries}) {
  const hits=new Set(),staged=[],reserved=new Set();
  let bytes=0;
  return {
    async get(key) {
      const entry=entries.get(key);
      if(!entry) return null;
      try {
        if((await stat(entry.path)).size!==entry.size) return null;
        const data=await readFile(entry.path);
        if(data.length!==entry.size || digest(data)!==entry.digest) return null;
        const doc=JSON.parse(data);
        hits.add(key);
        return doc;
      } catch {return null;}
    },
    async put(key,document) {
      if(!validKey(key) || reserved.has(key) || reserved.size>=maxEntries || bytes>=maxBytes) return;
      try {
        const json=JSON.stringify(document),size=Buffer.byteLength(json);
        if(size>maxItem || bytes+size>maxBytes) return;
        reserved.add(key);
        bytes+=size;
        await writeFile(stagedPath(directory,key),json,{flag:'wx',mode:0o600});
        staged.push({key,size,digest:digest(json)});
      } catch {} // Optional storage must not fail an otherwise valid build.
    },
    updates:()=>({hits:[...hits],staged})
  };
}

export function createPartCache() {
  const entries=new Map();
  let bytes=0,root,closed=false,tail=Promise.resolve();
  function serialize(fn) {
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
    snapshot(scope,directory) {
      const selected=new Map();
      for(const entry of entries.values()) if(entry.scope===scope) selected.set(entry.key,entry);
      return {scope,directory,entries:selected};
    },
    promote(scope,snapshot,updates) {
      return serialize(async()=>{
        if(closed || !updates || snapshot.scope!==scope) return;
        for(const key of updates.hits) {
          const id=JSON.stringify([scope,key]),entry=entries.get(id);
          if(entry && entry===snapshot.entries.get(key)) {
            entries.delete(id);
            entries.set(id,entry);
          }
        }
        for(const {key,size,digest} of updates.staged) {
          if(!validKey(key)||!validKey(digest)||!Number.isSafeInteger(size)||size<1||size>maxItem) continue;
          const id=JSON.stringify([scope,key]);
          const source=stagedPath(snapshot.directory,key);
          if((await stat(source)).size!==size) continue;
          root??=await mkdtemp(join(tmpdir(),'turnkey-parts-'));
          await drop(id);
          while(entries.size>=maxEntries || bytes+size>maxBytes) await drop(entries.keys().next().value);
          // Use a unique destination so an older reader can never open a
          // replacement through its snapshot. Concurrent eviction is a miss.
          const path=join(root,randomUUID());
          await rename(source,path);
          entries.set(id,{scope,key,path,size,digest});
          bytes+=size;
        }
      });
    },
    close() {
      closed=true;
      return serialize(async()=>{
        entries.clear();
        if(root) await rm(root,{recursive:true,force:true});
      });
    }
  };
}

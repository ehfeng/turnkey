// Private to one compute server. The coordinator selects retained inputs,
// and each job still receives independent files in its own blobs directory.
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream,createWriteStream} from 'node:fs';
import {link,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';

const maxAssetBytes=128*1024*1024;

// Network uploads and local hits must pass the same checks before use.
export async function writeInputAsset(stream,path,sha) {
  const digest=createHash('sha256');
  let size=0;
  const verify=new Transform({transform(chunk,enc,cb) {
    size+=chunk.length;
    if(size>maxAssetBytes) return cb(new Error('Build input asset exceeds the size limit.'));
    digest.update(chunk);cb(null,chunk);
  }});
  await pipeline(stream,verify,createWriteStream(path,{flags:'wx',mode:0o600}));
  if(digest.digest('hex')!==sha) throw Error('Input digest mismatch.');
  return size;
}

export function createInputAssetCache({maxBytes=256*1024*1024,maxEntries=512,parent=tmpdir()}={}) {
  const entries=new Map();
  let root,bytes=0,closed=false,pending=Promise.resolve();
  // Serialize cache writes and eviction. Readers never wait on another job's
  // upload. A unique path per entry makes eviction during a read a safe miss.
  const enqueue=work=>pending=pending.then(work).catch(()=>{});
  async function drop(key) {
    const entry=entries.get(key);
    await rm(entry.path,{force:true});
    entries.delete(key);
    bytes-=entry.size;
  }
  return {
    remember(scope,sha,source,size) {
      if(closed || size>maxBytes || !maxEntries) return;
      const key=JSON.stringify([scope,sha]);
      return enqueue(async()=>{
        if(entries.has(key)) return;
        root??=await mkdtemp(join(parent,'turnkey-inputs-'));
        while(entries.size>=maxEntries || bytes+size>maxBytes) await drop(entries.keys().next().value);
        const path=join(root,randomUUID());
        // An upload is immutable once verified. Keep it after job cleanup
        // without recopying it. Each consumer verifies a fresh private copy.
        await link(source,path);
        entries.set(key,{path,size});
        bytes+=size;
      });
    },
    async attach(scope,sha,destination) {
      const key=JSON.stringify([scope,sha]),entry=entries.get(key);
      if(!entry || closed) return false;
      entries.delete(key);
      entries.set(key,entry);
      try {
        await writeInputAsset(createReadStream(entry.path,{highWaterMark:256*1024}),destination,sha);
        return true;
      } catch {
        await rm(destination,{force:true});
        await enqueue(()=>entries.get(key)===entry && drop(key));
        return false;
      }
    },
    async restore(scope,hashes,directory) {
      if (!entries.size) return new Set(hashes);
      const missing=new Set();
      // Bound open file descriptors and buffers even for a large room inventory.
      for(let i=0;i<hashes.length;i+=4) {
        const batch=hashes.slice(i,i+4);
        const results=await Promise.allSettled(batch.map(sha=>this.attach(scope,sha,join(directory,sha))));
        for(const [index,result] of results.entries()) {
          if(result.status==='rejected') throw result.reason;
          if(!result.value) missing.add(batch[index]);
        }
      }
      return missing;
    },
    close() {
      closed=true;
      return enqueue(async()=>{
        entries.clear();
        if(root) await rm(root,{recursive:true,force:true});
      });
    }
  };
}

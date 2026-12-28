// Private to one compute server. Each job owns its directory and file names.
import {createHash,randomUUID} from 'node:crypto';
import {createReadStream,createWriteStream} from 'node:fs';
import {link,mkdtemp,open,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {transferBatch} from './source-transfer.mjs';

const maxAssetBytes=128*1024*1024;

// Network uploads and private copies pass the same checks before use.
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

// Verify the job's own link, even if another job evicts the entry. Read
// at most one byte past the verified upload size to detect an oversized hit.
async function verifyLink(path,sha,size) {
  const file=await open(path,'r');
  try {
    const digest=createHash('sha256'),buffer=Buffer.allocUnsafe(Math.min(512*1024,size+1));
    let remaining=size;
    while(remaining>=0) {
      const {bytesRead}=await file.read(buffer,0,Math.min(buffer.length,remaining+1));
      if(!bytesRead) break;
      remaining-=bytesRead;
      digest.update(buffer.subarray(0,bytesRead));
    }
    if(remaining!==0 || digest.digest('hex')!==sha) throw Error('Cached input mismatch.');
  } finally {await file.close();}
}

// Enable immutableLinks only when every consumer treats the blobs as read-only.
// Unlinking a job or evicting an entry leaves all the other links intact.
export function createInputAssetCache({maxBytes=256*1024*1024,maxEntries=512,parent=tmpdir(),immutableLinks=false}={}) {
  if(typeof immutableLinks!=='boolean' || !Number.isSafeInteger(maxEntries) || maxEntries<0 ||
      !Number.isSafeInteger(maxBytes) || maxBytes<0) throw new TypeError('Invalid input asset cache configuration.');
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
      if(closed || !maxEntries || !Number.isSafeInteger(size) || size<0 || size>maxBytes || size>maxAssetBytes) return;
      const key=JSON.stringify([scope,sha]);
      return enqueue(async()=>{
        if(entries.has(key)) return;
        root??=await mkdtemp(join(parent,'turnkey-inputs-'));
        while(entries.size>=maxEntries || bytes+size>maxBytes) await drop(entries.keys().next().value);
        const path=join(root,randomUUID());
        // Pin the verified upload after job cleanup without copying it.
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
      const discard=()=>enqueue(()=>entries.get(key)===entry && drop(key));
      if(immutableLinks) {
        try {await link(entry.path,destination);}
        catch(error) {
          if(error.code==='ENOENT') await discard();
          return false;
        }
      }
      try {
        if(immutableLinks) await verifyLink(destination,sha,entry.size);
        else await writeInputAsset(createReadStream(entry.path,{highWaterMark:256*1024}),destination,sha);
        return true;
      } catch(error) {
        if(error.code==='EEXIST') return false;
        await rm(destination,{force:true});
        await discard();
        return false;
      }
    },
    async restore(scope,hashes,directory) {
      if (!entries.size) return new Set(hashes);
      const missing=new Set(hashes);
      // Keep four reads in flight even when a large mesh shares a batch
      // with small files. Deleting hits preserves the offered inventory order.
      await transferBatch(hashes,async sha=>{
        if(await this.attach(scope,sha,join(directory,sha))) missing.delete(sha);
      });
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

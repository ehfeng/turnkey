import { isMarkedAsUntransferable,parentPort,workerData } from 'node:worker_threads';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getHeapStatistics } from 'node:v8';
import { sourceOid,sourcePath } from './source-paths.mjs';
import { compileSourceScene } from './authoring-scene.mjs';
import {openPartCache} from './source-part-cache.mjs';

const {repositoryPath,sourceCommit,blobRoot,state,draftPreview,deadlineAt,quickjsTimeoutMs,assemblyReserveMs} = workerData;
function send(message,transferList) {
  const cpu=process.threadCpuUsage?.();
  const metrics={processRssBytes:process.memoryUsage.rss(),workerHeapUsedBytes:getHeapStatistics().used_heap_size,
    ...(cpu ? {workerCpuMs:Math.round((cpu.user+cpu.system)/1000)} : {})};
  parentPort.postMessage({...message,metrics},transferList);
}
const onStage=stage=>send({stage});
const onProfile=profile=>send({profile});
try {
  if (!sourceOid(sourceCommit)) throw Error('A pinned Git commit is required.');
  onStage('Read source tree');
  const git = (args,input) => execFileSync('git',['--git-dir',repositoryPath,...args],{
    input,maxBuffer:32*1024*1024,timeout:8000,stdio:[input?'pipe':'ignore','pipe','pipe'],
    env:{PATH:process.env.PATH,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_NO_REPLACE_OBJECTS:'1'}
  });
  const files = new Map();
  for (const entry of git(['ls-tree','-rz',sourceCommit]).toString().split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode,type,oid] = entry.slice(0,tab).split(' ');
    if (type==='blob' && ['100644','100755'].includes(mode)) files.set(entry.slice(tab+1),oid);
  }
  const cached=new Map();
  const read = path => {
    const oid = files.get(sourcePath(path));
    if (!oid) return null;
    let bytes = cached.get(oid);
    if (!bytes) {
      bytes = git(['cat-file','blob',oid]);
      // Every part that shares a helper reads it again. Leave large files on demand.
      if (bytes.length<=1024*1024) cached.set(oid,bytes);
    }
    return bytes;
  };
  // A changed captured tree needs import discovery for every bound builder.
  // Batch small entries by pinned blob ID, leaving other reads on demand.
  read.prefetch = paths => {
    const unique=new Set();
    for (const path of paths) {
      const oid=files.get(sourcePath(path));
      if (oid) unique.add(oid);
      if (unique.size===4096) break;
    }
    const oids=[...unique];
    if (oids.length<4) return;
    const sizes=git(['cat-file','--batch-check=%(objectsize)'],oids.join('\n')+'\n').toString().split('\n');
    let remaining=8*1024*1024;
    const selected=new Map();
    for (const [i,oid] of oids.entries()) {
      const size=Number(sizes[i]);
      if (!Number.isSafeInteger(size) || size<0 || size>remaining) continue;
      remaining-=size;
      selected.set(oid,size);
    }
    if (!selected.size) return;
    const batch=git(['cat-file','--batch'],[...selected.keys()].join('\n')+'\n');
    let offset=0;
    for (const [oid,size] of selected) {
      const header=oid+' blob '+size+'\n';
      const start=offset+header.length,end=start+size;
      if (batch.toString('utf8',offset,start)!==header || batch[end]!==10)
        throw Error('Invalid Git blob batch.');
      cached.set(oid,batch.subarray(start,end));
      offset=end+1;
    }
  };
  const changedPathsSince=baseline=>git(['diff','--no-renames','--name-only','-z',baseline,sourceCommit,'--']).toString().split('\0').filter(Boolean);
  if (workerData.inspectRecords) {
    const {recordsIndependent}=await import('./source-record-inputs.mjs');
    const independent=await recordsIndependent({state,previousRecords:workerData.previousRecords,read,changedPathsSince});
    send({result:{independent}});
  } else {
    const partCache=workerData.partCache && openPartCache(workerData.partCache);
    const result = await compileSourceScene({state,read,draftPreview,changedPathsSince,onStage,onProfile,deadlineAt,quickjsTimeoutMs,assemblyReserveMs,
      deferValidation:workerData.deferValidation, draftRoomId:workerData.draftRoomId,draftDetail:workerData.draftDetail,
      partCache,handoff:workerData.handoff,incrementalPolicy:workerData.incrementalPolicy,runtimeDigest:workerData.runtimeDigest,
      readAsset:hash => readFile(join(blobRoot,hash))});
    if(partCache) result.partCacheUpdates=partCache.updates();
    onStage('Return compiled geometry');
    // The worker is finished with the geometry. Transfer whole owned buffers
    // once, leaving pooled or partial views to normal structured cloning.
    const transfers=new Set();
    if(result.handoff && !isMarkedAsUntransferable(result.handoff.bytes.buffer)) transfers.add(result.handoff.bytes.buffer);
    for(const bytes of result.blobs.values()) {
      const buffer=bytes.buffer;
      if(buffer instanceof ArrayBuffer && bytes.byteOffset===0 && bytes.byteLength===buffer.byteLength &&
         !isMarkedAsUntransferable(buffer)) transfers.add(buffer);
    }
    send({result},[...transfers]);
  }
} catch (error) {
  send({error:String(error.message).slice(0,2048),kind:error.kind,details:error.details});
}

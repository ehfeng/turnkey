// Private container entry point. No public route or user credentials belong here.
// Project JavaScript runs only in the bounded QuickJS worker. Render outputs and
// registered input blobs are separately transferred between compute and storage.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir,mkdtemp,rm,stat,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createArtifactsGitWorker } from './source-git-node.mjs';
import { sourceOid } from './source-paths.mjs';
import { acceptsCheckout,checkoutSource,matchesCheckout } from './source-checkout.mjs';
import { compileSourceInWorker,sourceBuildFailure } from './authoring-local.mjs';
import { sourcePreviewOutput } from './authoring-output.mjs';
import { createSceneRenderer } from './source-render.mjs';
import { createPartCache } from './source-part-cache.mjs';
import { createSourceHandoffs } from './source-handoff.mjs';
import { createInputAssetCache,writeInputAsset } from './source-asset-cache.mjs';
import { decodeAssetPacket,packetByteLimit } from './source-asset-packet.mjs';
import { transferBatch } from './source-transfer.mjs';
import { prepareSourceStill,prepareStillLighting } from './authoring-still.mjs';

const hash=/^[0-9a-f]{64}$/;
async function readAssetPacket(req) {
  const buffer=Buffer.allocUnsafe(packetByteLimit);
  let offset=0;
  for await(const chunk of req) {
    if(offset+chunk.length>packetByteLimit) throw Object.assign(Error('Input asset packet too large.'),{status:413});
    buffer.set(chunk,offset);
    offset+=chunk.length;
  }
  return decodeAssetPacket(buffer.subarray(0,offset));
}

async function json(req) {
  let size=0;
  const chunks=[];
  for await(const chunk of req) {
    size+=chunk.length;
    if(size>8*1024*1024) throw new Error('Compute input exceeds the request size limit.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}
export function createSourceComputeServer({remotes,runtimeDigest,ttlMs=15*60_000,incrementalPolicy=[],
    inputAssetCache,maxInventoryEntries=Number.MAX_SAFE_INTEGER}) {
  if(!remotes || !Number.isSafeInteger(ttlMs)||ttlMs<60_000) throw new TypeError('Configure allowed project repositories and a build lifetime.');
  if(!Number.isSafeInteger(maxInventoryEntries) || maxInventoryEntries<0) throw new TypeError('Invalid input inventory limit.');
  if(!Array.isArray(incrementalPolicy) || incrementalPolicy.length>128 ||
     incrementalPolicy.some(key=>typeof key!=='string'||!hash.test(key))) throw new TypeError('Invalid retained builder policy.');
  const parts=createPartCache();
  const handoffs=createSourceHandoffs();
  const scenes=createSceneRenderer();
  // Only trusted server configuration controls file sharing and capacity.
  // The number of inputs a job may offer is independent of what fits locally.
  const assets=createInputAssetCache(inputAssetCache);
  const jobs=new Map();
  const remoteAllowed=(id,url)=>Object.hasOwn(remotes,id)&&remotes[id]===url;
  const git=createArtifactsGitWorker({allowedRemote:remoteAllowed});
  async function clear(id) {
    const job=jobs.get(id);
    if(!job) return;
    jobs.delete(id);
    // A failed concurrent upload can cancel a job while Git is writing.
    await Promise.allSettled([job.checkout?.pending,job.still?.close()]);
    await rm(job.directory,{recursive:true,force:true});
  }
  const server=createServer(async(req,res)=>{
    const send=(status,data)=>{
      const bytes=JSON.stringify(data);
      res.writeHead(status,{'Content-Type':'application/json','Content-Length':Buffer.byteLength(bytes),'Cache-Control':'no-store'});res.end(bytes);
    };
    try {
      const path=new URL(req.url,'http://compute').pathname;
      if(req.method==='GET'&&path==='/health') return send(200,{ok:true,runtimeDigest});
      if(req.method==='POST'&&path==='/git') {
        const input=await json(req);
        // Attachments arrive separately by digest. Resolve only this request's job.
        if(input.operation==='edit'&&input.args?.edits?.some(e=>e?.op==='attach')) {
          const job=jobs.get(input.attachmentJob);
          if(!job || job.assetScope || job.renderOutputId || job.checkoutCommit || job.repositoryId!==input.repositoryId) return send(400,{error:'Unverified attachment job.'});
          const {readFile}=await import('node:fs/promises');
          const writer=createArtifactsGitWorker({allowedRemote:remoteAllowed,resolveAttachment:async(id,sha)=>hash.test(sha)?readFile(join(job.directory,'blobs',sha)):null});
          return send(200,await writer(input));
        }
        const result=await git(input);
        return send(200,input.operation==='inspectRecords' ? {...result,runtimeDigest} : result);
      }
      if(path==='/render' && req.method==='POST') {
        const input=await json(req),job=jobs.get(input.jobId);
        if(typeof input.repositoryId!=='string' || !Object.hasOwn(remotes,input.repositoryId) ||
            !hash.test(runtimeDigest) || input.runtimeDigest!==runtimeDigest ||
            (input.jobId!==undefined && (!job || job.expires<Date.now() || job.building || job.assetScope || job.missing?.size ||
              job.renderOutputId!==input.outputId || job.cacheOwner!==input.cacheOwner ||
              job.repositoryId!==input.repositoryId))) return send(409,{error:'Invalid render binding.'});
        const result=await scenes.render(input,job);
        return send(200,{...result,outputId:input.outputId,runtimeDigest});
      }
      const match=/^\/jobs\/([0-9a-f-]{36})(?:\/(.*))?$/.exec(path);
      if(!match) return send(404,{error:'Unknown compute operation.'});
      const [,id,action]=match;
      if(!action&&req.method==='POST') {
        const {repositoryId,cacheOwner,retainedAssets,freshAssets,assetBatch,renderOutputId,renderFiles,
          checkoutCommit,runtimeDigest:expected,partPersistence,partGrant}=await json(req);
        if(typeof repositoryId!=='string' || !Object.hasOwn(remotes,repositoryId)) return send(403,{error:'Unknown source repository.'});
        if(checkoutCommit!==undefined && (!sourceOid(checkoutCommit) || renderOutputId!==undefined ||
            typeof cacheOwner!=='string' || !hash.test(cacheOwner) || !hash.test(runtimeDigest) || runtimeDigest!==expected))
          return send(400,{error:'Invalid checkout job.'});
        if(renderFiles!==undefined && (!renderOutputId || !hash.test(runtimeDigest) || expected!==runtimeDigest))
          return send(400,{error:'Invalid render inventory binding.'});
        if(renderOutputId!==undefined && (typeof renderOutputId!=='string' || !hash.test(renderOutputId) ||
            typeof cacheOwner!=='string' || !hash.test(cacheOwner) || retainedAssets!==undefined))
          return send(400,{error:'Invalid render job.'});
        if(freshAssets!==undefined && (retainedAssets!==undefined || !checkoutCommit || assetBatch!==1))
          return send(400,{error:'Invalid fresh input job.'});
        const inventory=freshAssets===undefined ? retainedAssets : freshAssets;
        if(inventory!==undefined && (typeof cacheOwner!=='string' || !hash.test(cacheOwner) ||
            !Array.isArray(inventory) || inventory.length>maxInventoryEntries || inventory.some(sha=>typeof sha!=='string'||!hash.test(sha)) ||
            new Set(inventory).size!==inventory.length)) return send(400,{error:'Invalid retained input inventory.'});
        if(jobs.has(id)) return send(409,{error:'Job already exists.'});
        const directory=await mkdtemp(join(tmpdir(),'turnkey-build-'));
        const job={directory,repositoryId,renderOutputId,cacheOwner,checkoutCommit};
        try {
          const blobs=join(directory,'blobs');
          await mkdir(blobs,{mode:0o700});
          if(renderFiles!==undefined) {
            const {entries,missing}=await scenes.restore(job,renderFiles,blobs);
            job.renderEntries=entries;
            job.missing=missing;
            job.uploading=new Set();
          }
          if(inventory && hash.test(runtimeDigest)) {
            job.inputs=new Set(inventory);
            if(freshAssets) {
              // Transport only. Every original must arrive and pass its digest
              // check. Without assetScope no upload can populate the cache.
              job.fresh=true;
              job.missing=new Set(inventory);
            } else {
              job.assetScope=JSON.stringify([repositoryId,runtimeDigest,cacheOwner]);
              job.missing=await assets.restore(job.assetScope,inventory,blobs);
            }
            job.uploading=new Set();
            if(assetBatch===1 && checkoutCommit) job.assetBatch=1;
          }
          if(partPersistence===1 && checkoutCommit && !job.fresh && typeof partGrant==='string' && hash.test(partGrant)) {
            job.partScope=createHash('sha256').update(JSON.stringify([repositoryId,runtimeDigest,cacheOwner,partGrant])).digest('hex');
            job.parts=parts.persistence(job.partScope,incrementalPolicy,{job:id,partGrant});
          }
          if(jobs.has(id)) return send(409,{error:'Job already exists.'});
          job.expires=Date.now()+ttlMs;
          jobs.set(id,job);
          if(renderOutputId) job.still=prepareSourceStill();
          return send(201,{id,...(job.missing?{missingAssets:[...job.missing]}:{}),
            ...(job.parts?{partPersistence:{scope:job.parts.scope,restore:job.parts.restore}}:{}),
            ...(renderFiles?{renderOutputId,runtimeDigest}:{}),
            ...(job.assetBatch?{assetBatch:1}:{}),
            ...(checkoutCommit?{checkoutCommit,runtimeDigest}:{})});
        } finally {
          if(jobs.get(id)!==job) await rm(directory,{recursive:true,force:true});
        }
      }
      if(!action&&req.method==='DELETE'){await clear(id);return send(200,{id});}
      const job=jobs.get(id);
      if(!job || job.expires<Date.now()) return send(404,{error:'Source job expired.'});
      job.expires=Date.now()+ttlMs;
      const {directory}=job;
      // Private coordinator only. Neither the Git nor the output routes can
      // populate a prepared entry. Older coordinators never negotiate this.
      if(action==='parts' && req.method==='PUT') {
        if(!job.parts?.restore || job.building || job.checkout?.cleanBuild) return send(409,{error:'Inactive part restore.'});
        return send(200,{restored:await job.parts.receive(req)});
      }
      if(action==='checkout'&&req.method==='POST') {
        const input=await json(req);
        if(jobs.get(id)!==job || !acceptsCheckout(job,input) || input.runtimeDigest!==runtimeDigest ||
            !remoteAllowed(job.repositoryId,input.remote)) return send(409,{error:'Invalid checkout binding.'});
        const pending=checkoutSource(directory,input,url=>remoteAllowed(job.repositoryId,url));
        job.checkout={pending,cleanBuild:input.cleanBuild===true,ready:false};
        try {
          await pending;
          if(jobs.get(id)!==job) return send(409,{error:'Source job cancelled.'});
          job.checkout.ready=true;
          return send(200,{id,commit:job.checkoutCommit,runtimeDigest});
        } catch(error) {return send(200,{...sourceBuildFailure(error),runtimeDigest});}
      }
      if((action==='assets'||action?.startsWith('assets/'))&&req.method==='PUT') {
        const batch=action==='assets';
        if(batch && !job.assetBatch) return send(409,{error:'Asset packets were not negotiated.'});
        const sha=action.slice(7);
        if(!batch && !hash.test(sha)) return send(400,{error:'Invalid digest.'});
        if(!batch && job.missing && !job.missing.has(sha)) return send(409,{error:'Unexpected input asset.'});
        try {
          const entries=batch ? await readAssetPacket(req) : new Map([[sha,null]]);
          if(jobs.get(id)!==job || job.building) return send(409,{error:'Inactive asset job.'});
          // Reserve before the first write. A concurrent packet or single PUT
          // cannot supply a second copy while a digest is still being verified.
          if(job.missing) for(const key of entries.keys()) {
            if(!job.missing.has(key) || job.uploading.has(key))
              throw Object.assign(Error('Unexpected input asset.'),{status:409});
            job.uploading.add(key);
          }
          const verified=[];
          for(const [key,bytes] of entries) {
            const path=join(directory,'blobs',key);
            const size=await writeInputAsset(batch?[bytes]:req,path,key);
            verified.push({key,path,size});
          }
          // Never seed the cache with a partially verified packet.
          if(job.missing) for(const {key,path,size} of verified) {
            if(job.assetScope) {
              if(jobs.get(id)!==job) return send(409,{error:'Source job cancelled.'});
              await assets.remember(job.assetScope,key,path,size);
            }
            job.missing.delete(key);
            job.uploading.delete(key);
          }
        } catch(error) {if(jobs.get(id)===job) await clear(id);throw error;}
        return send(200,batch?{id,assetBatch:1}:{sha});
      }
      if(action==='build'&&req.method==='POST') {
        const input=await json(req);
        const {repositoryId,remote,commit,state,view={},draftPreview=false,cacheOwner,cleanBuild,draftRoomId,draftDetail}=input;
        if(jobs.get(id)!==job || job.renderOutputId || job.repositoryId!==repositoryId || !remoteAllowed(repositoryId,remote) ||
            job.building || !matchesCheckout(job,input)) return send(409,{error:'Invalid job binding.'});
        if((job.assetScope || job.fresh) && (job.cacheOwner!==cacheOwner || (job.fresh ? cleanBuild!==true : cleanBuild) || job.missing.size))
          return send(409,{error:'Invalid retained input binding.'});
        job.building=true;
        const capture=view.includeStill===true ? prepareSourceStill() : null;
        job.still=capture;
        try {
          const repositoryPath=join(directory,'source.git'),blobRoot=join(directory,'blobs');
          let inlineCheckoutMs;
          if(!job.checkout) {
            const start=performance.now();
            await checkoutSource(directory,input,url=>remoteAllowed(repositoryId,url));
            inlineCheckoutMs=Math.round(performance.now()-start);
          }
          // A clean build executes the same plan but neither reads nor populates the cache.
          const cacheEnabled=incrementalPolicy.length || !state?.importProvenance?.sourceBindings;
          const scope=cacheEnabled && cleanBuild!==true && typeof cacheOwner==='string' &&
            hash.test(cacheOwner) && hash.test(runtimeDigest) ? job.partScope??JSON.stringify([repositoryId,runtimeDigest,cacheOwner]) : null;
          const roomDraft=draftPreview===true && !cleanBuild && draftRoomId && draftRoomId===view.roomId;
          const partCache=scope ? parts.snapshot(scope,directory,roomDraft?draftRoomId:undefined,draftPreview===true) : undefined;
          const handoff=handoffs.open({repositoryId,cacheOwner:job.partScope??cacheOwner,commit,state,inputs:job.inputs,runtimeDigest,incrementalPolicy,
            workingCopyId:input.workingCopyId,draftVersion:input.draftVersion,continuationId:input.continuationId,draftPreview,
            deferValidation:input.deferValidation,skipHandoff:input.skipHandoff,draftRoomId,draftDetail,cleanBuild});
          const compiled=await compileSourceInWorker({repositoryPath,sourceCommit:commit,state,blobRoot,draftPreview,
            deferValidation:draftPreview===true && !cleanBuild && input.deferValidation===true,
            ...(roomDraft?{draftRoomId,draftDetail}:{}),
            incrementalPolicy,runtimeDigest,partCache,handoff:handoff?.snapshot});
          if(inlineCheckoutMs!==undefined) compiled.profile.work.inlineCheckoutMs=inlineCheckoutMs;
          const {files,...output}=await sourcePreviewOutput(compiled);
          if(input.prepareStill===true && draftPreview && !capture && !cleanBuild) void prepareStillLighting(compiled.blobs);
          // A verified original is already immutable in this job. Only reuse
          // files actually present in the compiler's output, never expose
          // an arbitrary input by guessing its digest on the output route.
          const paths=new Map();
          await mkdir(join(directory,'output','blobs'),{recursive:true});
          await transferBatch(files,async ([name,bytes])=>{
            const digest=output.manifest.files[name];
            if(name==='blobs/'+digest && job.inputs?.has(digest)) {
              paths.set(name,join(blobRoot,digest));
            } else {
              const path=join(directory,'output',name);
              await writeFile(path,bytes,{mode:0o600});
              paths.set(name,path);
            }
          });
          if(!cleanBuild && draftPreview) scenes.remember({repositoryId,cacheOwner,outputId:output.outputId},files,output.manifest.files);
          job.outputs=paths;
          const still=await capture?.capture(files,view.roomId,view.orbitDeg);
          if(jobs.get(id)===job) handoff?.save?.(compiled.handoff);
          // Publish prepared geometry only after both output and optional
          // capture have succeeded. Placement warnings remain draft-only.
          if(partCache && jobs.get(id)===job && (compiled.strictValidated ||
              (partCache.draftScope && compiled.draftRoomId===partCache.draftRoomId))) {
            await parts.promote(scope,partCache,compiled.partCacheUpdates,compiled.strictValidated);
          }
          const validation=compiled.strictValidated ? {strictValidated:true} : {draftPreview:true,...(compiled.draftRoomId?{draftRoomId:compiled.draftRoomId}:{})};
          if(job.parts && compiled.strictValidated && partCache && jobs.get(id)===job) {
            const manifest=job.parts.manifest(output.manifest.files,compiled.partCacheUpdates);
            if(manifest?.length) output.persistParts=manifest;
          }
          return send(200,{status:'ready',...validation,...(still?{still}:{}),...output,runtimeDigest,profile:compiled.profile});
        } catch(error) {return send(200,{...sourceBuildFailure(error),runtimeDigest});}
        finally {await capture?.close();}
      }
      if(action?.startsWith('output/')&&req.method==='GET'&&job.outputs) {
        const path=job.outputs.get(action.slice(7));
        if(!path) return send(404,{error:'Unknown output.'});
        const info=await stat(path);
        res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':info.size});
        return await pipeline(createReadStream(path),res);
      }
      send(404,{error:'Unknown operation.'});
    } catch(error) {
      if(res.headersSent) res.destroy(); else send(error.status??500,{error:String(error.message).slice(0,1500)});
    }
  });
  const timer=setInterval(()=>{for(const [id,job] of jobs) if(job.expires<Date.now()) void clear(id).catch(()=>{});},60_000).unref();
  server.on('close',()=>{
    clearInterval(timer);
    for(const id of jobs.keys()) void clear(id).catch(()=>{});
    void parts.close();
    void assets.close();
  });
  return server;
}

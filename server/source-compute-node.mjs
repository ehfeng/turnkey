// Private container entry point. No public route or user credentials belong here.
// Project JavaScript runs only in the bounded QuickJS worker. Render outputs and
// registered input blobs are separately transferred between compute and storage.
import { createServer } from 'node:http';
import { createReadStream,createWriteStream } from 'node:fs';
import { mkdir,mkdtemp,rm,stat,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join,dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createArtifactsGitWorker,fetchArtifactsSource } from './source-git-node.mjs';
import { compileSourceInWorker,sourceBuildFailure } from './authoring-local.mjs';
import { sourcePreviewOutput } from './authoring-output.mjs';
import { createPartCache } from './source-part-cache.mjs';

const hash=/^[0-9a-f]{64}$/;
const maxAssetBytes=128*1024*1024;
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
export function createSourceComputeServer({remotes,runtimeDigest,ttlMs=15*60_000,incrementalPolicy=[]}) {
  if(!remotes || !Number.isSafeInteger(ttlMs)||ttlMs<60_000) throw new TypeError('Configure allowed project repositories and a build lifetime.');
  if(!Array.isArray(incrementalPolicy) || incrementalPolicy.length>128 ||
     incrementalPolicy.some(key=>typeof key!=='string'||!hash.test(key))) throw new TypeError('Invalid retained builder policy.');
  const parts=createPartCache();
  const jobs=new Map();
  const remoteAllowed=(id,url)=>Object.hasOwn(remotes,id)&&remotes[id]===url;
  const git=createArtifactsGitWorker({allowedRemote:remoteAllowed});
  async function clear(id) {
    const job=jobs.get(id);
    if(!job) return;
    jobs.delete(id);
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
          if(!job || job.repositoryId!==input.repositoryId) return send(400,{error:'Unverified attachment job.'});
          const {readFile}=await import('node:fs/promises');
          const writer=createArtifactsGitWorker({allowedRemote:remoteAllowed,resolveAttachment:async(id,sha)=>hash.test(sha)?readFile(join(job.directory,'blobs',sha)):null});
          return send(200,await writer(input));
        }
        return send(200,await git(input));
      }
      const match=/^\/jobs\/([0-9a-f-]{36})(?:\/(.*))?$/.exec(path);
      if(!match) return send(404,{error:'Unknown compute operation.'});
      const [,id,action]=match;
      if(!action&&req.method==='POST') {
        const {repositoryId}=await json(req);
        if(!Object.hasOwn(remotes,repositoryId)) return send(403,{error:'Unknown source repository.'});
        if(jobs.has(id)) return send(409,{error:'Job already exists.'});
        const directory=await mkdtemp(join(tmpdir(),'turnkey-build-'));
        await mkdir(join(directory,'blobs'),{mode:0o700});
        jobs.set(id,{directory,repositoryId,expires:Date.now()+ttlMs});
        return send(201,{id});
      }
      if(!action&&req.method==='DELETE'){await clear(id);return send(200,{id});}
      const job=jobs.get(id);
      if(!job || job.expires<Date.now()) return send(404,{error:'Source job expired.'});
      job.expires=Date.now()+ttlMs;
      const {directory}=job;
      if(action?.startsWith('assets/')&&req.method==='PUT') {
        const sha=action.slice(7);
        if(!hash.test(sha)) return send(400,{error:'Invalid digest.'});
        const path=join(directory,'blobs',sha),digest=createHash('sha256');
        let size=0;
        const verify=new Transform({transform(chunk,enc,cb) {
          size+=chunk.length;
          if(size>maxAssetBytes) return cb(new Error('Build input asset exceeds the size limit.'));
          digest.update(chunk);cb(null,chunk);
        }});
        try {
          await pipeline(req,verify,createWriteStream(path,{flags:'wx',mode:0o600}));
          if(digest.digest('hex')!==sha) throw Error('Input digest mismatch.');
        } catch(error) {await clear(id);throw error;}
        return send(200,{sha});
      }
      if(action==='build'&&req.method==='POST') {
        const {repositoryId,remote,token,commit,state,view={},draftPreview=false,cacheOwner,cleanBuild,draftRoomId,draftDetail}=await json(req);
        if(job.repositoryId!==repositoryId || !remoteAllowed(repositoryId,remote) || job.building) return send(409,{error:'Invalid job binding.'});
        job.building=true;
        try {
          const repositoryPath=join(directory,'source.git'),blobRoot=join(directory,'blobs');
          await mkdir(repositoryPath,{mode:0o700});
          await fetchArtifactsSource(repositoryPath,{remote,token,commit},url=>remoteAllowed(repositoryId,url));
          // A clean build executes the same plan but neither reads nor populates the cache.
          const scope=incrementalPolicy.length && cleanBuild!==true && typeof cacheOwner==='string' &&
            hash.test(cacheOwner) && hash.test(runtimeDigest) ? JSON.stringify([repositoryId,runtimeDigest,cacheOwner]) : null;
          const partCache=scope ? parts.snapshot(scope,directory) : undefined;
          const roomDraft=draftPreview===true && !cleanBuild && draftRoomId && draftRoomId===view.roomId;
          const compiled=await compileSourceInWorker({repositoryPath,sourceCommit:commit,state,blobRoot,draftPreview,
            ...(roomDraft?{draftRoomId,draftDetail}:{}),
            incrementalPolicy,runtimeDigest,partCache});
          const {files,...output}=await sourcePreviewOutput(compiled);
          for(const [path,bytes] of files) {
            const file=join(directory,'output',path);
            await mkdir(dirname(file),{recursive:true});await writeFile(file,bytes,{mode:0o600});
          }
          job.ready=true;
          const still=view.includeStill ? await (await import('./authoring-still.mjs')).captureSourceStill(files,view.roomId,view.orbitDeg) : null;
          if(partCache && compiled.strictValidated && !output.diagnostics?.length) await parts.promote(scope,partCache,compiled.partCacheUpdates);
          const validation=compiled.strictValidated ? {strictValidated:true} : {draftPreview:true,...(compiled.draftRoomId?{draftRoomId:compiled.draftRoomId}:{})};
          return send(200,{status:'ready',...validation,...(still?{still}:{}),...output,runtimeDigest,profile:compiled.profile});
        } catch(error) {return send(200,{...sourceBuildFailure(error),runtimeDigest});}
      }
      if(action?.startsWith('output/')&&req.method==='GET'&&job.ready) {
        const name=action.slice(7);
        if(!/^(index\.html|viewer\.(css|js)|scene\.json|blobs\/[0-9a-f]{64})$/.test(name)) return send(404,{error:'Unknown output.'});
        const path=join(directory,'output',name),info=await stat(path);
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
  });
  return server;
}

import { Worker,isMarkedAsUntransferable } from 'node:worker_threads';
import { createServer } from 'node:http';
import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { link,mkdir,mkdtemp,readdir,readFile,rename,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname,join } from 'node:path';
import { createPartCache } from './source-part-cache.mjs';
import { sourcePreviewOutput } from './authoring-output.mjs';
import { sceneFingerprintWithRecords, verifiedInventory } from './source-inventory.mjs';
import { previewRequest } from './preview-request.mjs';
import { historicalPreviewStyle } from '../shared/preview-typography.mjs';
import { previewTypography } from './preview-typography-node.mjs';

const timeoutKind='source_preview_timeout';
const elapsed=start=>Math.round(performance.now()-start);

export function sourceBuildFailure(error,{flattenDetails=false,pipeline}={}) {
  const profile=error.profile;
  const message=String(error.message).slice(0,1500);
  if(error.kind===timeoutKind) {
    return {status:'failed',diagnostics:[{kind:timeoutKind,message,details:{...profile,...error.details,...(pipeline?{pipeline}:{})}}]};
  }
  const details=error.details??{};
  const diagnostic=flattenDetails ? {message,...details} : {message,details};
  return {status:'failed',diagnostics:[diagnostic],...(profile||pipeline ? {profile:{...profile,...(pipeline?{pipeline}:{})}} : {})};
}

export function compileSourceInWorker(inputs,{compilerTimeoutMs=120_000,quickjsTimeoutMs=90_000,assemblyReserveMs=15_000}={}) {
  if(![compilerTimeoutMs,quickjsTimeoutMs,assemblyReserveMs].every(ms=>Number.isSafeInteger(ms)&&ms>0) ||
      compilerTimeoutMs>180_000 || quickjsTimeoutMs>120_000 || assemblyReserveMs>=compilerTimeoutMs || assemblyReserveMs>30_000) {
    throw new TypeError('Configure bounded compiler, QuickJS and assembly budgets.');
  }
  const deadlineAt=Date.now()+compilerTimeoutMs;
  const started=performance.now();
  return new Promise((resolve,reject) => {
    const worker = new Worker(new URL('./authoring-child.mjs',import.meta.url),{
      workerData:{...inputs,deadlineAt,quickjsTimeoutMs,assemblyReserveMs},execArgv:[],resourceLimits:{maxOldGenerationSizeMb:384},
      ...(inputs.handoff?.bytes && !isMarkedAsUntransferable(inputs.handoff.bytes.buffer)
        ? {transferList:[inputs.handoff.bytes.buffer]} : {})
    });
    const completedStagesMs={};
    const builderTimings=[],runtimeTimings=[];
    // Keep totals even when the per-builder and runtime samples fill up.
    // A retry through the shared runtime counts as actual work too.
    const work={builderRuns:0,builderInputBytes:0,builderExecMs:0,serializeOutputMs:0};
    let stage='Start compiler',stageStart=started,activeBuilder,activeStart,metrics,selectedJobs,incremental,geometry,omittedBuilderTimings=0;
    function snapshot() {
      return {compilerTimeoutMs,quickjsTimeoutMs,assemblyReserveMs,elapsedMs:elapsed(started),stage,stageElapsedMs:elapsed(stageStart),
        completedStagesMs:{...completedStagesMs},work:{...work},builderTimings:[...builderTimings],runtimeTimings:[...runtimeTimings],omittedBuilderTimings,
        ...(activeBuilder ? {activeBuilder:{...activeBuilder,elapsedMs:elapsed(activeStart)}} : {}),
        ...(selectedJobs!==undefined ? {selectedJobs} : {}),...(incremental?{incremental}:{}),...(geometry?{geometry}:{}),...(metrics?{metrics}:{})};
    }
    const timeout = setTimeout(() => {
      const profile=snapshot();
      reject(Object.assign(Error('Source preview build timed out.'),{kind:timeoutKind,profile,details:{...profile,timeoutScope:'compiler'}}));
      void worker.terminate();
    },Math.max(0,deadlineAt-Date.now()));
    worker.on('message',message => {
      metrics=message.metrics??metrics;
      if (message.stage) {
        const now=performance.now();
        completedStagesMs[stage]=Math.round(now-stageStart);
        stage=message.stage;
        stageStart=now;
        return;
      }
      const event=message.profile;
      if(event) {
        if(event.type==='selection') selectedJobs=event.selectedJobs;
        else if(event.type==='geometry') geometry=event.summary;
        else if(event.type==='incremental') {
          const {type,...summary}=event;
          incremental=summary;
        }
        else if(event.type==='builder') {
          if(event.status==='started') {
            activeBuilder=event;
            activeStart=performance.now();
          } else {
            work.builderRuns++;
            work.builderInputBytes+=event.inputBytes??0;
            work.builderExecMs+=event.elapsedMs;
            if(builderTimings.length<512) builderTimings.push(event);
            else omittedBuilderTimings++;
            if(activeBuilder?.index===event.index) activeBuilder=null;
          }
        } else {
          if(event.stage==='Serialize builder output' && event.status==='completed') work.serializeOutputMs+=event.elapsedMs;
          if(event.stage==='Deserialize builder output' && event.status==='completed')
            work.builderOutputBytes=(work.builderOutputBytes??0)+event.outputBytes;
          if(runtimeTimings.length<64) runtimeTimings.push(event);
        }
        return;
      }
      clearTimeout(timeout);
      const profile=snapshot();
      if (message.error) {
        const details=message.kind===timeoutKind ? {...profile,...message.details} : message.details;
        reject(Object.assign(Error(message.error),{kind:message.kind,details,profile}));
      }
      else resolve({...message.result,profile});
    });
    worker.once('error',error=>{clearTimeout(timeout);reject(Object.assign(error,{profile:snapshot()}));});
    worker.once('exit',code=>{clearTimeout(timeout);reject(Object.assign(Error('Source builder exited with code '+code),{profile:snapshot()}));});
  });
}
const media = new Map([['index.html','text/html; charset=utf-8'],['viewer.css','text/css'],['viewer.js','text/javascript']]);

// A second build of an immutable output can race the first, or be repairing
// an interrupted copy. Install missing files atomically, keeping existing ones.
async function publishPreview(temp, target, files) {
  try {return await rename(temp,target);}
  catch(error) {if (!['EEXIST','ENOTEMPTY'].includes(error.code)) throw error;}
  const present=new Set(await readdir(target,{recursive:true}));
  for (const name of [...files.keys(),'manifest.json']) {
    if (present.has(name)) continue;
    const path=join(target,name);
    await mkdir(dirname(path),{recursive:true});
    try {await link(join(temp,name),path);}
    catch(error) {if(error.code!=='EEXIST') throw error;}
  }
}

export async function startLocalSourcePreview({directory,repositoryPath,projectId,roomDrafts=false,draftDetail}) {
  const root = join(directory,'source-previews');
  await mkdir(root,{recursive:true,mode:0o700});
  const signingKey = randomBytes(32);
  // Scope local caches to this compiler process. Never use a session key as
  // the deployment digest on a published revision.
  const runtimeDigest=randomBytes(32).toString('hex');
  const parts=createPartCache();
  const geometryScope=randomBytes(32).toString('hex');
  // Learn the actual loopback editor origins from the authenticated route,
  // never from client-supplied preview headers. The editor can use localhost
  // or the numeric address while the renderer listens on its own port.
  const editors=new Set();
  const signature = (id,expiry) => createHmac('sha256',signingKey).update(id+'/'+expiry).digest('hex');
  const server = createServer(async(req,res) => {
    const deny = () => {res.writeHead(404);res.end();};
    if (req.headers.host !== '127.0.0.1:'+server.address().port || !['GET','HEAD'].includes(req.method) ||
        req.headers.upgrade!==undefined) return deny();
    const origin = 'http://'+req.headers.host;
    const url=URL.parse(req.url,origin);
    if(url?.origin!==origin) return deny();
    const path=url.pathname;
    const asset=/^\/geometry\/([a-f0-9]{64})\/([a-f0-9]{64})$/.exec(path);
    const grant=asset ? req.headers['x-turnkey-preview'] : path;
    const match = /^\/([a-f\d]{64})\/(\d{1,14})\/([a-f\d]{64})\/(index\.html|viewer\.(?:css|js)|scene\.json|blobs\/[a-f\d]{64})$/.exec(grant);
    if (!match || (asset && (asset[1]!==geometryScope || match[4]!=='index.html'))) return deny();
    const [,id,expiry,mac] = match;
    const name=asset ? 'blobs/'+asset[2] : match[4];
    if (+expiry<Date.now() || !timingSafeEqual(Buffer.from(mac),Buffer.from(signature(id,expiry)))) return deny();
    try {
      if(!previewRequest({method:req.method,headers:new Headers(req.headers)},origin,editors,name,asset)) return deny();
      if(asset) {
        const hash=new Map(await inventory(id)).get(name);
        if(!hash) return deny();
        const headers={'Cache-Control':'private, no-cache, must-revalidate',ETag:'"'+hash+'"'};
        if(req.headers['if-none-match']===headers.ETag) {
          res.writeHead(304,headers);
          return res.end();
        }
        const data=await readFile(join(root,id,name));
        if(createHash('sha256').update(data).digest('hex')!==hash) return deny();
        res.writeHead(200,{...headers,'Content-Type':'application/json','X-Content-Type-Options':'nosniff'});
        return res.end(req.method==='HEAD'?undefined:data);
      }
      if(name==='scene.json') res.setHeader('X-Turnkey-Geometry',geometryScope);
      let data = await readFile(join(root,id,name));
      if (req.method==='GET' && name==='viewer.css') {
        const digest=createHash('sha256').update(data).digest('hex');
        const expected=new Map(await inventory(id)).get(name);
        if (digest!==expected) return deny();
        if (historicalPreviewStyle(digest)) data=Buffer.concat([data,Buffer.from('\n'+previewTypography)]);
      }
      if(name!=='index.html' && req.headers.origin==='null') res.setHeader('Access-Control-Allow-Origin','null');
      res.writeHead(200,{'Content-Type':media.get(name) ?? 'application/json','Cache-Control':'no-store',
        'Referrer-Policy':'no-referrer',Vary:'Origin','X-Content-Type-Options':'nosniff',
        'Content-Security-Policy':"default-src 'none'; script-src "+origin+"; style-src "+origin+"; connect-src "+origin+"; font-src data:; img-src data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors "+[...editors].join(' ')});
      res.end(req.method==='HEAD'?undefined:data);
    } catch { deny(); }
  });
  await new Promise((resolve,reject) => {server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const routeBase = '/api/projects/'+encodeURIComponent(projectId)+'/source-previews/';
  async function inventory(outputId) {
    if(typeof outputId!=='string' || !/^[a-f0-9]{64}$/.test(outputId)) throw Error('Invalid preview output ID.');
    const {files}=JSON.parse(await readFile(join(root,outputId,'manifest.json'),'utf8'));
    return verifiedInventory(outputId,files);
  }
  async function verifyFiles(outputId,entries,files) {
    for (const [name,hash] of entries) {
      const bytes=await readFile(join(root,outputId,name));
      if (createHash('sha256').update(bytes).digest('hex')!==hash) return false;
      files?.set(name,bytes);
    }
    return true;
  }
  return {
    async verifyRetainedPreview({outputId,sceneFingerprint}) {
      const entries=await inventory(outputId);
      return new Map(entries).get('scene.json')===sceneFingerprint && verifyFiles(outputId,entries);
    },
    async retainedSceneFingerprint(outputId) {
      try{return new Map(await inventory(outputId)).get('scene.json');}catch{return null;}
    },
    async retainedSceneWithRecords({outputId,sceneFingerprint},records) {
      if (new Map(await inventory(outputId)).get('scene.json')!==sceneFingerprint) return null;
      const body=await readFile(join(root,outputId,'scene.json'));
      return sceneFingerprintWithRecords({body,size:body.length},sceneFingerprint,records);
    },
    async renderStill({outputId,roomId,orbitDeg}) {
      const start=performance.now(),files=new Map();
      try {
        if (!await verifyFiles(outputId,await inventory(outputId),files)) throw Error('Preview file digest mismatch.');
      } catch(error) {
        if(error.code==='ENOENT') return null;
        throw error;
      }
      const readMs=elapsed(start);
      const still=await (await import('./authoring-still.mjs')).captureSourceStill(files,roomId,orbitDeg);
      return {...still,profile:{readMs,elapsedMs:elapsed(start)}};
    },
    async build({sourceCommit,state,view={},draftPreview=false,cleanBuild=false,cacheOwner,deferValidation}) {
      let staging;
      try {
        const draftRoomId=roomDrafts && draftPreview && !cleanBuild ? view.roomId : undefined;
        const scope=cacheOwner && !cleanBuild ? JSON.stringify([projectId,runtimeDigest,cacheOwner]) : null;
        if(scope) staging=await mkdtemp(join(tmpdir(),'turnkey-parts-build-'));
        const partCache=scope ? parts.snapshot(scope,staging,draftRoomId,draftPreview) : undefined;
        const result = await compileSourceInWorker({repositoryPath,sourceCommit,state,draftPreview,blobRoot:join(directory,'blobs'),
          partCache,runtimeDigest,deferValidation:!cleanBuild && deferValidation===true,
          ...(draftRoomId?{draftRoomId,draftDetail}:{})});
        const output = await sourcePreviewOutput(result);
        const temp = await mkdtemp(join(root,'.build-'));
        try {
          for (const [name,bytes] of output.files) {
            const path = join(temp,name);
            await mkdir(dirname(path),{recursive:true});
            await writeFile(path,bytes,{mode:0o600});
          }
          await writeFile(join(temp,'manifest.json'),JSON.stringify(output.manifest),{mode:0o600});
          await publishPreview(temp,join(root,output.outputId),output.files);
        } finally {await rm(temp,{recursive:true,force:true});}
        const {outputId,roomFingerprints,sharedFingerprint}=output;
        const still=view.includeStill ? await (await import('./authoring-still.mjs')).captureSourceStill(output.files,view.roomId,view.orbitDeg) : null;
        if(partCache && (result.strictValidated || (partCache.draftScope && result.draftRoomId===draftRoomId)))
          await parts.promote(scope,partCache,result.partCacheUpdates,result.strictValidated);
        const validation=result.strictValidated ? {strictValidated:true} : {draftPreview:true,...(result.draftRoomId?{draftRoomId:result.draftRoomId}:{})};
        return {status:'ready',...validation,...(output.diagnostics ? {diagnostics:output.diagnostics} : {}),...(still?{still}:{}),
          ...(output.renderWarnings?.length?{renderWarnings:output.renderWarnings}:{}),
          outputId,viewerUrl:routeBase+outputId+'/index.html',sceneFingerprint:output.manifest.files['scene.json'],
          roomFingerprints,sharedFingerprint,profile:result.profile};
      } catch(error) {return sourceBuildFailure(error,{flattenDetails:true});}
      finally {if(staging) await rm(staging,{recursive:true,force:true});}
    },
    async route(request) {
      const url = new URL(request.url);
      const match = /^([a-f\d]{64})\/index\.html$/.exec(url.pathname.slice(routeBase.length));
      if (!['GET','HEAD'].includes(request.method) || !url.pathname.startsWith(routeBase) || !match ||
          url.protocol!=='http:' || !['127.0.0.1','localhost','[::1]'].includes(url.hostname)) return new Response(null,{status:404});
      editors.add(url.origin);
      const expiry = String(Date.now()+60*60*1000), id=match[1];
      return new Response(null,{status:302,headers:{'Cache-Control':'no-store','Referrer-Policy':'no-referrer',
        Location:'http://127.0.0.1:'+server.address().port+'/'+id+'/'+expiry+'/'+signature(id,expiry)+'/index.html'+url.search}});
    },
    async close() {
      await Promise.all([parts.close(),new Promise(resolve=>server.close(resolve))]);
    }
  };
}

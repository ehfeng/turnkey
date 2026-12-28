// Runs in the authenticated application Worker. RPC/HTTP to compute uses a
// private Worker service or container binding; none of these calls are exposed
// by the project HTTP API.
import {elapsedMs,logPerformance} from './performance-log.mjs';
import {createArtifactsSourceRepository} from './source-artifacts.mjs';
import {projectError} from '../shared/project.mjs';
import {withoutProjectExtensions} from '../shared/project-extensions.mjs';
import {listedOutputSizes,objectSizes} from './project-object-sizes.mjs';
import {prepackInputs,transferBatch,uploadInputs} from './source-transfer.mjs';
import {computeTiming} from './source-compute-timing.mjs';
import {partGrant,restoreParts,saveParts} from './source-part-persistence.mjs';
import {sceneFingerprintWithRecords,verifiedInventory} from './source-inventory.mjs';
import {previewRequest} from './preview-request.mjs';
import {historicalPreviewStyle,previewStylesResponse} from '../shared/preview-typography.mjs';
import {retainedRenderer} from './source-render-host.mjs';
import {draftRoomInputs} from './draft-room.mjs';
import {sourceOid} from './source-paths.mjs';
import {sha256Hex} from '../shared/digest.mjs';

const sha=/^[a-f0-9]{64}$/;
const safeFile=name=>/^(index\.html|viewer\.(?:css|js)|scene\.json|blobs\/[a-f0-9]{64})$/.test(name);
const keyPrefix=project=>'turnkey-source/'+encodeURIComponent(project)+'/';
const encode=new TextEncoder();
const missing=()=>new Response(null,{status:404});
// Never log profiles. They can contain source paths, room IDs, tool inputs
// and diagnostics. Absent measurements (including older workers) stay absent.
function compilerMetrics(profile) {
  const {work,metrics,completedStagesMs:stages,incremental,geometry}=profile??{};
  const values={
    compilerMs:profile?.elapsedMs,workerCpuMs:metrics?.workerCpuMs,inlineCheckoutMs:work?.inlineCheckoutMs,
    buildersMs:stages?.['Run source builders'],assemblyMs:stages?.['Assemble geometry'],
    placementMs:stages?.['Validate placements'],surfacesMs:stages?.['Check for overlapping surfaces'],
    builderRuns:work?.builderRuns,builderInputBytes:work?.builderInputBytes,builderOutputBytes:work?.builderOutputBytes,
    builderExecMs:work?.builderExecMs,serializeOutputMs:work?.serializeOutputMs,
    eligibleParts:incremental?.eligible,reusedParts:incremental?.reused,rebuiltParts:incremental?.rebuilt,
    handoffHits:incremental?.handoffHits,preparedHits:geometry?.preparedHits,preparedBytes:geometry?.preparedBytes,
    rebuiltBytes:geometry?.rebuiltBytes,
    analysisHits:geometry?.analysisHits,analysisMisses:geometry?.analysisMisses
  };
  return Object.fromEntries(Object.entries(values).filter(([,n])=>Number.isSafeInteger(n) && n>=0));
}
function tokenBody(value) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(value))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
}
async function signingKey(secret) {
  if(typeof secret!=='string'||secret.length<32) throw new Error('Configure a dedicated preview signing key of at least 32 characters.');
  return crypto.subtle.importKey('raw',encode.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
}
function assetInputs(state) {
  const hashes=new Set();
  const catalog=state.catalog?.assets??[];
  const assets=new Map(Array.isArray(catalog)?catalog.map(a=>[a.id,a]):Object.entries(catalog));
  for(const asset of assets.values()) if(sha.test(asset.sha256)) hashes.add(asset.sha256);
  for(const value of Object.values(state.importProvenance?.sourceBindings?.presentationAssets??{})) if(sha.test(value)) hashes.add(value);
  for(const scope of Object.values(state.importProvenance?.sourceBindings?.roomScopes??{})) {
    for(const surfaces of [scope.walls,scope.floors,scope.parts]) {
      for(const surface of Object.values(surfaces??{})) if(sha.test(surface.sha256)) hashes.add(surface.sha256);
    }
  }
  for(const row of [...state.model?.meshes??[],...state.design?.instances??[]]) {
    const digest=(assets.get(row.assetRevision)?.sha256??row.assetRevision)?.replace(/^sha256:/,'');
    if(sha.test(digest)) hashes.add(digest);
  }
  return hashes;
}
// Operator hook after importing the trusted project's blobs and state. No
// editor credential, project URL or compute instance is needed to seed packs.
export function prepackSourceInputs({retained,state}) {
  return prepackInputs({retained,inputs:assetInputs(state)});
}
export function createCloudflareSourceHost({projectId,artifacts,name,id,initialCommit,entrypoints=[],revisionBindings={},
  runtimeDigest,compute,bucket,retained,previewOrigin,previewSecret,roomDrafts=false,draftDetail,
  prewarmEnabled=true,assetPacksEnabled=true,logSourcePerformance=true,
  maxInventoryEntries=Number.MAX_SAFE_INTEGER,checkoutBaseline=false,outputListing}) {
  if(!Number.isSafeInteger(maxInventoryEntries) || maxInventoryEntries<0 || typeof checkoutBaseline!=='boolean' ||
      (outputListing!==undefined && ![outputListing?.minFiles,outputListing?.maxPages].every(n=>Number.isSafeInteger(n) && n>0)))
    throw new TypeError('Invalid source transport limits.');
  const origin=new URL(previewOrigin);
  if(origin.protocol!=='https:' || origin.origin!==previewOrigin || origin.username || origin.password) throw new TypeError('Configure a dedicated HTTPS preview origin.');
  if(!compute?.fetch || !bucket?.put || !retained?.get || typeof previewSecret!=='string' || previewSecret.length<32) throw new TypeError('Configure private compute, preview storage and signing credentials.');
  const prefix=keyPrefix(projectId);
  const base='/api/projects/'+encodeURIComponent(projectId)+'/source-previews/';
  const ownerDigest=owner=>sha256Hex(encode.encode(JSON.stringify([projectId,owner])));
  async function call(path,body,method='POST') {
    const init={method};
    if(body!=null) {
      const json=typeof body==='object' && typeof body?.getReader!=='function' && !(body instanceof Uint8Array);
      init.body=json?JSON.stringify(body):body;
      if(json) init.headers={'Content-Type':'application/json'};
      else if (typeof body?.getReader==='function') init.duplex='half';
    }
    const response=await compute.fetch(new Request('http://private-compute/'+path,init));
    if(path==='render' && response.status===404) {
      await response.body?.cancel();
      return response;
    }
    if(!response.ok) throw projectError(502,'source_compute_failed',(await response.text()).slice(0,1500));
    return response;
  }
  const repository=createArtifactsSourceRepository({artifacts,name,id,initialCommit,entrypoints,git:async request=>{
    if (request.operation==='inspectRecords') {
      const proof=await (await call('git',request)).json();
      return runtimeDigest && proof?.runtimeDigest===runtimeDigest ? proof : null;
    }
    const attachments=new Set((request.args.edits??[]).filter(e=>e.op==='attach').map(e=>e.sha256));
    if(!attachments.size) return (await call('git',request)).json();
    const attachmentJob=crypto.randomUUID();
    await call('jobs/'+attachmentJob,{repositoryId:id});
    try {
      for(const hash of attachments) {
        if(!sha.test(hash)) throw projectError(400,'invalid_source_edit','Invalid attachment digest.');
        const asset=await retained.get(hash);
        if(!asset) throw projectError(400,'invalid_source_edit','The attachment has not been retained by this project.');
        await call('jobs/'+attachmentJob+'/assets/'+hash,asset.body,'PUT');
      }
      return await (await call('git',{...request,attachmentJob})).json();
    } finally {await call('jobs/'+attachmentJob,null,'DELETE').catch(()=>{});}
  }});
  repository.bindingForRevision=async revisionId=>{
    if(!Object.hasOwn(revisionBindings,revisionId)) return null;
    const hash=revisionBindings[revisionId];
    if(!sha.test(hash)) throw new Error('The registered source migration binding has an invalid digest.');
    const item=await bucket.get(prefix+'bindings/'+hash);
    if(!item) throw new Error('The registered source migration binding is unavailable.');
    const bytes=await item.arrayBuffer();
    if(await sha256Hex(bytes)!==hash) throw new Error('The registered source migration binding failed verification.');
    return JSON.parse(new TextDecoder().decode(bytes));
  };
  async function prepareInputs(job,hashes,cacheOwner,cleanBuild,commit,metrics) {
    // The project registry, never a compute cache hit, authorizes a blob.
    // Hosts without metadata support upload every available asset.
    // Above the negotiated protocol limit, transfer the full inputs directly.
    // Cache capacity is a separate compute-side decision.
    const registered=cacheOwner && hashes.size<=maxInventoryEntries && typeof retained.info==='function';
    const sizes=registered && retained.registeredSizes?.(hashes);
    const inputs=registered ? [...hashes].filter(hash=>sizes ? sizes.has(hash) : retained.info(hash)) : [...hashes];
    const negotiate=registered && !cleanBuild && inputs.length>0;
    const persistence=!cleanBuild && typeof bucket.get==='function';
    const offer=cacheOwner && (inputs.length>0 || persistence) && sourceOid(commit) && sha.test(runtimeDigest);
    const grant=offer && persistence && await partGrant({prefix,secret:previewSecret,cacheOwner,repositoryId:id,runtimeDigest});
    const fresh=offer && registered && cleanBuild && inputs.length>1;
    const jobStart=performance.now();
    // A large job restores its private input files while the coordinator
    // checks the same inventory in storage. Never carry checks between jobs.
    const startJob=call('jobs/'+job,{repositoryId:id,...(negotiate?{cacheOwner,retainedAssets:inputs}:{}),
      ...(grant?{partPersistence:1,partGrant:grant}:{}),
      ...(fresh?{freshAssets:inputs}:{}),
      ...(offer?{cacheOwner,checkoutCommit:commit,runtimeDigest,...(negotiate||fresh?{assetBatch:1}:{})}:{})})
      .finally(()=>{metrics.jobMs=elapsedMs(jobStart);});
    const verification=negotiate && inputs.length>=12 && retained.verifiedHeads
      ? Promise.resolve().then(()=>retained.verifiedHeads(inputs)).catch(()=>undefined)
      : undefined;
    const start=await startJob;
    Object.assign(metrics,computeTiming(start));
    const reply=(negotiate || offer) && start.body ? await start.json() : null;
    if(!negotiate && !offer) await start.body?.cancel();
    let missing;
    if(reply?.missingAssets!==undefined) {
      const requested=new Set(inputs);
      if(!(negotiate || fresh) || reply.id!==job || !Array.isArray(reply.missingAssets) ||
          reply.missingAssets.some(hash=>!requested.delete(hash)) ||
          (fresh && (requested.size || reply.assetBatch!==1 || !reply.checkoutCommit)))
        throw Error('The source builder returned an invalid input inventory.');
      missing=new Set(reply.missingAssets);
    }
    // An older server omits checkoutCommit. Never send a credential to the
    // separate endpoint unless this job confirmed the exact runtime and pin.
    if(reply?.checkoutCommit!==undefined && (!offer || reply.id!==job || reply.runtimeDigest!==runtimeDigest || reply.checkoutCommit!==commit))
      throw Error('The source builder returned an invalid checkout binding.');
    metrics.inputAssets=inputs.length;
    if(missing) metrics.cachedAssets=inputs.length-missing.size;
    const upload=async restoreJob=>uploadInputs({retained,inputs,missing,metrics,restoreJob,verifiedHeads:await verification,packs:assetPacksEnabled && !cleanBuild,
      batch:missing && reply.checkoutCommit!==undefined && reply.assetBatch===1,
      put:async(suffix,body)=>{await (await call('jobs/'+job+'/assets'+suffix,body,'PUT')).body?.cancel();}
    });
    const offered=reply?.partPersistence;
    const parts=grant && reply?.checkoutCommit!==undefined && typeof offered?.scope==='string' && sha.test(offered.scope)
      ? {call,job,bucket,prefix,secret:previewSecret,scope:offered.scope,cacheOwner,partGrant:grant} : null;
    return {upload,parallel:!!inputs.length && reply?.checkoutCommit!==undefined && (!missing || missing.size>0),
      parts,restore:!!parts && offered.restore===true};
  }
  const inputsFor=(state,roomId)=>draftRoomInputs(state,roomId)??assetInputs(state);
  function previewInputScope({state,draftRoomId}) {
    if(typeof retained.info!=='function') return null;
    const registered=[];
    const hashes=inputsFor(state,draftRoomId);
    const sizes=retained.registeredSizes?.(hashes);
    for(const hash of hashes) {
      if(sizes) {
        if(sizes.has(hash)) registered.push([hash,sizes.get(hash)]);
      } else {
        const record=retained.info(hash);
        if(record) registered.push([hash,record.byteLength]);
      }
    }
    return registered;
  }
  async function build(input) {
    const started=performance.now();
    const draft=input.draftPreview===true;
    const metrics={mode:!draft?'strict':input.deferValidation===true && !input.cleanBuild?'deferred':'preview',
      cleanBuild:input.cleanBuild===true,roomDraft:!!(roomDrafts && draft && !input.cleanBuild && input.view?.roomId),
      includeStill:input.view?.includeStill===true,outcome:'error'};
    try {
      const result=await runBuild(input,metrics,started);
      metrics.outcome=result.status==='ready'?'ready':'failed';
      if(metrics.computeState || metrics.packetReads || metrics.restorePartsMs!==undefined ||
         metrics.savePartsMs!==undefined || metrics.listedOutputFileCount!==undefined) {
        // Stored profiles describe the original build. The source_preview
        // event records this request's actual wait even for a replay.
        const {mode,roomDraft,cleanBuild,includeStill,outcome,...timings}=metrics;
        result.profile={...result.profile,host:{...result.profile?.host,...timings,elapsedMs:elapsedMs(started)}};
      }
      return result;
    } finally {
      if(logSourcePerformance) logPerformance('source_build',started,metrics);
    }
  }
  async function runBuild(input,metrics,started) {
    async function timed(key,run) {
      const start=performance.now();
      try {return await run();}
      finally {metrics[key]=elapsedMs(start);}
    }
    const job=crypto.randomUUID();
    const repo=await artifacts.get(name);
    try {
      const [info,cacheOwner]=await Promise.all([repo.info(),typeof input.cacheOwner==='string' ? ownerDigest(input.cacheOwner) : undefined]);
      if(info.id!==id || input.projectId!==projectId) throw new Error('Project source identity mismatch.');
      const draftRoomId=roomDrafts && input.draftPreview===true && !input.cleanBuild ? input.view?.roomId : undefined;
      const source={repositoryId:id,remote:info.remote,commit:input.sourceCommit,cacheOwner,cleanBuild:input.cleanBuild===true};
      const {upload,parallel,parts,restore}=await prepareInputs(job,inputsFor(input.state,draftRoomId),
        cacheOwner,source.cleanBuild,source.commit,metrics);
      metrics.prepareMs=elapsedMs(started);
      metrics.parallel=parallel;
      const post=async(action,fields)=>(await call('jobs/'+job+'/'+action,{...source,...fields})).json();
      async function withReadToken(action,fields) {
        const credential=await repo.createToken('read',300);
        try {return await post(action,{...fields,token:credential.plaintext});}
        finally {await repo.revokeToken(credential.id);}
      }
      const buildInput={state:withoutProjectExtensions(input.state),draftPreview:input.draftPreview===true,view:input.view??{},
        ...(typeof input.workingCopyId==='string' && Number.isSafeInteger(input.draftVersion)
          ? {workingCopyId:input.workingCopyId,draftVersion:input.draftVersion}:{}),
        ...(!source.cleanBuild && !draftRoomId && input.continuationId ? {continuationId:input.continuationId}:{}),
        ...(input.skipHandoff===true?{skipHandoff:true}:{}),
        ...(input.deferValidation===true && input.draftPreview===true && !source.cleanBuild?{deferValidation:true}:{}),
        ...(input.prepareStill?{prepareStill:true}:{}),...(draftRoomId?{draftRoomId,draftDetail}:{})};
      const baselineCommit=parallel && checkoutBaseline ? input.state?.importProvenance?.sourceBindings?.baselineCommit : undefined;
      if(baselineCommit!==undefined && !sourceOid(baselineCommit)) throw Error('Invalid checkout baseline.');
      let result;
      const restoreJob=restore ? timed('restorePartsMs',()=>restoreParts(parts)).then(count=>{metrics.restoredParts=count;}) : undefined;
      if(parallel) {
        // Drain both operations (including revocation) before DELETE, even if
        // one fails. Only compilation may consume the prepared directory.
        const [files,checkout]=await Promise.allSettled([
          timed('uploadMs',()=>upload(restoreJob)),
          timed('checkoutMs',()=>withReadToken('checkout',{runtimeDigest,baselineCommit})),
          restoreJob
        ]);
        if(files.status==='rejected') throw files.reason;
        if(checkout.status==='rejected') throw checkout.reason;
        const receipt=checkout.value;
        if(receipt.status==='failed') return receipt;
        if(receipt.id!==job || receipt.runtimeDigest!==runtimeDigest || receipt.commit!==source.commit)
          throw Error('The builder did not prepare the requested source commit.');
        result=await timed('buildMs',()=>post('build',{...buildInput,prepared:true}));
      } else {
        try {await timed('uploadMs',()=>upload(restoreJob));} finally {await restoreJob;}
        result=await timed('buildMs',()=>withReadToken('build',buildInput));
      }
      if(result.status==='failed') return result;
      if(runtimeDigest && result.runtimeDigest!==runtimeDigest) throw projectError(503,'source_runtime_mismatch','The source builder did not run the configured Turnkey release.');
      if(result.draftRoomId!==draftRoomId || (draftRoomId && (!result.draftPreview || result.strictValidated)))
        throw Error('The build did not match the requested draft scope.');
      Object.assign(metrics,compilerMetrics(result.profile));
      const outputStarted=performance.now();
      const entries=await verifiedInventory(result.outputId,result.manifest?.files);
      // Multiple logical paths may identify the same immutable output.
      const outputs=new Map(entries.map(([name,hash])=>[hash,name]));
      metrics.outputFiles=outputs.size;
      metrics.writtenFiles=metrics.writtenBytes=0;
      const sizes=outputListing
        ? await listedOutputSizes(bucket,prefix+'files/',outputs.keys(),outputListing)
        : await objectSizes(bucket,prefix+'files/',outputs.keys());
      if(outputListing) metrics.listedOutputFileCount=sizes.size;
      await transferBatch(outputs,async ([hash,name])=>{
        const key=prefix+'files/'+hash;
        if(outputListing) {
          const size=sizes.get(hash)??(await bucket.head(key))?.size;
          if(Number.isSafeInteger(size) && size>0) return;
        } else if(sizes ? sizes.get(hash)>0 : await bucket.head(key)) return;
        const file=await call('jobs/'+job+'/output/'+name,null,'GET');
        const length=Number(file.headers.get('content-length'));
        if(!Number.isSafeInteger(length)||length<=0) throw new Error('The output must have a known length.');
        // R2 independently checks the digest on the streamed write.
        await bucket.put(key,file.body,{sha256:hash});
        metrics.writtenFiles++;
        metrics.writtenBytes=Math.min(Number.MAX_SAFE_INTEGER,metrics.writtenBytes+length);
      });
      await bucket.put(prefix+'manifests/'+result.outputId,JSON.stringify({files:Object.fromEntries(entries)}));
      metrics.outputMs=elapsedMs(outputStarted);
      if(parts && result.strictValidated===true && !result.draftPreview && !result.diagnostics?.length &&
          !draftRoomId && result.persistParts?.length) {
        metrics.savedParts=await timed('savePartsMs',()=>saveParts({...parts,manifest:result.persistParts,files:result.manifest.files}));
      }
      return {status:'ready',...(result.strictValidated===true ? {strictValidated:true} : {}),
        ...(result.renderWarnings?.length?{renderWarnings:result.renderWarnings}:{}),
        ...(draftRoomId?{draftRoomId}:{}),
        ...(result.draftPreview ? {draftPreview:true} : {}),...(result.diagnostics?.length ? {diagnostics:result.diagnostics} : {}),
        ...(result.still?{still:result.still}:{}),outputId:result.outputId,viewerUrl:base+result.outputId+'/index.html',
        sceneFingerprint:result.manifest.files['scene.json'],roomFingerprints:result.roomFingerprints,sharedFingerprint:result.sharedFingerprint,
        ...(sha.test(result.runtimeDigest)?{runtimeDigest:result.runtimeDigest}:{}),...(result.profile?{profile:result.profile}:{})};
    } finally {
      const cleanupStarted=performance.now();
      repo[Symbol.dispose]?.();
      await call('jobs/'+job,null,'DELETE').catch(()=>{});
      metrics.cleanupMs=elapsedMs(cleanupStarted);
    }
  }
  async function previewRoute(request,authoring,identity) {
    const url=new URL(request.url);
    const match=/^([0-9a-f]{64})\/index\.html$/.exec(url.pathname.slice(base.length));
    if(!['GET','HEAD'].includes(request.method)||!match||url.origin===origin.origin||!authoring.canView(match[1],identity)) return missing();
    const key=await signingKey(previewSecret);
    // A stable private cache namespace, never a grant. Each revalidation
    // still presents the current signed output and checks its inventory.
    const scope=new Uint8Array(await crypto.subtle.sign('HMAC',key,encode.encode(JSON.stringify(['geometry',projectId,identity.actor??identity]))));
    const token=tokenBody(JSON.stringify([projectId,match[1],Math.floor(Date.now()/1000)+900,Array.from(scope,b=>b.toString(16).padStart(2,'0')).join('')]));
    const signature=new Uint8Array(await crypto.subtle.sign('HMAC',key,encode.encode(token)));
    const mac=Array.from(signature,b=>b.toString(16).padStart(2,'0')).join('');
    return new Response(null,{status:302,headers:{Location:origin.origin+'/'+token+'/'+mac+'/index.html'+url.search,'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer'}});
  }
  async function retainedSceneFingerprint(outputId) {
    if (!sha.test(outputId)) return null;
    const object=await bucket.get(prefix+'manifests/'+outputId);
    if (!object) return null;
    const {files}=await object.json();
    try {await verifiedInventory(outputId,files);return files['scene.json'];}
    catch {return null;}
  }
  async function retainedSceneWithRecords({outputId,sceneFingerprint},records) {
    if (!sha.test(sceneFingerprint) || await retainedSceneFingerprint(outputId)!==sceneFingerprint) return null;
    const blob=await bucket.get(prefix+'files/'+sceneFingerprint);
    return sceneFingerprintWithRecords(blob,sceneFingerprint,records);
  }
  async function verifyRetainedPreview({outputId,sceneFingerprint}) {
    if(!sha.test(outputId) || !sha.test(sceneFingerprint)) return false;
    const object=await bucket.get(prefix+'manifests/'+outputId);
    if(!object) return false;
    const {files}=await object.json();
    if(files?.['scene.json']!==sceneFingerprint) return false;
    try {await verifiedInventory(outputId,files);}
    catch {return false;}
    const hashes=new Set(Object.values(files));
    const sizes=await objectSizes(bucket,prefix+'files/',hashes);
    if(sizes) return [...hashes].every(hash=>sizes.get(hash)>0);
    let complete=true;
    await transferBatch(hashes,async hash=>{
      const head=await bucket.head(prefix+'files/'+hash);
      if(!head || head.size===0) complete=false;
    });
    return complete;
  }
  const renderStill=runtimeDigest && retainedRenderer({bucket,prefix,runtimeDigest,repositoryId:id,call,transferBatch,ownerDigest});
  async function prewarm() {
    const response=await call('prewarm');
    await response.body?.cancel();
  }
  return {repository,build,logSourcePerformance,renderStill,...(prewarmEnabled?{prewarm}:{}),runtimeDigest,previewRoute,retainedSceneFingerprint,retainedSceneWithRecords,verifyRetainedPreview,previewInputScope,shareUnrenderedPreviews:true,roomDrafts,draftDetail};
}

export async function serveCloudflareSourcePreview(request,{bucket,previewSecret,allowedOrigin,previewTypography,editorOrigin}) {
  const url=new URL(request.url);
  if(!['GET','HEAD'].includes(request.method)||url.protocol!=='https:'||url.origin!==allowedOrigin||
      request.headers.has('Upgrade')) return missing();
  if(editorOrigin!==undefined && !/^https:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[0-9]+)?$/.test(editorOrigin)) return missing();
  const asset=/^\/geometry\/([a-f0-9]{64})\/([a-f0-9]{64})$/.exec(url.pathname);
  const grant=asset ? request.headers.get('X-Turnkey-Preview') : url.pathname;
  const match=/^\/([A-Za-z0-9_-]{1,3000})\/([a-f0-9]{64})\/(.+)$/.exec(grant);
  if(!match || !safeFile(match[3]) || (asset && match[3]!=='index.html')) return missing();
  const [,token,mac]=match;
  const name=asset ? 'blobs/'+asset[2] : match[3];
  if(!previewRequest(request,url.origin,new Set(editorOrigin?[editorOrigin]:[]),name,asset)) return missing();
  const signature=Uint8Array.from(mac.match(/../g),h=>parseInt(h,16));
  if(!await crypto.subtle.verify('HMAC',await signingKey(previewSecret),signature,encode.encode(token))) return missing();
  let projectId,outputId,expires,geometryScope;
  try {
    const bytes=Uint8Array.from(atob(token.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
    [projectId,outputId,expires,geometryScope]=JSON.parse(new TextDecoder().decode(bytes));
  } catch{return missing();}
  if(typeof projectId!=='string'||!sha.test(outputId)||!Number.isSafeInteger(expires)||expires<Math.floor(Date.now()/1000)) return missing();
  if(asset && geometryScope!==asset[1]) return missing();
  const root=keyPrefix(projectId),document=await bucket.get(root+'manifests/'+outputId);
  if(!document) return missing();
  const {files}=await document.json();
  const id=files?.[name];
  if(!sha.test(id)) return missing();
  const adapt=request.method==='GET' && name==='viewer.css' && previewTypography && historicalPreviewStyle(id);
  if(adapt || asset) {
    try {await verifiedInventory(outputId,files);}
    catch {return missing();}
  }
  if(asset) {
    const headers={'Cache-Control':'private, no-cache, must-revalidate',ETag:'"'+id+'"'};
    if(request.headers.get('If-None-Match')===headers.ETag) return new Response(null,{status:304,headers});
    const item=await bucket.get(root+'files/'+id);
    return item ? new Response(request.method==='HEAD'?null:item.body,{headers:{...headers,
      'Content-Type':'application/json','X-Content-Type-Options':'nosniff'}}) : missing();
  }
  const item=await bucket.get(root+'files/'+id);
  if(!item) return missing();
  const types={'index.html':'text/html; charset=utf-8','viewer.js':'application/javascript','viewer.css':'text/css'};
  const ancestors=editorOrigin ? '; frame-ancestors '+editorOrigin : '';
  const response=new Response(request.method==='HEAD'?null:item.body,{headers:{'Content-Type':types[name]??'application/json','Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer',Vary:'Origin',
    'Content-Security-Policy':"default-src 'none'; script-src "+allowedOrigin+"; style-src "+allowedOrigin+"; connect-src "+allowedOrigin+"; font-src data:; img-src data: blob:; base-uri 'none'; form-action 'none'"+ancestors }});
  if(name!=='index.html' && request.headers.get('Origin')==='null') response.headers.set('Access-Control-Allow-Origin','null');
  if(name==='scene.json' && sha.test(geometryScope)) response.headers.set('X-Turnkey-Geometry',geometryScope);
  return adapt ? previewStylesResponse(request,response,previewTypography,id) : response;
}

// The deployment, not a tool argument, selects its project and authority.
// Existing project hosts may use this factory with their own account/legacy routes.
export function sourceHostFromBindings({env,projectId,retained}) {
  if(projectId!==env.SOURCE_PROJECT_ID || !env.SOURCE_ARTIFACTS) return null;
  const runtimeDigest=env.SOURCE_RUNTIME_SHA256;
  if(!sha.test(runtimeDigest)) throw new TypeError('Pin SOURCE_RUNTIME_SHA256 on the project and compute Workers.');
  return createCloudflareSourceHost({projectId,artifacts:env.SOURCE_ARTIFACTS,name:env.SOURCE_REPOSITORY_NAME,
    roomDrafts:env.SOURCE_ROOM_DRAFTS===true,draftDetail:env.SOURCE_DRAFT_DETAIL,prewarmEnabled:env.SOURCE_PREWARM===true,
    assetPacksEnabled:env.SOURCE_ASSET_PACKS===true,
    id:env.SOURCE_REPOSITORY_ID,initialCommit:env.SOURCE_INITIAL_COMMIT,entrypoints:env.SOURCE_ENTRYPOINTS??[],revisionBindings:env.SOURCE_REVISION_BINDINGS??{},
    runtimeDigest,compute:env.SOURCE_COMPUTE.get(env.SOURCE_COMPUTE.idFromName(JSON.stringify([projectId,runtimeDigest]))),
    bucket:env.SOURCE_OUTPUTS,retained,previewOrigin:env.SOURCE_PREVIEW_ORIGIN,previewSecret:env.SOURCE_PREVIEW_SECRET});
}

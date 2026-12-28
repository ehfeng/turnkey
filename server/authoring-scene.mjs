import { createHash } from 'node:crypto';
import { measurePlacementEnvelope, verifyPlacementEnvelope } from './placement-envelope.mjs';
import { parseFurniture } from '../lib/furniture.mjs';
import { viewAssetRevisions } from '../lib/house-model.mjs';
import { validateProjectModel } from '../shared/project-model.mjs';
import { withoutProjectExtensions } from '../shared/project-extensions.mjs';
import { sourcePath } from './source-paths.mjs';
import { runSourceBuilders } from './authoring-runtime.mjs';
import { measuredProceduralPlacements, validateProceduralPlacements } from './authored-placements.mjs';
import { retainedPartJobs } from './authoring-retained.mjs';
import { roomProjection } from './room-projection.mjs';
import {validateRoomEnvironment} from '../shared/room-environment.mjs';
import { validatePendingPlacements } from './retained-placements.mjs';
import { planGeometryUnit, planRetainedUnit } from './source-part-plan.mjs';
import {openBuilderHandoff,sharedBuilderPlan,materialTransfer} from './source-handoff.mjs';
import { draftRoomPlan } from './draft-room.mjs';
import { reviewSurfaces } from './surface-review.mjs';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const sha = id => /^(?:sha256:)?([a-f0-9]{64})$/.exec(id)?.[1];
const encode = value => Buffer.from(JSON.stringify(value));
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

// Three allocates random resource IDs even on an identical rebuild. Rename
// only IDs owned by the document, preserving links such as material bindings.
function stableDocument(document,remember) {
  let reusable=Boolean(remember);
  const ids = new Map();
  const visit = item => {
    if (!item || typeof item !== 'object') return;
    if (uuid.test(item.uuid) && !ids.has(item.uuid)) {
      ids.set(item.uuid,'00000000-0000-4000-8000-' + (ids.size+1).toString(16).padStart(12,'0'));
    }
    const values=Array.isArray(item) ? item : Object.values(item);
    for (let i=0;i<values.length;i++) {
      const value=values[i];
      if (typeof value==='object') visit(value);
      // A custom guest serializer can emit -0 or an overflowing JSON number.
      // Encoding changes those values, so assembly must read the stored bytes.
      else if (typeof value==='number' && (!Number.isFinite(value) || Object.is(value,-0))) reusable=false;
    }
  };
  visit(document);
  // Keep large numeric buffers on JSON.stringify's native path. Projections
  // share nodes with other rooms, so copy only branches with rewritten IDs.
  function normalize(value) {
    if (typeof value === 'string') return ids.get(value) ?? value;
    if (!value || typeof value !== 'object') return value;
    let result=value;
    if (Array.isArray(value)) {
      for (let i=0;i<value.length;i++) {
        if (typeof value[i]==='number') continue;
        const next=normalize(value[i]);
        if (next===value[i]) continue;
        if (result===value) result=value.slice();
        result[i]=next;
      }
    } else {
      for (const key of Object.keys(value)) {
        const next=normalize(value[key]);
        if (next===value[key]) continue;
        if (result===value) result={...value};
        result[key]=next;
      }
    }
    return result;
  }
  const normalized=ids.size ? normalize(document) : document;
  const bytes=encode(normalized);
  if(reusable) remember(bytes,normalized);
  return bytes;
}

// Both inputs have crossed a JSON boundary. Compare in serialization order.
// Only UUID rewrites or overflowing JSON numbers can erase a difference.
// In those cases defer to the canonical bytes instead of guessing.
function compareDocuments(a,b) {
  if(a===b) return true;
  if(!a || !b || typeof a!=='object' || typeof b!=='object') {
    if(typeof a==='string' && typeof b==='string' && uuid.test(a) && uuid.test(b)) return;
    if(typeof a==='number' && !Number.isFinite(a) || typeof b==='number' && !Number.isFinite(b)) return;
    return false;
  }
  let result=true;
  if(Array.isArray(a)) {
    if(!Array.isArray(b) || a.length!==b.length) return false;
    for(let i=0;i<a.length;i++) if(a[i]!==b[i]) {
      const same=compareDocuments(a[i],b[i]);
      if(same===false) return false;
      if(same===undefined) result=undefined;
    }
    return result;
  }
  if(Array.isArray(b)) return false;
  const keys=Object.keys(a),other=Object.keys(b);
  if(keys.length!==other.length) return false;
  for(let i=0;i<keys.length;i++) {
    const k=keys[i];
    if(k!==other[i]) return false;
    const same=compareDocuments(a[k],b[k]);
    if(same===false) return false;
    if(same===undefined) result=undefined;
  }
  return result;
}

// Removing material depth bias must leave the entire captured presentation
// intact, including resource sharing, geometry, transforms and room metadata.
// Do not strip similarly named fields on nodes or in authored user data.
function withoutDepthBias(document) {
  if(!Array.isArray(document?.materials) || !document.materials.length) return;
  const materials=[];
  for(const material of document.materials) {
    if(!material || typeof material!=='object' || Array.isArray(material)) return;
    const {polygonOffset,polygonOffsetFactor,polygonOffsetUnits,...rest}=material;
    if(polygonOffset!==undefined && typeof polygonOffset!=='boolean' ||
       polygonOffsetFactor!==undefined && !Number.isFinite(polygonOffsetFactor) ||
       polygonOffsetUnits!==undefined && !Number.isFinite(polygonOffsetUnits)) return;
    materials.push(rest);
  }
  return {...document,materials};
}

async function buildDocuments(jobs,{inputs,read,state,manifest,incrementalPolicy,runtimeDigest,partCache,geometry,
  deadlineAt,quickjsTimeoutMs=90_000,assemblyReserveMs=15_000,onProfile,handoff,compactInputs}) {
  const options={read,state,runtime:manifest.runtime,imports:manifest.imports,deadlineAt,quickjsTimeoutMs,assemblyReserveMs,onProfile};
  const executed=new Set(),hits=new Set();
  async function run(group,key) {
    // Never change the inputs of a browser build, a clean build or a
    // shared invocation containing an unrecognized editor.
    let transfer;
    if(compactInputs && (group.runtime??'quickjs')==='quickjs') {
      if(group.isolation) transfer=materialTransfer(group.jobs,{isolatedRead:group.read});
      else {
        const plan=sharedBuilderPlan(group.jobs,group.read,group.imports);
        key=plan?.key ?? handoff?.sharedKey(group.jobs);
        if(plan?.paint) transfer=materialTransfer(group.jobs,plan);
      }
      // The handoff stores raw guest output. Only consume placeholders
      // when this invocation can restore exactly the same documents.
      if(transfer && handoff) key+=':paint:'+transfer.indices.join(',');
    }
    let docs=handoff?.read(key,group.jobs.length);
    if(docs) {
      for(const job of group.jobs) hits.add(job);
    } else {
      for(const job of group.jobs) executed.add(job);
      docs=await runSourceBuilders({...group,jobs:transfer?.jobs??group.jobs,numericInputs:compactInputs,
        ...(handoff && key?{onDocuments:text=>handoff.capture(key,text)}:{})});
    }
    return transfer?transfer.restore(docs):docs;
  }
  const full=async reason=>{
    // A retry through the shared VM replaces every earlier partial result.
    if(reason==='boundary' || reason==='module_budget') {
      handoff?.discard();
      handoff=undefined;
    }
    hits.clear();
    const documents=jobs.length?run({...options,jobs}):[];
    onProfile({type:'incremental',eligible:0,reused:0,rebuilt:jobs.length-hits.size,handoffHits:hits.size,reason});
    return {documents:await documents,cacheWrites:new Map(),prepared:new Map(),executed};
  };
  if((jobs[0]?.retained ? !incrementalPolicy?.length : !runtimeDigest) ||
      manifest.runtime && manifest.runtime!=='quickjs') return full('unconfigured');
  if(jobs.some(job=>inputs.get(job)?.uncertain)) return full('unresolved_dependency');
  const plans=jobs.map(job=>{
    if(!job.retained) return planGeometryUnit({job,read,imports:manifest.imports,runtimeDigest});
    const part=inputs.get(job);
    return part && planRetainedUnit({job,...part,read,imports:manifest.imports,runtimeDigest,policy:incrementalPolicy});
  });
  const shared=[];
  for(const [index,plan] of plans.entries()) if(!plan) shared.push(index);
  if(shared.length===jobs.length && jobs.length) return full('ineligible');
  const moduleSizes=new Map(plans.flatMap(plan=>plan?.moduleSizes??[]));
  const moduleLimit=32*1024*1024;
  let moduleBytes=[...moduleSizes.values()].reduce((total,bytes)=>total+bytes,0);
  if(moduleBytes>moduleLimit) return full('module_budget');

  // The complete build has one runtime budget, including a conservative retry
  // through the shared runtime when an isolated boundary cannot be enforced.
  options.deadlineAt=Math.min(deadlineAt??Infinity,Date.now()+quickjsTimeoutMs+assemblyReserveMs);
  const documents=new Array(jobs.length),cacheWrites=new Map(),prepared=new Map(),parts=[];
  const profileFor=indices=>event=>onProfile(event.type==='builder'?{...event,index:indices[event.index]}:event);
  if(shared.length) {
    // Ordinary builders can share module state and the complete project. Keep
    // them together, including standalone room variants, in their original order.
    // Count their actual imports against the same budget as the isolated graphs.
    const readShared=path=>{
      const bytes=read(path);
      if(bytes && !moduleSizes.has(path)) {
        moduleSizes.set(path,bytes.byteLength);
        moduleBytes+=bytes.byteLength;
      }
      return bytes;
    };
    const group=shared.map(i=>jobs[i]);
    const built=await run({...options,read:readShared,jobs:group,onProfile:profileFor(shared)});
    if(moduleBytes>moduleLimit) return full('module_budget');
    for(const [i,index] of shared.entries()) documents[index]=built[i];
  }
  // Only compiler-owned cache records can bypass document normalization.
  // Limit outstanding disk reads, and keep builder results out of this map.
  if(partCache?.getPrepared) {
    const start=performance.now();
    for(let i=0;i<plans.length;i+=6) {
      await Promise.all(plans.slice(i,i+6).map(async(plan,offset)=>{
        if(!plan) return;
        const hit=await partCache.getPrepared(plan.key);
        if(hit) {
          prepared.set(i+offset,hit);
          geometry.preparedBytes+=hit.bytes?.byteLength??0;
        }
      }));
    }
    geometry.cacheReadMs=performance.now()-start;
  }
  let reused=0;
  try {
    for(const [index,job] of jobs.entries()) {
      const plan=plans[index];
      const identity=job.retained ? {partId:job.retained.id,...(job.retained.scopeRoomId?{scopeRoomId:job.retained.scopeRoomId}:{})} :
        job.roomId ? {roomId:job.roomId} : {assetId:job.assetId};
      if(hits.has(job)) {
        parts.push({...identity,status:'reused',reason:'handoff'});
        continue;
      }
      if(!plan) {
        parts.push({...identity,status:'rebuilt',reason:'ineligible'});
        continue;
      }
      if(partCache && !partCache.getPrepared) documents[index]=await partCache.get(plan.key);
      if(prepared.has(index) || documents[index]) {
        reused++;
        parts.push({...identity,status:'reused'});
        continue;
      }
      const [built]=await run({...options,jobs:[job],state:undefined,isolation:{allowedPaths:new Set(plan.allowedPaths),math:plan.math},
        onProfile:profileFor([index])},plan.key);
      documents[index]=built;
      cacheWrites.set(index,plan.key);
      parts.push({...identity,...(hits.has(job)?{status:'reused',reason:'handoff'}:{status:'rebuilt'})});
    }
  } catch(error) {
    if(error.kind!=='source_incremental_boundary') throw error;
    return full('boundary');
  }
  onProfile({type:'incremental',eligible:plans.length-shared.length,reused,rebuilt:jobs.length-reused-hits.size,handoffHits:hits.size,parts});
  return {documents,cacheWrites,prepared,executed};
}

// Dependency inspection uses the exact full-build selection without reading
// captured meshes, executing project code or running placement checks.
function sourceJobs({captured,rooms,manifest,preview,read,draftRoom}) {
  const jobs = captured ?? [];
  const entries=captured ? [] : rooms.map(room=>({room,
    path:sourcePath(manifest.rooms?.[room.id]?.path ?? 'rooms/' + room.id + '/model/build.mjs')}));
  // Discovery and module loading both read the same pinned builder. Use the
  // worker's bounded Git batch, retaining on-demand reads for other hosts.
  if(entries.length) read.prefetch?.(entries.map(entry=>entry.path));
  for (const {room,path} of entries) {
    if (!read(path)) {
      if (manifest.rooms?.[room.id]) throw Error('Missing room builder ' + path);
      continue;
    }
    // The isolated runtime can resolve the schedule only after it loads the
    // builder's options and DEFAULT_OPTION from this exact source revision.
    const option = manifest.rooms?.[room.id]?.option;
    const schedule = read('rooms/' + room.id + '/furniture.csv');
    jobs.push({roomId:room.id,path,method:'buildRoom',option,furniture:schedule ? parseFurniture(schedule.toString('utf8')) : []});
  }
  for (const [assetId,path] of Object.entries(captured ? {} : manifest.assets ?? {})) {
    if(draftRoom && !draftRoom.assets.has(assetId)) continue;
    if (!preview.catalog.assets.some(a => a.id === assetId)) throw Error('Unknown catalog asset ' + assetId);
    jobs.push({assetId,path:sourcePath(path),method:'buildAsset'});
  }
  if (!draftRoom && !captured && !jobs.length) throw Error('No source builders were found. Add a room builder or bind an asset in turnkey.source.json.');
  return jobs;
}

export async function sourceEntries({state,read,changedPathsSince,graphs}) {
  const manifest=JSON.parse(read('turnkey.source.json')?.toString('utf8') ?? '{}');
  const captured=await retainedPartJobs({state,preview:state,read,changedPathsSince,imports:manifest.imports??{},entriesOnly:true,graphs});
  return {manifest,jobs:sourceJobs({captured,rooms:state.model.rooms,manifest,preview:state,read})};
}

export async function compileSourceScene({state,read,readAsset,changedPathsSince,draftPreview=false,deferValidation=false,draftRoomId,draftDetail={},onStage=()=>{},onProfile=()=>{},deadlineAt,quickjsTimeoutMs,assemblyReserveMs,
  incrementalPolicy,runtimeDigest,partCache,handoff}) {
  // This entry point is also called directly, outside a working copy.
  state=withoutProjectExtensions(state);
  onStage('Validate model and find source builders');
  if (!state.model) throw Error('A native room and level model is required for a source-backed preview.');
  const preview = structuredClone({model:state.model,design:state.design,catalog:state.catalog ?? {assets:[]},records:state.records ?? {}});
  const {model,design}=preview;
  model.placementValidationVersion = 1;
  // Only a private render can defer measurements. Check the typed inputs,
  // asset hashes and self-contained geometry before exposing any preview.
  const deferred=draftPreview===true && deferValidation===true;
  // A preview can render placement errors. Keep every issue from the initial
  // model through the whole-house and room checks so only a scene that passed
  // all the same checks as a strict build can be reused for review.
  const diagnostics = draftPreview ? [] : undefined;
  validateProjectModel(model,preview.records,design,preview.catalog,diagnostics);
  const draftRoom=draftPreview ? draftRoomPlan(state,draftRoomId) : null;
  if(partCache?.draftPreview && (!draftPreview || partCache.draftRoomId!==draftRoom?.roomId)) partCache=undefined;
  const rooms=draftRoom ? model.rooms.filter(room=>room.id===draftRoomId) : model.rooms;
  const manifest = JSON.parse(read('turnkey.source.json')?.toString('utf8') ?? '{}');
  const geometry={cacheReadMs:0,preparedBytes:0,originalReadMs:0,originalReadBytes:0,originalParseMs:0,originalParseBytes:0,assemblyParseMs:0,
    assemblyParseBytes:0,normalizeMs:0,pendingMs:0,measureMs:0,projectionMs:0,assetReadMs:0,
    surfaceCheckMs:0,verifiedAssets:0,analysisHits:0,analysisMisses:0};
  function timed(field,fn) {
    const start=performance.now();
    const result=fn();
    geometry[field]+=performance.now()-start;
    return result;
  }
  // Keep decoded documents local to this compile. The cache is keyed by the
  // verified byte buffer, never by a builder-provided identifier. Bound extra
  // retention for large archives that would otherwise be read one at a time.
  const decoded=new WeakMap();
  let decodeBudget=32*1024*1024;
  function remember(bytes,document) {
    // Parametric loaders can mutate their inputs (for example, Three replaces
    // an extrudePath with a live Curve). Share only inert buffer geometry.
    const rows=document?.geometries;
    if(bytes.byteLength<=decodeBudget && !decoded.has(bytes) &&
       (!rows || Array.isArray(rows) && rows.every(row=>row?.type==='BufferGeometry'))) {
      decoded.set(bytes,document);
      decodeBudget-=bytes.byteLength;
    }
  }
  function parse(bytes,phase) {
    // QuickJS parses an independent input per job. Browser builders receive a
    // structured clone of the full job list, so give each its own object.
    if((phase!=='original' || manifest.runtime!=='browser') && decoded.has(bytes)) return decoded.get(bytes);
    geometry[phase+'ParseBytes']+=bytes.byteLength;
    const document=timed(phase+'ParseMs',()=>JSON.parse(bytes));
    // Don't pin additional decoded archives during assembly. Only reuse
    // documents that are already held by a job or its result.
    if(phase==='original') remember(bytes,document);
    return document;
  }
  const capturedBytes=new Map();
  async function readCaptured(hash) {
    if(!capturedBytes.has(hash)) {
      const start=performance.now();
      const bytes=await readAsset(hash);
      geometry.originalReadMs+=performance.now()-start;
      geometry.originalReadBytes+=bytes?.byteLength??0;
      capturedBytes.set(hash,bytes);
    }
    return capturedBytes.get(hash);
  }
  const inputs=new WeakMap();
  const captured = await retainedPartJobs({state,preview,draftRoom,readAsset:readCaptured,changedPathsSince,read,imports:manifest.imports??{},
    parseDocument:bytes=>parse(bytes,'original'),deferDocuments:Boolean(partCache?.getPrepared),
    ...(incrementalPolicy?.length?{describePart:(job,part)=>inputs.set(job,part)}:{})});
  const jobs=sourceJobs({captured,rooms,manifest,preview,read,draftRoom});
  onProfile({type:'selection',selectedJobs:jobs.length});
  if (jobs.length) onStage('Run source builders');
  const exchange=jobs.length && draftRoomId===undefined && (manifest.runtime??'quickjs')==='quickjs' &&
    (deferred ? handoff?.capture : !draftPreview && !deferValidation && handoff?.bytes) ? openBuilderHandoff(handoff) : undefined;
  // Skipping the one-use result must not force large vertex arrays back
  // through the VM on a deferred house preview without a part cache.
  const compactInputs=Boolean(partCache || exchange || (deferred && draftRoomId===undefined));
  const {documents,cacheWrites,prepared,executed}=await buildDocuments(jobs,{inputs,read,state,manifest,geometry,handoff:exchange,compactInputs,
    incrementalPolicy,runtimeDigest,partCache,deadlineAt,quickjsTimeoutMs,assemblyReserveMs,onProfile});
  onStage('Assemble geometry');
  geometry.preparedHits=prepared.size;
  geometry.rebuiltBytes=0;
  const blobs = new Map();
  const rebuiltScopes=new Map(), rebuiltMeshes=new Map();
  const roomAssets = new Map(rooms.map(room => [room.id,[]]));
  const roomScopes=state.importProvenance?.sourceBindings?.roomScopes??manifest.roomScopes??{};
  for(const room of rooms) {
    const options=roomScopes[room.id]?.viewOptions;
    if(options) (preview.roomViewOptions??={})[room.id]=options;
  }
  function retain(bytes,hash=digest(bytes)) {
    blobs.set(hash,bytes);
    return hash;
  }
  function validateDocument(doc) {
    if (!doc?.object || doc.images?.some(img => [img.url].flat().some(u => typeof u === 'string' && !u.startsWith('data:')))) {
      throw Error('A preview mesh must include its own image resources.');
    }
    function check(node) {
      if(node.userData?.turnkeyRoomEnvironment!=null) validateRoomEnvironment(node.userData.turnkeyRoomEnvironment);
      node.children?.forEach(check);
    }
    check(doc.object);
  }
  function assemblePart(i,job) {
    // The key pins the verified original bytes, pending items, pose and
    // builder inputs. Draft-only bytes still undergo the scene checks below.
    const hit=prepared.get(i);
    if(hit) {
      if(!deferred && partCache.draftPreview && job.retained?.pendingPlacements?.length) {
        const doc=hit.unchanged ? job.retained.document : parse(hit.bytes,'assembly');
        timed('pendingMs',()=>validatePendingPlacements(job.retained,doc));
      }
      return hit;
    }
    const doc = documents[i];
    if(!deferred && job.retained?.pendingPlacements?.length) timed('pendingMs',()=>validatePendingPlacements(job.retained,doc));
    validateDocument(doc);
    const original=job.retained?.document;
    return timed('normalizeMs',()=>{
      // QuickJS returns plain JSON. Browser output can contain non-JSON values,
      // so keep the serialization boundary there, including its coercions.
      const plain=manifest.runtime!=='browser';
      const same=plain && original ? compareDocuments(doc,original) : undefined;
      if(same) return {unchanged:true};
      const bytes=stableDocument(doc,plain ? remember : undefined);
      if(original && same===undefined && bytes.equals(stableDocument(original))) return {unchanged:true};
      return {unchanged:false,bytes};
    });
  }
  for (const [i,job] of jobs.entries()) {
    const result=assemblePart(i,job);
    const {unchanged,bytes}=result;
    if(executed.has(job)) geometry.rebuiltBytes+=bytes?.byteLength??0;
    if(cacheWrites.has(i) && partCache?.putPrepared) prepared.set(i,result);
    if(job.retained?.scopeRoomId) {
      const hash=unchanged ? job.retained.baselineSha256 : retain(bytes,result.digest);
      rebuiltScopes.set(JSON.stringify([job.retained.scopeRoomId,job.retained.id]),hash);
      continue;
    }
    if (unchanged) continue;
    const hash = retain(bytes,result.digest);
    if (job.retained) {
      const {kind,id}=job.retained;
      if (kind==='mesh') {
        const mesh=model.meshes.find(row=>row.id===id);
        if(!job.retained.poseChanged) rebuiltMeshes.set(id,{baseline:sha(mesh.assetRevision),retained:job.retained});
        mesh.assetRevision=hash;
      }
      else preview.catalog.assets.find(row=>row.id===id).sha256=hash;
    } else if (job.roomId) {
      const room = model.rooms.find(row => row.id === job.roomId);
      (model.meshes ??= []).push({id:'source-room:' + room.id,roomId:room.id,assetRevision:hash,
        editableParameters:[],positionMm:[...(room.originMm ?? [0,0]),0],yawDeg:room.yawDeg ?? 0});
    } else {
      preview.catalog.assets.find(asset => asset.id === job.assetId).sha256 = hash;
    }
  }
  // Builders still see the complete typed project. Only assemble selected
  // meshes, variants and furniture. Keep the wall and room topology intact.
  if(draftRoom) {
    model.meshes=(model.meshes??[]).filter(mesh=>mesh.roomId===draftRoomId || draftRoom.meshes.has(mesh.id));
    design.instances=design.instances.filter(instance=>instance.roomId===draftRoomId);
    preview.catalog.assets=preview.catalog.assets.filter(asset=>draftRoom.assets.has(asset.id));
  }
  const assets = new Map(preview.catalog.assets.map(row => [row.id,row]));
  const meshHashes=new Map((model.meshes??[]).map(mesh=>[mesh.id,sha(mesh.assetRevision)]));
  const measured = new Map();
  const placements = [];
  const wholePlacements=new Map(), scopedPlacements=new Map();
  const instances = new Set(design.instances);
  const presentationAssets=state.importProvenance?.sourceBindings?.presentationAssets??{};
  // Cache only facts about verified bytes and their exact measurement frame.
  // Recheck the current design, relationships and envelopes on every build.
  const computed=new Map();
  function analyze(inputs,compute) {
    if(!partCache?.getAnalysis) return compute();
    const key=digest(encode(inputs));
    const cached=computed.get(key)?.value??partCache.getAnalysis(key);
    if(cached!==undefined) {
      geometry.analysisHits++;
      return cached;
    }
    geometry.analysisMisses++;
    const value=compute();
    if(value!==undefined) computed.set(key,{value,kind:inputs[0]});
    return value;
  }
  function stillRepresentsWall({meshId,sha256}) {
    const hash=meshHashes.get(meshId);
    if(!hash) return false;
    if(hash===sha256) return true;
    const rebuilt=rebuiltMeshes.get(meshId);
    if(!rebuilt || rebuilt.baseline!==sha256 || (presentationAssets[hash]??hash)!==hash) return false;
    // Retained jobs have verified the captured presentation bytes, even on
    // prepared cache hits. Only decode them when the proof is not cached.
    return analyze(['wall-depth-bias-v1',presentationAssets[sha256]??sha256,hash],()=>{
      const before=withoutDepthBias(rebuilt.retained.document);
      const after=withoutDepthBias(parse(blobs.get(hash),'assembly'));
      return Boolean(before && after && compareDocuments(before,after)!==false &&
        stableDocument(before).equals(encode(after)));
    });
  }
  const frames=digest(encode(model.rooms.map(({id,levelId,originMm,yawDeg})=>({id,levelId,originMm,yawDeg}))));
  function measure(hash,entry,document,pending=[]) {
    return analyze(['placements',hash,entry,frames,pending],()=>{
      const doc=document();
      return timed('measureMs',()=>measuredProceduralPlacements(model,entry,doc,pending));
    });
  }
  const validated=new Set();
  async function geometryDocument(hash,error) {
    let bytes=blobs.get(hash);
    if(!bytes) {
      const start=performance.now();
      // retainedPartJobs already verified every captured input.
      bytes=capturedBytes.get(hash);
      if(!bytes) {
        bytes=await readAsset(hash);
        if(!bytes || digest(bytes)!==hash) throw Error(error);
      }
      geometry.assetReadMs+=performance.now()-start;
      geometry.verifiedAssets++;
      blobs.set(hash,bytes);
    }
    let decoded;
    const document=()=>decoded??=parse(bytes,'assembly');
    if(!validated.has(hash)) {
      analyze(['validated',hash],()=>{
        validateDocument(document());
        return true;
      });
      validated.add(hash);
    }
    return document;
  }
  for (const entry of [...model.meshes ?? [], ...design.instances]) {
    const asset = assets.get(entry.assetRevision);
    const hash = sha(asset?.sha256 ?? entry.assetRevision);
    if (!hash) throw Error('Unresolved geometry for ' + entry.assetRevision);
    const original=await geometryDocument(hash,'Missing or damaged retained geometry '+hash);
    const authored=presentationAssets[hash]??hash;
    let presentation=original;
    if(authored!==hash) {
      if(!/^[a-f0-9]{64}$/.test(authored)) throw Error('Invalid presentation asset for '+entry.id);
      presentation=await geometryDocument(authored,'Missing captured presentation asset for '+entry.id);
      (preview.presentationAssets??={})[hash]=authored;
    }
    if (!instances.has(entry)) {
      if(!deferred) {
        const pending=state.importProvenance?.sourceBindings?.pendingPlacements?.filter(row=>row.meshId===entry.id);
        const physical=measure(authored,entry,presentation,pending);
        wholePlacements.set(entry.id,physical);
        placements.push(...physical);
      }
      if (!entry.roomId || entry.replaces?.group==='rooms') {
        for(const room of rooms.filter(room=>room.levelId===entry.levelId && (!entry.roomId || room.id===entry.roomId || roomScopes[room.id]?.floors?.[entry.id]))) {
          const scope=roomScopes[room.id];
          let projected;
          if(scope?.omittedMeshes?.[entry.id]===hash) {
            (preview.roomContext??=[]).push({roomId:room.id,meshId:entry.id,omitted:true});
            continue;
          }
          const represented=scope?.representedWalls?.[entry.id];
          if(entry.replaces?.group==='walls' && represented?.baselineSha256===hash && stillRepresentsWall(represented)) {
            (preview.roomContext??=[]).push({roomId:room.id,meshId:entry.id,representedBy:represented.meshId});
            continue;
          }
          const surface=entry.replaces?.group==='walls' ? scope?.walls?.[entry.id] :
            entry.replaces?.group==='rooms' ? scope?.floors?.[entry.id] : scope?.parts?.[entry.id];
          const rebuilt=rebuiltScopes.get(JSON.stringify([room.id,entry.id]));
          if(rebuilt || (surface && surface.baselineSha256===hash)) {
            const expected=rebuilt??surface.sha256;
            if(!sha(expected)) throw Error('Invalid room surface digest for '+entry.id);
            const scopedDocument=await geometryDocument(expected,'Missing scoped surface geometry for '+room.id+' / '+entry.id);
            if(rebuilt && !deferred) {
              if(!scopedPlacements.has(room.id)) scopedPlacements.set(room.id,new Map());
              scopedPlacements.get(room.id).set(entry.id,measure(expected,{...entry,roomId:room.id},scopedDocument));
            }
            projected=expected;
          } else if(!entry.replaces) {
            // Cache only empty selections. Selected subtrees can be large.
            analyze(['emptyProjection',authored,room.id,{selectors:scope?.selectors}],()=>{
              const doc=presentation();
              return timed('projectionMs',()=>{
                const selected=roomProjection(doc,room.id,scope?.selectors);
                if(!selected) return true;
                projected=retain(stableDocument(selected));
              });
            });
          }
          if(!projected) continue;
          (preview.roomContext??=[]).push({roomId:room.id,meshId:entry.id,assetRevision:projected});
          roomAssets.get(room.id).push([entry.id,projected]);
        }
      }
    }
    if (!deferred && instances.has(entry) && !measured.has(entry.assetRevision)) {
      if(!asset?.placementEnvelope) throw Error('Missing placement envelope for '+entry.assetRevision);
      const subdivided=Boolean(asset.placementEnvelope.solids);
      const measurements=analyze(['placement-envelope-v1',authored,subdivided],()=>{
        const doc=presentation();
        return timed('measureMs',()=>measurePlacementEnvelope(doc,subdivided));
      });
      measured.set(entry.assetRevision,verifyPlacementEnvelope(measurements,asset.placementEnvelope,entry.assetRevision,diagnostics));
    }
    if (entry.roomId) roomAssets.get(entry.roomId)?.push([entry.id,authored]);
  }
  if(deferred) {
    // Check references after filtering a room, or just the generated meshes
    // when the full set of instances has already been checked above.
    if(draftRoom) validateProjectModel(model,preview.records,design,preview.catalog,diagnostics);
    else if(!captured) validateProjectModel(model,preview.records,{instances:[]},preview.catalog);
  } else {
    onStage('Validate placements');
    // Use measured solids for all contact checks without rewriting the authored
    // catalog in retained scene bytes, fingerprints or preview metadata.
    const validationPreview = {...preview,catalog:{...preview.catalog,assets:preview.catalog.assets.map(asset =>
      measured.has(asset.id) ? {...asset,placementEnvelope:measured.get(asset.id)} : asset)}};
    if (placements.length) validateProceduralPlacements(validationPreview,placements,diagnostics);
    else validateProjectModel(model,preview.records,design,validationPreview.catalog,diagnostics);
    for(const replacements of scopedPlacements.values()) {
      const physical=[...wholePlacements].flatMap(([id,rows])=>replacements.get(id)??rows);
      if(physical.length) validateProceduralPlacements(validationPreview,physical,diagnostics);
    }
  }
  if (diagnostics?.length) preview.draftPlacementDiagnostics=[...new Map(diagnostics.map(row=>[JSON.stringify(row),row])).values()];
  function presentationHash(ref) {
    const hash=sha(assets.get(ref)?.sha256??ref);
    return preview.presentationAssets?.[hash]??hash;
  }
  let renderWarnings;
  if (!draftRoom && !deferred) {
    onStage('Check for overlapping surfaces');
    const inputs=['surfaces-v2',model,design.instances,preview.catalog.assets.map(({id,sha256})=>[id,sha256]),preview.presentationAssets];
    renderWarnings=analyze(inputs,()=>timed('surfaceCheckMs',()=>{
      let remaining=64*1024*1024;
      return reviewSurfaces(preview,presentationHash,hash=>{
        const bytes=blobs.get(hash);
        remaining-=bytes.byteLength;
        if(remaining<0 || bytes.byteLength>32*1024*1024) throw Error('Surface review byte budget exceeded');
        return parse(bytes,'assembly');
      },deadlineAt);
    })) ?? [{kind:'surface_check_incomplete',message:'Could not inspect the assembled surfaces. Check the full preview for flicker.'}];
  }
  // Match the viewer's cold asset selection, including scoped surfaces,
  // catalog aliases and presentation substitutions. Sizes are uncompressed.
  function sizes(hashes) {
    let bytes=0;
    for(const hash of hashes.keys()) bytes+=blobs.get(hash)?.byteLength??0;
    return {blobs:hashes.size,bytes};
  }
  function viewHashes(roomId) {
    const hashes=new Set();
    for(const ref of viewAssetRevisions(model,design,roomId,preview.roomContext)) {
      hashes.add(presentationHash(ref));
    }
    return hashes;
  }
  if(draftRoom) {
    // A room draft is a rendering, never a revision. Keep the evidence IDs
    // needed by the wall validator without embedding the project's archive.
    preview.records={evidence:(preview.records.evidence??[]).map(({id})=>({id}))};
    preview.draftRoomId=draftRoomId;
    const visible=viewHashes(draftRoomId);
    const options=new Map();
    for(const mesh of model.meshes) {
      if(!Object.hasOwn(draftDetail,mesh.id)) continue;
      const hash=sha(assets.get(mesh.assetRevision)?.sha256??mesh.assetRevision);
      const authored=preview.presentationAssets?.[hash]??hash;
      if(visible.has(authored)) options.set(authored,draftDetail[mesh.id]);
    }
    if(options.size) {
      const startDetail=performance.now();
      const {draftDetail:reduce}=await import('./draft-detail.mjs');
      const detail={assets:0,sourceBytes:0,previewBytes:0};
      for(const [hash,policy] of options) {
        const bytes=blobs.get(hash),doc=parse(bytes,'assembly');
        const result=await reduce(doc,policy);
        if(result===doc) continue;
        validateDocument(result);
        const reduced=encode(result);
        if(reduced.length>=bytes.length) continue;
        const replacement=retain(reduced);
        // Preserve material UUIDs and the physical geometry used above.
        for(const ref of viewAssetRevisions(model,design,draftRoomId,preview.roomContext)) {
          const original=sha(assets.get(ref)?.sha256??ref);
          if((preview.presentationAssets?.[original]??original)===hash)
            (preview.presentationAssets??={})[original]=replacement;
        }
        detail.assets++;
        detail.sourceBytes+=bytes.length;
        detail.previewBytes+=reduced.length;
      }
      geometry.detail={...detail,elapsedMs:Math.round(performance.now()-startDetail)};
    }
    const needed=viewHashes(draftRoomId);
    for(const hash of needed) if(!blobs.has(hash)) throw Error('Missing draft room geometry '+hash);
    for(const hash of blobs.keys()) if(!needed.has(hash)) blobs.delete(hash);
  }
  const roomFingerprints = Object.fromEntries([...roomAssets].map(([id,items]) => [id,digest(encode(items))]));
  const sharedFingerprint = digest(encode((model.meshes ?? []).filter(row => !row.roomId)));
  geometry.output={...sizes(blobs),sceneBytes:Buffer.byteLength(JSON.stringify(preview))};
  if(!draftRoom) geometry.house=sizes(viewHashes());
  const views=rooms.slice(0,128).map(room=>[room.id,viewHashes(room.id)]);
  geometry.rooms=Object.fromEntries(views.map(([id,hashes])=>[id,sizes(hashes)]));
  geometry.viewFingerprints=Object.fromEntries(views.map(([id,hashes])=>[id,digest(encode([...hashes].sort()))]));
  const strictValidated=!deferred && !draftRoom && !diagnostics?.length;
  const start=performance.now();
  // Only completed drafts with an explicit private scope may stage isolated
  // geometry despite warnings. Never retain draft diagnostics or analyses.
  if(partCache && (strictValidated || (partCache.draftPreview && partCache.putPrepared))) {
    for(const [i,key] of cacheWrites) {
      if(partCache.putPrepared) await partCache.putPrepared(key,prepared.get(i));
      else await partCache.put(key,documents[i]);
    }
    if(strictValidated) for(const [key,{value,kind}] of computed) partCache.putAnalysis(key,value,kind);
  }
  geometry.cacheWriteMs=performance.now()-start;
  for(const key of Object.keys(geometry)) if(key.endsWith('Ms')) geometry[key]=Math.round(geometry[key]*10)/10;
  onProfile({type:'geometry',summary:geometry});
  const capturedOutput=exchange?.finish();
  return {state:preview,blobs,roomFingerprints,sharedFingerprint,...(renderWarnings?.length?{renderWarnings}:{}),
    ...(capturedOutput?{handoff:capturedOutput}:{}),
    ...(draftRoom?{draftRoomId}:{}),...(deferred?{deferValidation:true}:{}),strictValidated};
}

import { createHash } from 'node:crypto';
import { ObjectLoader, Box3 } from 'three';
import { parseFurniture, resolveFurniture } from '../lib/furniture.mjs';
import { validateProjectModel } from '../shared/project-model.mjs';
import { sourcePath } from './source-paths.mjs';
import { runSourceBuilders } from './authoring-runtime.mjs';
import { measuredProceduralPlacements, validateProceduralPlacements } from './authored-placements.mjs';
import { retainedPartJobs } from './authoring-retained.mjs';
import { roomProjection } from './room-projection.mjs';
import {validateRoomEnvironment} from '../shared/room-environment.mjs';
import { validatePendingPlacements } from './retained-placements.mjs';
import { planRetainedUnit } from './source-part-plan.mjs';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const sha = id => /^(?:sha256:)?([a-f0-9]{64})$/.exec(id)?.[1];
const encode = value => Buffer.from(JSON.stringify(value));
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

// Three allocates random resource IDs even on an identical rebuild. Rename
// only IDs owned by the document, preserving links such as material bindings.
function stableDocument(document) {
  const ids = new Map();
  const visit = item => {
    if (!item || typeof item !== 'object') return;
    if (uuid.test(item.uuid) && !ids.has(item.uuid)) {
      ids.set(item.uuid,'00000000-0000-4000-8000-' + (ids.size+1).toString(16).padStart(12,'0'));
    }
    for (const value of Array.isArray(item) ? item : Object.values(item)) {
      if (typeof value === 'object') visit(value);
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
  return encode(ids.size ? normalize(document) : document);
}

function checkEnvelope(document, envelope, id) {
  if (!envelope) throw Error('Missing placement envelope for ' + id);
  // Parse just geometry and transforms. The measurement process never resolves a URL.
  const geometryOnly = structuredClone(document);
  for (const name of ['images','textures','materials','animations']) delete geometryOnly[name];
  const strip = obj => {
    for (const field of ['material','background','environment','animations']) delete obj[field];
    obj.children?.forEach(strip);
  };
  strip(geometryOnly.object);
  const object = new ObjectLoader().parse(geometryOnly);
  const box = new Box3().setFromObject(object,true);
  const min = [box.min.x, -box.max.z, box.min.y], max = [box.max.x, -box.min.z, box.max.y];
  for (const [measured,expected] of [[min,envelope.minMm],[max,envelope.maxMm]]) {
    if (measured.some((v,i) => !Number.isFinite(v) || Math.abs(v*1000 - expected[i]) > 1)) {
      throw Error('Built geometry for ' + id + ' differs from its placement envelope. Measured min/max in mm: ' +
        JSON.stringify([min,max].map(point => point.map(v => Math.round(v*1000)))));
    }
  }
}

async function buildDocuments(jobs,{inputs,read,state,manifest,incrementalPolicy,runtimeDigest,partCache,
  deadlineAt,quickjsTimeoutMs=90_000,assemblyReserveMs=15_000,onProfile}) {
  const options={read,state,runtime:manifest.runtime,imports:manifest.imports,deadlineAt,quickjsTimeoutMs,assemblyReserveMs,onProfile};
  const full=async reason=>{
    onProfile({type:'incremental',eligible:0,reused:0,rebuilt:jobs.length,reason});
    return {documents:jobs.length?await runSourceBuilders({...options,jobs}):[],cacheWrites:[]};
  };
  if(!incrementalPolicy?.length || manifest.runtime && manifest.runtime!=='quickjs') return full('unconfigured');
  if(jobs.some(job=>inputs.get(job)?.uncertain)) return full('unresolved_dependency');
  const plans=jobs.map(job=>{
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
  const documents=new Array(jobs.length),cacheWrites=[],parts=[];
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
    const built=await runSourceBuilders({...options,read:readShared,jobs:shared.map(i=>jobs[i]),onProfile:profileFor(shared)});
    if(moduleBytes>moduleLimit) return full('module_budget');
    for(const [i,index] of shared.entries()) documents[index]=built[i];
  }
  let reused=0;
  try {
    for(const [index,job] of jobs.entries()) {
      const plan=plans[index];
      const identity={partId:job.retained.id,...(job.retained.scopeRoomId?{scopeRoomId:job.retained.scopeRoomId}:{})};
      if(!plan) {
        parts.push({...identity,status:'rebuilt',reason:'ineligible'});
        continue;
      }
      const document=await partCache?.get(plan.key);
      if(document) {
        documents[index]=document;
        reused++;
        parts.push({...identity,status:'reused'});
        continue;
      }
      const [built]=await runSourceBuilders({...options,jobs:[job],state:undefined,isolation:{allowedPaths:new Set(plan.allowedPaths)},
        onProfile:profileFor([index])});
      documents[index]=built;
      cacheWrites.push({key:plan.key,document:built});
      parts.push({...identity,status:'rebuilt'});
    }
  } catch(error) {
    if(error.kind!=='source_incremental_boundary') throw error;
    return full('boundary');
  }
  onProfile({type:'incremental',eligible:plans.length-shared.length,reused,rebuilt:jobs.length-reused,parts});
  return {documents,cacheWrites};
}

export async function compileSourceScene({state,read,readAsset,changedPathsSince,draftPreview=false,onStage=()=>{},onProfile=()=>{},deadlineAt,quickjsTimeoutMs,assemblyReserveMs,
  incrementalPolicy,runtimeDigest,partCache}) {
  onStage('Validate model and find source builders');
  if (!state.model) throw Error('A native room and level model is required for a source-backed preview.');
  const preview = structuredClone({model:state.model,design:state.design,catalog:state.catalog ?? {assets:[]},records:state.records ?? {}});
  const {model,design}=preview;
  model.placementValidationVersion = 1;
  // A preview can render placement errors. Keep every issue from the initial
  // model through the whole-house and room checks so only a scene that passed
  // all the same checks as a strict build can be reused for review.
  const diagnostics = draftPreview ? [] : undefined;
  validateProjectModel(model,preview.records,design,preview.catalog,diagnostics);
  const manifest = JSON.parse(read('turnkey.source.json')?.toString('utf8') ?? '{}');
  const inputs=new WeakMap();
  const captured = await retainedPartJobs({state,preview,readAsset,changedPathsSince,read,imports:manifest.imports??{},
    ...(incrementalPolicy?.length?{describePart:(job,part)=>inputs.set(job,part)}:{})});
  const jobs = captured ?? [];
  for (const room of captured ? [] : model.rooms) {
    const path = sourcePath(manifest.rooms?.[room.id]?.path ?? 'rooms/' + room.id + '/model/build.mjs');
    if (!read(path)) {
      if (manifest.rooms?.[room.id]) throw Error('Missing room builder ' + path);
      continue;
    }
    const option = manifest.rooms?.[room.id]?.option ?? '';
    const schedule = read('rooms/' + room.id + '/furniture.csv');
    jobs.push({roomId:room.id,path,method:'buildRoom',option,furniture:schedule ? resolveFurniture(parseFurniture(schedule.toString('utf8')),option) : []});
  }
  for (const [assetId,path] of Object.entries(captured ? {} : manifest.assets ?? {})) {
    if (!preview.catalog.assets.some(a => a.id === assetId)) throw Error('Unknown catalog asset ' + assetId);
    jobs.push({assetId,path:sourcePath(path),method:'buildAsset'});
  }
  if (!captured && !jobs.length) throw Error('No source builders were found. Add a room builder or bind an asset in turnkey.source.json.');
  onProfile({type:'selection',selectedJobs:jobs.length});
  if (jobs.length) onStage('Run source builders');
  const {documents,cacheWrites}=await buildDocuments(jobs,{inputs,read,state,manifest,
    incrementalPolicy:captured?incrementalPolicy:undefined,runtimeDigest,partCache,deadlineAt,quickjsTimeoutMs,assemblyReserveMs,onProfile});
  onStage('Assemble geometry');
  const blobs = new Map();
  const rebuiltScopes=new Map();
  const roomAssets = new Map(model.rooms.map(room => [room.id,[]]));
  const roomScopes=state.importProvenance?.sourceBindings?.roomScopes??manifest.roomScopes??{};
  for(const room of model.rooms) {
    const options=roomScopes[room.id]?.viewOptions;
    if(options) (preview.roomViewOptions??={})[room.id]=options;
  }
  function retain(bytes) {
    const hash = digest(bytes);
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
  for (const [i,job] of jobs.entries()) {
    const doc = documents[i];
    if(job.retained?.pendingPlacements?.length) validatePendingPlacements(job.retained,doc);
    validateDocument(doc);
    const bytes=stableDocument(doc);
    const unchanged=job.retained && bytes.equals(stableDocument(job.retained.document));
    if(job.retained?.scopeRoomId) {
      const hash=unchanged ? job.retained.baselineSha256 : retain(bytes);
      rebuiltScopes.set(JSON.stringify([job.retained.scopeRoomId,job.retained.id]),hash);
      continue;
    }
    if (unchanged) continue;
    const hash = retain(bytes);
    if (job.retained) {
      const {kind,id}=job.retained;
      if (kind==='mesh') model.meshes.find(row=>row.id===id).assetRevision=hash;
      else preview.catalog.assets.find(row=>row.id===id).sha256=hash;
    } else if (job.roomId) {
      const room = model.rooms.find(row => row.id === job.roomId);
      (model.meshes ??= []).push({id:'source-room:' + room.id,roomId:room.id,assetRevision:hash,
        editableParameters:[],positionMm:[...(room.originMm ?? [0,0]),0],yawDeg:room.yawDeg ?? 0});
    } else {
      preview.catalog.assets.find(asset => asset.id === job.assetId).sha256 = hash;
    }
  }
  const assets = new Map(preview.catalog.assets.map(row => [row.id,row]));
  const meshHashes=new Map((model.meshes??[]).map(mesh=>[mesh.id,sha(mesh.assetRevision)]));
  const measured = new Set();
  const placements = [];
  const wholePlacements=new Map(), scopedPlacements=new Map();
  const instances = new Set(design.instances);
  const presentationAssets=state.importProvenance?.sourceBindings?.presentationAssets??{};
  for (const entry of [...model.meshes ?? [], ...design.instances]) {
    const asset = assets.get(entry.assetRevision);
    const hash = sha(asset?.sha256 ?? entry.assetRevision);
    if (!hash) throw Error('Unresolved geometry for ' + entry.assetRevision);
    let original,presentation;
    if (!blobs.has(hash)) {
      const bytes = await readAsset(hash);
      if (!bytes || digest(bytes) !== hash) throw Error('Missing or damaged retained geometry ' + hash);
      original=JSON.parse(bytes);
      validateDocument(original);
      blobs.set(hash,bytes);
    }
    const authored=presentationAssets[hash]??hash;
    if(authored===hash) presentation=original;
    else {
      if(!/^[a-f0-9]{64}$/.test(authored)) throw Error('Invalid presentation asset for '+entry.id);
      if(!blobs.has(authored)) {
        const bytes=await readAsset(authored);
        if(!bytes || digest(bytes)!==authored) throw Error('Missing captured presentation asset for '+entry.id);
        presentation=JSON.parse(bytes);
        validateDocument(presentation);
        blobs.set(authored,bytes);
      }
      (preview.presentationAssets??={})[hash]=authored;
    }
    if (!instances.has(entry)) {
      const document=presentation??JSON.parse(blobs.get(authored));
      const pending=state.importProvenance?.sourceBindings?.pendingPlacements?.filter(row=>row.meshId===entry.id);
      const physical=measuredProceduralPlacements(model,entry,document,pending);
      wholePlacements.set(entry.id,physical);
      placements.push(...physical);
      if (!entry.roomId || entry.replaces?.group==='rooms') {
        for(const room of model.rooms.filter(room=>room.levelId===entry.levelId && (!entry.roomId || room.id===entry.roomId || roomScopes[room.id]?.floors?.[entry.id]))) {
          const scope=roomScopes[room.id];
          let projected;
          if(scope?.omittedMeshes?.[entry.id]===hash) {
            (preview.roomContext??=[]).push({roomId:room.id,meshId:entry.id,omitted:true});
            continue;
          }
          const represented=scope?.representedWalls?.[entry.id];
          if(entry.replaces?.group==='walls' && represented?.baselineSha256===hash &&
              meshHashes.get(represented.meshId)===represented.sha256) {
            (preview.roomContext??=[]).push({roomId:room.id,meshId:entry.id,representedBy:represented.meshId});
            continue;
          }
          const surface=entry.replaces?.group==='walls' ? scope?.walls?.[entry.id] :
            entry.replaces?.group==='rooms' ? scope?.floors?.[entry.id] : scope?.parts?.[entry.id];
          const rebuilt=rebuiltScopes.get(JSON.stringify([room.id,entry.id]));
          if(rebuilt || (surface && surface.baselineSha256===hash)) {
            const expected=rebuilt??surface.sha256;
            if(!sha(expected)) throw Error('Invalid room surface digest for '+entry.id);
            const bytes=blobs.get(expected)??await readAsset(expected);
            if(!bytes || digest(bytes)!==expected) throw Error('Missing scoped surface geometry for '+room.id+' / '+entry.id);
            const scopedDocument=JSON.parse(bytes);
            validateDocument(scopedDocument);
            if(rebuilt) {
              if(!scopedPlacements.has(room.id)) scopedPlacements.set(room.id,new Map());
              scopedPlacements.get(room.id).set(entry.id,measuredProceduralPlacements(model,{...entry,roomId:room.id},scopedDocument));
            }
            blobs.set(expected,bytes);
            projected=expected;
          } else if(!entry.replaces) {
            const selected=roomProjection(document,room.id,scope?.selectors);
            if(selected) projected=retain(stableDocument(selected));
          }
          if(!projected) continue;
          (preview.roomContext??=[]).push({roomId:room.id,meshId:entry.id,assetRevision:projected});
          roomAssets.get(room.id).push([entry.id,projected]);
        }
      }
    }
    if (instances.has(entry) && !measured.has(entry.assetRevision)) {
      checkEnvelope(original??JSON.parse(blobs.get(hash)),asset?.placementEnvelope,entry.assetRevision);
      measured.add(entry.assetRevision);
    }
    if (entry.roomId) roomAssets.get(entry.roomId).push([entry.id,authored]);
  }
  onStage('Validate placements');
  if (placements.length) validateProceduralPlacements(preview,placements,diagnostics);
  else validateProjectModel(model,preview.records,design,preview.catalog,diagnostics);
  for(const replacements of scopedPlacements.values()) {
    const physical=[...wholePlacements].flatMap(([id,rows])=>replacements.get(id)??rows);
    if(physical.length) validateProceduralPlacements(preview,physical,diagnostics);
  }
  if (diagnostics?.length) preview.draftPlacementDiagnostics=[...new Map(diagnostics.map(row=>[JSON.stringify(row),row])).values()];
  const roomFingerprints = Object.fromEntries([...roomAssets].map(([id,items]) => [id,digest(encode(items))]));
  const sharedFingerprint = digest(encode((model.meshes ?? []).filter(row => !row.roomId)));
  if(!diagnostics?.length && partCache) for(const {key,document} of cacheWrites) await partCache.put(key,document);
  return {state:preview,blobs,roomFingerprints,sharedFingerprint,strictValidated:!diagnostics?.length};
}

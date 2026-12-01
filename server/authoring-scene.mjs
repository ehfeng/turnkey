import { createHash } from 'node:crypto';
import { ObjectLoader, Box3 } from 'three';
import { parseFurniture, resolveFurniture } from '../lib/furniture.mjs';
import { validateProjectModel } from '../shared/project-model.mjs';
import { sourcePath } from './source-paths.mjs';
import { runSourceBuilders } from './authoring-runtime.mjs';
import { measuredProceduralPlacements, validateProceduralPlacements } from './authored-placements.mjs';
import { retainedPartJobs } from './authoring-retained.mjs';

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
    for (const value of Object.values(item)) visit(value);
  };
  visit(document);
  return Buffer.from(JSON.stringify(document,(_,v) => typeof v === 'string' ? ids.get(v) ?? v : v));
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

export async function compileSourceScene({state, read, readAsset, changedPathsSince}) {
  if (!state.model) throw Error('A native room and level model is required for a source-backed preview.');
  const {model,design,catalog,records} = structuredClone(state);
  const preview = {model,design,catalog:catalog ?? {assets:[]},records:records ?? {}};
  model.placementValidationVersion = 1;
  validateProjectModel(model,preview.records,design,preview.catalog);
  const manifest = JSON.parse(read('turnkey.source.json')?.toString('utf8') ?? '{}');
  const captured = await retainedPartJobs({state,preview,readAsset,changedPathsSince,read});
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
  const documents = jobs.length ? await runSourceBuilders({jobs,read,state,runtime:manifest.runtime,imports:manifest.imports}) : [];
  const blobs = new Map();
  const roomAssets = new Map(model.rooms.map(room => [room.id,[]]));
  function retain(bytes) {
    const hash = digest(bytes);
    blobs.set(hash,bytes);
    return hash;
  }
  function validateDocument(doc) {
    if (!doc?.object || doc.images?.some(img => [img.url].flat().some(u => typeof u === 'string' && !u.startsWith('data:')))) {
      throw Error('A preview mesh must include its own image resources.');
    }
  }
  for (const [i,job] of jobs.entries()) {
    const doc = documents[i];
    validateDocument(doc);
    const bytes=stableDocument(doc);
    if (job.retained && bytes.equals(stableDocument(job.retained.document))) continue;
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
  const measured = new Set();
  const placements = [];
  const instances = new Set(design.instances);
  for (const entry of [...model.meshes ?? [], ...design.instances]) {
    const asset = assets.get(entry.assetRevision);
    const hash = sha(asset?.sha256 ?? entry.assetRevision);
    if (!hash) throw Error('Unresolved geometry for ' + entry.assetRevision);
    if (!blobs.has(hash)) {
      const bytes = await readAsset(hash);
      if (!bytes || digest(bytes) !== hash) throw Error('Missing or damaged retained geometry ' + hash);
      validateDocument(JSON.parse(bytes));
      retain(bytes);
    }
    if (!instances.has(entry)) placements.push(...measuredProceduralPlacements(model,entry,JSON.parse(blobs.get(hash))));
    if (instances.has(entry) && !measured.has(entry.assetRevision)) {
      checkEnvelope(JSON.parse(blobs.get(hash)),asset?.placementEnvelope,entry.assetRevision);
      measured.add(entry.assetRevision);
    }
    if (entry.roomId) roomAssets.get(entry.roomId).push([entry.id,hash]);
  }
  validateProjectModel(model,preview.records,design,preview.catalog);
  validateProceduralPlacements(preview,placements);
  const roomFingerprints = Object.fromEntries([...roomAssets].map(([id,items]) => [id,digest(encode(items))]));
  const sharedFingerprint = digest(encode((model.meshes ?? []).filter(row => !row.roomId)));
  return {state:preview,blobs,roomFingerprints,sharedFingerprint};
}

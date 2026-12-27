import { objectSizes } from './project-object-sizes.mjs';
import { describeProjectImage } from './project-assets.mjs';
import { equal, projectError } from '../shared/project.mjs';
import { validateProjectBoards } from '../shared/project-board.mjs';
import { sha256Hex } from '../shared/digest.mjs';

const digest = /^[a-f0-9]{64}$/;
const inline = new Set(['image/png','image/jpeg','image/webp','model/gltf-binary','application/json']);

// Copy verified portable blobs before publishing their SQLite rows or importing
// history. The digest and project match the local backup's file inventory.
export function createRetainedProjectBlobs({projectId,sql,bucket}) {
  sql.exec('CREATE TABLE IF NOT EXISTS project_retained_blobs(project TEXT NOT NULL,sha256 TEXT NOT NULL,mime_type TEXT NOT NULL,byte_length INTEGER NOT NULL,PRIMARY KEY(project,sha256))');
  sql.exec('CREATE TABLE IF NOT EXISTS project_retained_images(project TEXT NOT NULL,id TEXT NOT NULL,metadata TEXT NOT NULL,PRIMARY KEY(project,id))');
  const first = (query,...params) => Array.from(sql.exec(query,...params))[0];
  const key = hash => 'projects/'+encodeURIComponent(projectId)+'/blobs/'+hash;
  function info(hash) {
    return digest.test(hash) && first('SELECT mime_type AS mimeType,byte_length AS byteLength FROM project_retained_blobs WHERE project=? AND sha256=?',projectId,hash);
  }
  // Read only the requested registrations, in bounded batches. This runs
  // again after storage listing so a job never relies on an earlier grant.
  function registeredSizes(hashes) {
    const result=new Map(),keys=[...hashes].filter(hash=>digest.test(hash));
    for(let i=0;i<keys.length;i+=512) {
      const rows=sql.exec(`SELECT b.sha256,b.byte_length FROM json_each(?) h CROSS JOIN project_retained_blobs b
        WHERE b.project=? AND b.sha256=h.value`,JSON.stringify(keys.slice(i,i+512)),projectId);
      for(const row of rows) result.set(row.sha256,row.byte_length);
    }
    return result;
  }
  async function put({sha256,mimeType,byteLength},bytes,{boardImage=false}={}) {
    if (!digest.test(sha256) || !(bytes instanceof Uint8Array) || bytes.byteLength!==byteLength ||
        typeof mimeType !== 'string' || !/^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+(?:; charset=utf-8)?$/.test(mimeType)) throw new TypeError('Invalid retained blob manifest.');
    const calculated = await sha256Hex(bytes);
    if (calculated !== sha256) throw projectError(400,'digest_mismatch','Retained bytes differ from the manifest.');
    const metadata = boardImage ? await describeProjectImage(bytes) : null;
    if (metadata && metadata.mimeType!==mimeType) throw projectError(400,'media_mismatch','Decoded image differs from the manifest.');
    // Identical content may be supplied by concurrent or retried restore jobs.
    // Every writer verifies the digest, so retries preserve immutable bytes.
    const previous=info(sha256);
    if (previous && !equal(previous,{mimeType,byteLength})) throw projectError(409,'blob_collision','Digest already has different retained metadata.');
    await bucket.put(key(sha256),bytes,{sha256});
    sql.exec('INSERT OR IGNORE INTO project_retained_blobs VALUES(?,?,?,?)',projectId,sha256,mimeType,byteLength);
    if (!equal(info(sha256),{mimeType,byteLength})) throw projectError(409,'blob_collision','Digest already has different retained metadata.');
    if (metadata) sql.exec('INSERT OR IGNORE INTO project_retained_images VALUES(?,?,?)',projectId,metadata.id,JSON.stringify(metadata));
  }
  function resolveAsset(id) {
    const row = first('SELECT metadata FROM project_retained_images WHERE project=? AND id=?',projectId,id);
    return row && JSON.parse(row.metadata);
  }
  async function get(hash,{headOnly=false}={}) {
    const row = info(hash);
    if (!row) return null;
    const object = headOnly && bucket.head ? await bucket.head(key(hash)) : await bucket.get(key(hash));
    if (!object || object.size !== row.byteLength) throw projectError(503,'missing_blob','The registered archive object is unavailable.');
    return {body:object.body,...row};
  }
  async function verifiedHeads(hashes) {
    const sizes=await objectSizes(bucket,key(''),hashes);
    const verified=new Set();
    if(sizes) for(const [hash,length] of registeredSizes(sizes.keys())) {
      if(sizes.get(hash)===length) verified.add(hash);
    }
    return verified;
  }
  // Derived packets never enter the retained registry or the public blob
  // route. Only a verified input inventory can select one for a build.
  function packetKey(hash) {
    if(typeof hash!=='string'||!digest.test(hash)) throw new TypeError('Invalid input packet key.');
    return 'projects/'+encodeURIComponent(projectId)+'/source-packets/'+hash;
  }
  async function getPacket(hash) {
    const item=await bucket.get(packetKey(hash));
    return item && {body:item.body,byteLength:item.size};
  }
  async function putPacket(hash,bytes) {
    await bucket.put(packetKey(hash),bytes,{sha256:await sha256Hex(bytes)});
  }
  return {put,info,registeredSizes,get,resolveAsset,verifiedHeads,getPacket,putPacket};
}

export function retainedBlobResponse(blob,headOnly=false,headers={}) {
  const {mimeType,byteLength} = blob;
  return new Response(headOnly?null:blob.body,{headers:{'Content-Type':mimeType,
    ...(byteLength===undefined?{}:{'Content-Length':String(byteLength)}),'X-Content-Type-Options':'nosniff',
    'Content-Security-Policy':"default-src 'none'; sandbox",'Content-Disposition':inline.has(mimeType)?'inline':'attachment',
    'Cache-Control':'private, no-cache',Vary:'Authorization, Cookie',...headers}});
}

export function validatePublishedAssets(state,{parent,resolveAsset,info,store}) {
  validateProjectBoards(state.boards);
  function changed(rows,previous) {
    if (!Array.isArray(rows)) return [];
    const old = new Map((Array.isArray(previous) ? previous : []).filter(row=>row?.id).map(row=>[row.id,row]));
    return rows.filter(row=>row && (!old.has(row.id) || !equal(old.get(row.id),row)));
  }
  for (const asset of changed(state.boards.assets,parent?.boards?.assets)) {
    const verified = resolveAsset(asset.id);
    if (!verified || !equal(verified,asset)) throw projectError(400,'unverified_image','Board metadata must match a verified image in this project.',{id:asset.id});
  }
  const roomIds = new Set([...(state.model?.rooms ?? []).map(room=>room.id),
    ...(state.boards.floorPlans ?? []).flatMap(plan=>plan.rooms.map(room=>room.id))]);
  for (const member of state.boards.memberships ?? []) {
    if (state.model && !roomIds.has(member.roomId)) throw projectError(400,'unknown_room','The board membership refers to an unknown room.',{id:member.roomId});
  }
  for (const pin of changed(state.boards.pins,parent?.boards?.pins)) if (pin.role === 'model_render') store.getRevision(pin.projectRevisionId,{includeState:false});
  function requireBlob(hash,record={}) {
    const verified = info(hash) || resolveAsset('image:'+hash);
    if (!digest.test(hash) || !verified || (record.mimeType && record.mimeType!==verified.mimeType) ||
      (record.byteLength!=null && verified.byteLength!=null && record.byteLength!==verified.byteLength)) {
      throw projectError(400,'unverified_blob','An immutable file must be registered in this project before publication.',{sha256:hash});
    }
  }
  if (state.viewer?.packageSha256 && state.viewer.packageSha256!==parent?.viewer?.packageSha256) requireBlob(state.viewer.packageSha256);
  for (const permit of changed(state.records?.permits,parent?.records?.permits)) {
    for (const file of permit.frozenRelease?.artifacts ?? []) requireBlob(file.sha256,file);
  }
  for (const record of changed(state.records?.evidence,parent?.records?.evidence)) {
    if (record.sha256) requireBlob(record.sha256,record);
    if (record.assetId) {
      const verified=resolveAsset(record.assetId);
      if (!verified || (record.sha256 && verified.sha256!==record.sha256)) {
        throw projectError(400,'unverified_blob','Evidence must refer to a matching verified project asset.',{id:record.assetId});
      }
    }
  }
  function assets(catalog) {
    const values=catalog?.assets ?? [];
    return Array.isArray(values) ? values : Object.entries(values).map(([id,asset])=>({...asset,id}));
  }
  for (const record of changed(assets(state.catalog),assets(parent?.catalog))) if (record.sha256) requireBlob(record.sha256,record);
  for (const record of [...changed(state.model?.meshes,parent?.model?.meshes),...changed(state.design?.instances,parent?.design?.instances)]) {
    const hash = /^(?:sha256:)?([a-f0-9]{64})$/.exec(record.assetRevision)?.[1];
    if (hash) requireBlob(hash);
  }
}


export function validatePublishedProject(state,parent,context,services) {
  validatePublishedAssets(state,{parent,...services});
  if (services.validateState) return services.validateState(state,parent,context);
  if (context.kind==='project.hydrated' || (parent && (
    !equal(state.repository ?? null,parent.repository ?? null) ||
    ((!parent.model || !state.model) && state.design?.geometryRevision!==parent.design?.geometryRevision)))) {
    throw projectError(409,'geometry_validation_required','A trusted project validator must verify changes to repository provenance or legacy geometry.');
  }
}

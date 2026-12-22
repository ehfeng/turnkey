import {roomSourceMeshes} from '../shared/source-objects.mjs';
import {inspectSourceObjects,sourceBudget} from '../shared/source-footprints.mjs';
import {maxGeometryBytes,readGeometryDocument,readPinnedBuildScene} from './pinned-build-scene.mjs';
import {sourceOid,sourcePath} from './source-paths.mjs';

const unavailable={sourceObjects:[],sourceObjectStatus:'unavailable'};
function safePath(path) {
  if (!path) return null;
  try {return sourcePath(path);} catch {return null;}
}

// Match retainedPartJobs and ordinary buildRoom entrypoint discovery at this
// revision. Never look at branch HEAD or guess a path after a failed read.
async function roomEntrypoint(source,roomId,repository) {
  if (!repository || repository.id!==source?.repositoryId || !sourceOid(source.commit)) return;
  let manifest={};
  try {
    const bytes=await repository.read(source.commit,'turnkey.source.json');
    manifest=JSON.parse(new TextDecoder().decode(bytes));
  } catch(error) {
    if(error.code!=='source_not_found') return;
  }
  return safePath(manifest?.rooms?.[roomId]?.path??'rooms/'+roomId+'/model/build.mjs');
}

async function readDocument(hash,output,files,assets,budget) {
  const path='blobs/'+hash, digest=output?files[path]:hash;
  if (!/^[0-9a-f]{64}$/.test(digest)) return;
  let blob, size;
  if(output) {
    blob=await assets.readBuildFile(output,path,digest,budget.bytes);
    size=blob?.size??blob?.byteLength;
  } else {
    const info=assets?.retained?.info(hash);
    if(!/^application\/json(?:; charset=utf-8)?$/.test(info?.mimeType)) return;
    size=info.byteLength;
  }
  if(!Number.isSafeInteger(size) || size<1 || size>budget.bytes) return;
  // Even corrupt documents consume their full share of the request budget.
  budget.bytes-=size;
  if(!output) blob=await assets.retained.get(hash);
  const row=await readGeometryDocument({body:blob?.body,size},digest,size);
  const doc=row?.document;
  if(!doc?.object || !Array.isArray(doc.geometries) || doc.geometries.length>10000) return;
  const resources=new Map(doc.geometries.map(g=>[g.uuid,g]));
  if(resources.size!==doc.geometries.length) return;
  return {root:doc.object,resources};
}

// Inspect only exact immutable build bytes, including builds that predate the
// inventory. Missing evidence cannot silently fall back to a different scene.
export async function roomSourceObjects(state,roomId,assets,{revisionId,canAuthor=false,locators=true}={}) {
  const output=state.source?.build?.outputId;
  const budget={...sourceBudget(),bytes:maxGeometryBytes};
  let scene=state,files,meshes;
  try {
    if (output) {
      const built=await readPinnedBuildScene(output,assets);
      if (!built) return unavailable;
      scene=built.state;
      files=built.files;
      budget.bytes-=built.byteLength;
    }
    meshes=roomSourceMeshes(scene,roomId);
  } catch {return unavailable;}
  if(!meshes.length && !output) return {};
  const repository=assets?.sourceRepository;
  let binding=state.importProvenance?.sourceBindings;
  // A captured native revision can have a host-registered migration, just
  // like open_working_copy. Read the binding for this exact base only.
  if (locators && canAuthor && revisionId && !state.source && !binding) {
    try {binding=await repository?.bindingForRevision?.(revisionId);}
    catch { /* The retained geometry remains available as a read-only reference. */ }
  }
  const parts=new Map((Array.isArray(binding?.parts)?binding.parts:[])
    .filter(p=>p?.kind==='mesh').map(p=>[p.id,p]));
  const sourceObjects=[], ids=new Set();
  let partial=false, inspected=0;
  // Bound object-store requests as well as the bytes, hierarchy and vertices.
  for(const {mesh,hash} of meshes.slice(0,32)) {
    if (!budget.bytes || budget.nodes<=0 || budget.objects<=0) break;
    if (!hash) continue;
    try {
      const document=await readDocument(hash,output,files,assets,budget);
      if (!document) continue;
      const result=inspectSourceObjects(document.root,mesh,roomId,scene.design,document.resources,budget);
      const part=parts.get(mesh.id);
      const path=part?safePath(part.path):locators && output && mesh.id==='source-room:'+roomId &&
        await roomEntrypoint(state.source,roomId,repository);
      const furniturePath=safePath(part?.furniturePath);
      const editable=canAuthor && path && (!state.source || repository?.id===state.source.repositoryId);
      for(const row of result.objects) {
        // Repeated item IDs can exist in separate options of a single mesh.
        if(ids.has(row.id)) row.id+=':'+row.nodePath.join('.');
        ids.add(row.id);
        sourceObjects.push({...row,editMode:editable?'source':'read-only',
          ...(path?{sourcePath:path}:{}),...(furniturePath?{furniturePath}:{})});
      }
      partial ||= result.partial;
      inspected++;
    } catch {
      // Room context and the typed plan stay available if a blob has expired.
    }
  }
  if (!inspected && meshes.length) return unavailable;
  return {sourceObjects,sourceObjectStatus:partial || inspected<meshes.length?'partial':'available'};
}

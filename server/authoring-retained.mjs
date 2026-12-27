import { createHash } from 'node:crypto';
import { sourcePath,sourceOid,readSourceText } from './source-paths.mjs';
import { parseFurniture, resolveFurniture } from '../lib/furniture.mjs';
import { posix } from 'node:path';
import { parseAst } from 'vite';
export const toolkit=new Set(['three','turnkey/frame','turnkey/doors','turnkey/surface-finish','turnkey/furniture','turnkey/renderer-resources']);

// Follow actual module imports so editing a shared relative helper rebuilds
// every bound part that uses it, even when the helper was added after import.
export function dependencies(entry,read,imports,cache,keepTree=false) {
  const alias='project/'+entry;
  const start=Object.hasOwn(imports,alias)?sourcePath(imports[alias]):entry;
  const result=new Set(),queue=[start];
  let uncertain=false;
  while (queue.length) {
    const path=queue.pop();
    if (result.has(path)) continue;
    result.add(path);
    if (path.endsWith('.json')) continue;
    if (!cache.has(path)) {
      const bytes=read(path),children=[];
      let dynamic=false,tree;
      if (bytes) {
        const text=keepTree ? readSourceText(bytes) : bytes.toString('utf8');
        // Preserve the usual dependency walk for ambiguous inputs, but
        // never use malformed text as evidence of record independence.
        tree=parseAst(text??bytes.toString('utf8'));
        function visit(node) {
          if (!node || typeof node!=='object') return;
          if (['ImportDeclaration','ExportNamedDeclaration','ExportAllDeclaration','ImportExpression'].includes(node.type)) {
            const name=node.source?.value;
            if (typeof name==='string') {
              if (name==='turnkey/furniture' && Object.hasOwn(imports,'./frame.mjs')) {
                children.push(sourcePath(imports['./frame.mjs']));
              } else if (name.startsWith('three/addons/')) {
                // Add-ons can import aliases from inside the runtime tree.
                children.push(...Object.values(imports).map(sourcePath));
              } else if (!toolkit.has(name)) {
                if (Object.hasOwn(imports,name)) children.push(sourcePath(imports[name]));
                else if (name.startsWith('./') || name.startsWith('../')) children.push(sourcePath(posix.normalize(posix.join(posix.dirname(path),name))));
              }
            } else if(node.type==='ImportExpression') dynamic=true;
          }
          if(node.type==='Identifier' && (node.name==='eval' || node.name==='Function')) dynamic=true;
          for (const value of Object.values(node)) if (Array.isArray(value)) value.forEach(visit); else visit(value);
        }
        visit(tree);
        if (!text) tree=undefined;
      }
      cache.set(path,keepTree ? {children,dynamic,tree} : {children,dynamic});
    }
    const {children,dynamic}=cache.get(path);
    uncertain||=dynamic;
    queue.push(...children);
  }
  result.add(entry);
  return {inputs:result,uncertain};
}

// A wall can require the shared VM while its source dependencies are still
// known. Fingerprint those inputs for adjacent parts without granting the
// wall itself permission to use the cache. Pin ambiguous graphs to the commit.
function wallSourceKey(part,read,imports,cache,commit) {
  try {
    const {inputs,uncertain}=dependencies(part.path,read,imports,cache);
    if(uncertain) return commit??null;
    const extras=[...(part.inputs??[]),...(part.furniturePath?[part.furniturePath]:[])];
    for(const path of extras) inputs.add(sourcePath(path));
    const hash=createHash('sha256').update(JSON.stringify([part.path,imports,extras]));
    let remaining=32*1024*1024;
    for(const path of [...inputs].sort()) {
      const bytes=read(path);
      if(!bytes || bytes.byteLength>remaining) return commit??null;
      remaining-=bytes.byteLength;
      hash.update(JSON.stringify([path,bytes.byteLength])).update(bytes);
    }
    return hash.digest('hex');
  } catch {
    return commit??null;
  }
}

// A migration maps a captured native part to one editable source entry and
// pins the starting Git tree. Existing parts stay in their measured frames.
export async function retainedPartJobs({state,preview,readAsset,changedPathsSince,read,imports={},describePart,
  parseDocument=JSON.parse,deferDocuments=false,draftRoom,entriesOnly=false,graphs}) {
  const binding=state.importProvenance?.sourceBindings;
  if (!binding && !state.importProvenance?.meshInventory) return null;
  if (binding?.version!==1 || !sourceOid(binding.baselineCommit) || !Array.isArray(binding.parts) ||
      typeof changedPathsSince!=='function') throw Error('This captured project requires verified source bindings and its baseline Git tree before it can be built.');
  const changed=[...new Set((await changedPathsSince(binding.baselineCommit)).map(path=>sourcePath(path)))];
  const order=new Map(changed.map((path,i)=>[path,i]));
  const affected=new Set(),jobs=[],targets=new Set();
  const cache=graphs??new Map();
  const wallGraphs=new Map();
  const meshParts=describePart ? new Map(binding.parts.filter(part=>part.kind==='mesh').map(part=>[part.id,part])) : null;
  const selected=draftRoom ? binding.parts.filter(part=>
    (part.kind==='mesh'?draftRoom.meshes:draftRoom.assets).has(part.id)) : binding.parts;
  // Every selected binding checks its baseline even if only one source file
  // changed. Index each collection on demand and keep the first match.
  const byKind=new Map();
  function findRow({kind,id}) {
    if(!byKind.has(kind)) {
      const rows=kind==='mesh'?preview.model.meshes:preview.catalog.assets;
      const index=new Map();
      for(const row of rows??[]) if(!index.has(row.id)) index.set(row.id,row);
      byKind.set(kind,index);
    }
    return byKind.get(kind).get(id);
  }
  if (changed.length && read.prefetch) {
    read.prefetch(selected.map(part=>part.path).filter(path=>/\.[cm]?js$/.test(path)));
  }
  for (const part of selected) {
    const key=JSON.stringify([part.kind,part.id]);
    if (targets.has(key) || !['mesh','asset'].includes(part.kind)) throw Error('Invalid or duplicate retained source target '+key);
    targets.add(key);
    const row=findRow(part);
    const baseline=row && (part.kind==='mesh'?row.assetRevision:row.sha256);
    const hash=/^(?:sha256:)?([a-f0-9]{64})$/.exec(baseline)?.[1];
    if (!hash || hash!==part.baselineSha256) throw Error('The retained native part differs from its source binding: '+part.id);
    const pendingPlacements=(binding.pendingPlacements??[]).filter(item=>item.meshId===part.id && part.kind==='mesh');
    const poseChanged=pendingPlacements.some(item=>(item.positionMm && JSON.stringify(item.positionMm)!==JSON.stringify(row.positionMm??[0,0,0])) ||
      (item.yawDeg!=null && item.yawDeg!==(row.yawDeg??0)) || (row.roomId && item.roomId && item.roomId!==row.roomId));
    if (!changed.length && !poseChanged) continue;
    const path=sourcePath(part.path), {inputs,uncertain}=dependencies(path,read,imports,cache,entriesOnly);
    for(const extra of part.inputs??[]) inputs.add(sourcePath(extra));
    if (part.furniturePath) inputs.add(sourcePath(part.furniturePath));
    // A long-lived workspace may differ from the capture in thousands of
    // files. Visit the smaller set and preserve the Git order in the job.
    const paths=inputs.size<changed.length ?
      [...inputs].filter(p=>order.has(p)).sort((a,b)=>order.get(a)-order.get(b)) :
      changed.filter(p=>inputs.has(p));
    if (!paths.length && !poseChanged && !(uncertain && changed.length)) continue;
    for (const p of paths) affected.add(p);
    // Selection is complete. All scoped variants call the same entry.
    if (entriesOnly) {
      jobs.push({path,method:'editRetainedPart'});
      continue;
    }
    const authored=binding.presentationAssets?.[hash]??hash;
    if(!/^[a-f0-9]{64}$/.test(authored)) throw Error('Invalid captured presentation asset for '+part.id);
    const bytes=await readAsset(authored);
    if (!bytes || createHash('sha256').update(bytes).digest('hex')!==authored) throw Error('Missing original geometry for '+part.id);
    const schedule=part.furniturePath && read(part.furniturePath);
    if (part.furniturePath && !schedule) throw Error('Missing furniture schedule '+part.furniturePath);
    const furniture=schedule?resolveFurniture(parseFurniture(schedule.toString('utf8')),part.option??''):[];
    const sharedScopes=describePart ? Object.entries(binding.roomScopes??{}).flatMap(([roomId,scope])=>{
      const surface=scope.walls?.[part.id]??scope.floors?.[part.id]??scope.parts?.[part.id];
      const wall=scope.representedWalls?.[part.id];
      return surface || wall ? [{roomId,surface,wall}] : [];
    }) : [];
    const add=(job,assetDigest,verifiedBytes)=>{
      // Keep the original hash check unconditional. A prepared cache hit
      // needs the identity of the document but never its decoded input.
      if(deferDocuments) {
        Object.defineProperty(job.retained,'document',{enumerable:true,configurable:true,get(){
          const value=parseDocument(verifiedBytes);
          Object.defineProperty(this,'document',{value,enumerable:true,writable:true,configurable:true});
          return value;
        }});
      } else job.retained.document=parseDocument(verifiedBytes);
      jobs.push(job);
      if(!describePart) return;
      const placements=part.kind==='asset' ? (preview.design?.instances??[]).filter(instance=>
        instance.assetRevision===part.id || instance.assetRevision===hash || instance.assetRevision==='sha256:'+hash) : pendingPlacements;
      const rooms=new Set([row.roomId,job.roomId,...sharedScopes.map(scope=>scope.roomId),...placements.map(placement=>placement.roomId)].filter(Boolean));
      const walls=(preview.model.walls??[]).filter(wall=>wall.id===row.replaces?.id || wall.roomIds?.some(roomId=>rooms.has(roomId)));
      const wallIds=new Set(walls.map(wall=>wall.id));
      for(const wall of walls) for(const roomId of wall.roomIds??[]) rooms.add(roomId);
      const sharedMeshes=(preview.model.meshes??[]).filter(mesh=>mesh.replaces?.group==='walls' && wallIds.has(mesh.replaces.id));
      const wallSources=sharedMeshes.flatMap(mesh=>{
        const linked=meshParts.get(mesh.id);
        if(!linked || linked.id===part.id) return [];
        if(!wallGraphs.has(linked.id)) {
          wallGraphs.set(linked.id,wallSourceKey(linked,read,imports,cache,state.source?.commit));
        }
        return [[linked.id,wallGraphs.get(linked.id)]];
      });
      if(wallSources.some(([,anchor])=>!anchor)) return;
      describePart(job,{assetDigest,uncertain,inputs:[...(part.inputs??[]),...(part.furniturePath?[part.furniturePath]:[])],
        modelDependencies:{row,placements,sharedScopes,walls,
          openings:(preview.model.openings??[]).filter(opening=>wallIds.has(opening.wallId)),
          rooms:preview.model.rooms.filter(room=>rooms.has(room.id)),
          sharedMeshes,wallSources},
        assetDependencies:{captured:hash,presentation:authored}});
    };
    add({path,method:'editRetainedPart',furniture,retained:{kind:part.kind,id:part.id,paths,document:undefined,pendingPlacements,poseChanged}},authored,bytes);
    if(part.kind==='mesh') for(const [roomId,scope] of Object.entries(binding.roomScopes??{})) {
      if(draftRoom && roomId!==draftRoom.roomId) continue;
      const scoped=scope.walls?.[part.id]??scope.floors?.[part.id]??scope.parts?.[part.id];
      if(scoped?.baselineSha256!==hash) continue;
      const scopedBytes=await readAsset(scoped.sha256);
      if(!scopedBytes || createHash('sha256').update(scopedBytes).digest('hex')!==scoped.sha256) throw Error('Missing standalone room geometry for '+roomId+' / '+part.id);
      add({path,roomId,method:'editRetainedPart',furniture,retained:{kind:'mesh',id:part.id,
        scopeRoomId:roomId,baselineSha256:scoped.sha256,paths}},scoped.sha256,scopedBytes);
    }
  }
  const workspaceRoot=binding.workspaceRoot && sourcePath(binding.workspaceRoot)+'/';
  const unbound=changed.filter(path=>!affected.has(path) && !(workspaceRoot && path.startsWith(workspaceRoot)));
  // Only the complete graph can decide whether an edit has no binding.
  if (!draftRoom && unbound.length) throw Error('Source changes outside the verified captured-part bindings require a new capture: '+unbound.slice(0,8).join(', '));
  return jobs;
}

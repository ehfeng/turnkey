import { createHash } from 'node:crypto';
import { sourcePath,sourceOid } from './source-paths.mjs';
import { parseFurniture, resolveFurniture } from '../lib/furniture.mjs';
import { posix } from 'node:path';
import { parseAst } from 'vite';

// Follow actual module imports so editing a shared relative helper rebuilds
// every bound part that uses it, even when the helper was added after import.
function dependencies(entry,read,imports,cache) {
  const result=new Set(),queue=[entry];
  while (queue.length) {
    const path=queue.pop();
    if (result.has(path)) continue;
    result.add(path);
    if (!/\.[cm]?js$/.test(path)) continue;
    if (!cache.has(path)) {
      const bytes=read(path),children=[];
      if (bytes) {
        const tree=parseAst(bytes.toString('utf8'));
        function visit(node) {
          if (!node || typeof node!=='object') return;
          if (['ImportDeclaration','ExportNamedDeclaration','ExportAllDeclaration','ImportExpression'].includes(node.type)) {
            const name=node.source?.value;
            if (typeof name==='string') {
              if (name.startsWith('.')) children.push(sourcePath(posix.normalize(posix.join(posix.dirname(path),name))));
              else if (Object.hasOwn(imports,name)) children.push(sourcePath(imports[name]));
            }
          }
          for (const value of Object.values(node)) if (Array.isArray(value)) value.forEach(visit); else visit(value);
        }
        visit(tree);
      }
      cache.set(path,children);
    }
    queue.push(...cache.get(path));
  }
  return result;
}

// A migration maps a captured native part to one editable source entry and
// pins the starting Git tree. Existing parts stay in their measured frames.
export async function retainedPartJobs({state,preview,readAsset,changedPathsSince,read}) {
  const binding=state.importProvenance?.sourceBindings;
  if (!binding && !state.importProvenance?.meshInventory) return null;
  if (binding?.version!==1 || !sourceOid(binding.baselineCommit) || !Array.isArray(binding.parts) ||
      typeof changedPathsSince!=='function') throw Error('This captured project requires verified source bindings and its baseline Git tree before it can be built.');
  const changed=new Set((await changedPathsSince(binding.baselineCommit)).map(path=>sourcePath(path)));
  const affected=new Set(),jobs=[],targets=new Set();
  const cache=new Map(),imports=JSON.parse(read('turnkey.source.json')?.toString('utf8')??'{}').imports??{};
  const meshes = new Map((preview.model.meshes ?? []).map(row => [row.id, row]));
  const assets = new Map((preview.catalog.assets ?? []).map(row => [row.id, row]));
  const placementsByMesh = Map.groupBy(binding.pendingPlacements ?? [], item => item.meshId);
  for (const part of binding.parts) {
    const key=JSON.stringify([part.kind,part.id]);
    if (targets.has(key) || !['mesh','asset'].includes(part.kind)) throw Error('Invalid or duplicate retained source target '+key);
    targets.add(key);
    const row = (part.kind === 'mesh' ? meshes : assets).get(part.id);
    const baseline=row && (part.kind==='mesh'?row.assetRevision:row.sha256);
    const hash=/^(?:sha256:)?([a-f0-9]{64})$/.exec(baseline)?.[1];
    if (!hash || hash!==part.baselineSha256) throw Error('The retained native part differs from its source binding: '+part.id);
    const pendingPlacements = part.kind === 'mesh' ? placementsByMesh.get(part.id) ?? [] : [];
    const poseChanged=pendingPlacements.some(item=>(item.positionMm && JSON.stringify(item.positionMm)!==JSON.stringify(row.positionMm??[0,0,0])) ||
      (item.yawDeg!=null && item.yawDeg!==(row.yawDeg??0)) || (row.roomId && item.roomId && item.roomId!==row.roomId));
    if (!changed.size && !poseChanged) continue;
    const path=sourcePath(part.path), inputs=dependencies(path,read,imports,cache);
    for(const extra of part.inputs??[]) inputs.add(sourcePath(extra));
    if (part.furniturePath) inputs.add(sourcePath(part.furniturePath));
    const paths=[...changed].filter(p=>inputs.has(p));
    if (!paths.length && !poseChanged) continue;
    for (const p of paths) affected.add(p);
    const authored=binding.presentationAssets?.[hash]??hash;
    if(!/^[a-f0-9]{64}$/.test(authored)) throw Error('Invalid captured presentation asset for '+part.id);
    const bytes=await readAsset(authored);
    if (!bytes || createHash('sha256').update(bytes).digest('hex')!==authored) throw Error('Missing original geometry for '+part.id);
    const schedule=part.furniturePath && read(part.furniturePath);
    if (part.furniturePath && !schedule) throw Error('Missing furniture schedule '+part.furniturePath);
    const furniture=schedule?resolveFurniture(parseFurniture(schedule.toString('utf8')),part.option??''):[];
    jobs.push({path,method:'editRetainedPart',furniture,retained:{kind:part.kind,id:part.id,paths,document:JSON.parse(bytes),pendingPlacements,poseChanged}});
    if(part.kind==='mesh') for(const [roomId,scope] of Object.entries(binding.roomScopes??{})) {
      const scoped=scope.walls?.[part.id]??scope.floors?.[part.id]??scope.parts?.[part.id];
      if(scoped?.baselineSha256!==hash) continue;
      const scopedBytes=await readAsset(scoped.sha256);
      if(!scopedBytes || createHash('sha256').update(scopedBytes).digest('hex')!==scoped.sha256) throw Error('Missing standalone room geometry for '+roomId+' / '+part.id);
      jobs.push({path,roomId,method:'editRetainedPart',furniture,retained:{kind:'mesh',id:part.id,
        scopeRoomId:roomId,baselineSha256:scoped.sha256,paths,document:JSON.parse(scopedBytes)}});
    }
  }
  const workspaceRoot=binding.workspaceRoot && sourcePath(binding.workspaceRoot)+'/';
  const unbound=[...changed].filter(path=>!affected.has(path) && !(workspaceRoot && path.startsWith(workspaceRoot)));
  if (unbound.length) throw Error('Source changes outside the verified captured-part bindings require a new capture: '+unbound.slice(0,8).join(', '));
  return jobs;
}

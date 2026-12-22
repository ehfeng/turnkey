const named=value=>typeof value==='string' && value.trim().length>0;

export function sourceDeclared(data) {
  return data.sourceDeclared===true || named(data.turnkeyObject?.id) ||
    named(data.turnkeyPlacement?.id) || named(data.itemId);
}

export function sourceRoom(data) {
  return [data.turnkeyObject?.roomId,data.turnkeyPlacement?.roomId,data.roomId].find(named);
}

// A source feature can be recognizable without being a movable catalog item.
// Use the same classification before the public renderer removes private names
// and when inspecting the original, revision-pinned builder output.
export function sourceFootprint(node) {
  const data=node.userData ?? {};
  if (data.sourceFootprint===true || sourceDeclared(data) || data.furnitureName || data.kind==='furniture') return true;
  if (data.roomSurface || data.wallPlane || data.ceiling || data.roof || typeof node.name!=='string') return false;
  const name=node.name.replace(/([a-z])([A-Z])/g,'$1 $2').replaceAll('_',' ');
  // Infer common furnishings and fixtures conservatively. An inferred name
  // never grants edit access or establishes support/collision geometry.
  return /\b(?:table|desk|nightstand|chair|armchair|stool|bench|sofa|couch|loveseat|sectional|ottoman|bed|daybed|mattress|dresser|shelf|shelving|bookcase|cabinet|wardrobe|vanity|pendant|lamp|sconce|rug|tub|toilet|sink)\d*\b/i.test(name);
}

const digest=value=>/^(?:sha256:)?([a-f0-9]{64})$/.exec(value)?.[1];

// Select the same room-specific documents as the 3D viewer. A substituted
// wall, floor or opening has a typed representation already.
export function roomSourceMeshes(state,roomId) {
  const scoped=new Map((state.roomContext??[]).filter(row=>row.roomId===roomId).map(row=>[row.meshId,row.assetRevision]));
  const assets=state.catalog?.assets??[];
  const aliases=new Map(Array.isArray(assets)?assets.map(row=>[row.id,row.sha256]):
    Object.entries(assets).map(([id,row])=>[id,row.sha256]));
  const rows=[];
  for(const mesh of state.model?.meshes??[]) {
    if(mesh.replaces || (mesh.roomId!==roomId && !scoped.has(mesh.id))) continue;
    const ref=scoped.has(mesh.id)?scoped.get(mesh.id):mesh.assetRevision;
    if(!ref) continue;
    const original=digest(aliases.get(ref)??ref);
    const hash=digest(state.presentationAssets?.[original]??original);
    rows.push({mesh,hash});
  }
  return rows;
}

// Keep asset negotiation in the host and selection in the compiler in sync.
// A host opts in only for projects whose room builders can run independently.
// Never use this subset for validation of a revision.
export function draftRoomPlan(state,roomId) {
  if(!roomId) return null;
  const {model,design}=state;
  const room=model.rooms.find(row=>row.id===roomId);
  if(!room) throw Error('Unknown draft room.');
  const binding=state.importProvenance?.sourceBindings;
  const surfaces=binding?.roomScopes?.[roomId];
  const walls=new Set((model.walls??[]).filter(row=>row.roomIds?.includes(roomId)).map(row=>row.id));
  const meshes=new Set(),assets=new Set(),hashes=new Set();
  const rows=state.catalog?.assets??[];
  const catalog=new Map(Array.isArray(rows)?rows.map(asset=>[asset.id,asset]):Object.entries(rows));
  function include(ref) {
    const asset=catalog.get(ref);
    if(asset) assets.add(ref);
    const hash=/^(?:sha256:)?([a-f0-9]{64})$/.exec(asset?.sha256??ref)?.[1];
    if(!hash) return;
    hashes.add(hash);
    const authored=binding?.presentationAssets?.[hash];
    if(/^[a-f0-9]{64}$/.test(authored)) hashes.add(authored);
  }
  // Level builders can supply selected feature subtrees even without an
  // explicit room assignment. Shared walls also need their opening details.
  for(const mesh of model.meshes??[]) {
    const {id,replaces:owner}=mesh;
    const surface=surfaces?.walls?.[id]??surfaces?.floors?.[id]??surfaces?.parts?.[id];
    const wall=owner?.group==='walls'?owner.id:owner?.group==='openings'?owner.record.wallId:null;
    if(mesh.roomId!==roomId && !walls.has(wall) && !surface && !surfaces?.representedWalls?.[id] &&
       !(!mesh.roomId && !owner && mesh.levelId===room.levelId)) continue;
    meshes.add(id);
    include(mesh.assetRevision);
    if(/^[a-f0-9]{64}$/.test(surface?.sha256)) hashes.add(surface.sha256);
  }
  for(const instance of design?.instances??[]) if(instance.roomId===roomId) include(instance.assetRevision);
  return {roomId,meshes,assets,hashes};
}

export function draftRoomInputs(state,roomId) {
  return draftRoomPlan(state,roomId)?.hashes??null;
}

// Each command is one completed gesture, product import, or atomic WebMCP batch.
// Keep the command log separate from the compact set of edits sent on Save.
export function readFurnitureHistory(stored) {
  if (!stored) return {undo:[], redo:[]};
  if (Array.isArray(stored.undo)) return {undo:stored.undo, redo:stored.redo ?? []};
  // Recover layouts from the former single-edit panel without losing their order.
  const {edits=[], imports=[]} = stored;
  const steps = stored.steps ?? [...imports.map(()=>'import'), ...edits.map(()=>'edit')];
  let product=0, edit=0;
  return {undo:steps.map(type=>type==='import'
    ? {product:imports[product++]}
    : {edits:[edits[edit++]]}), redo:[]};
}

// The rendered scene uses anonymous catalog IDs. Match stable placements in
// the pinned revision to retain compiled geometry when opening the full catalog.
export function furnitureBase(loaded, scene) {
  const hashes=new Map(scene.catalog?.assets?.map(a=>[a.id,a.sha256]));
  const placed=new Map(scene.design?.instances?.map(i=>[i.id,hashes.get(i.assetRevision)]));
  const byAsset=new Map();
  for(const item of loaded.design.instances) {
    const hash=placed.get(item.id);
    if(hash)byAsset.set(item.assetRevision,hash);
  }
  const assets=loaded.catalog.assets.map(asset=>byAsset.has(asset.id)
    ? {...asset,sha256:byAsset.get(asset.id)} : asset);
  return {...loaded,catalog:{...loaded.catalog,assets}};
}

export function furnitureSnapshot(base, steps) {
  const instances=new Map(base.design.instances.map(item=>[item.id,item]));
  const imports=[], edits=[];
  // Local history before an accepted replacement is still reachable by Undo.
  const start=steps.findLastIndex(step=>step.replace);
  for(const step of start<0?steps:steps.slice(start)) {
    if(step.product) {
      imports.push(step.product);
      continue;
    }
    for(const edit of step.edits) {
      const {type,id,instance,pose}=edit;
      if(type==='place_furniture' && !instances.has(instance.id)) instances.set(instance.id,instance);
      else if(type==='move_furniture' && instances.has(id)) instances.set(id,{...instances.get(id),...pose});
      else if(type==='remove_furniture' && instances.has(id)) instances.delete(id);
      else throw Error('A furniture edit does not match this draft.');
      edits.push(edit);
    }
  }
  return {
    design:{...base.design,instances:[...instances.values()]},
    catalog:{...base.catalog,assets:[...base.catalog.assets,...imports.map(i=>i.asset)]},
    imports, edits,
  };
}

const poseFields=['roomId','xMm','yMm','zMm','yawDeg','wallMount','supportInstanceId'];

export function furnitureChanges(before,after) {
  const edits=[];
  const current=new Map(after.instances.map(item=>[item.id,item]));
  for(const item of before.instances) {
    const next=current.get(item.id);
    if(!next || item.assetRevision!==next.assetRevision || (item.wallMount && !next.wallMount)) {
      edits.push({type:'remove_furniture',id:item.id});
      continue;
    }
    current.delete(item.id);
    const pose={};
    for(const key of poseFields) {
      if(JSON.stringify(item[key])!==JSON.stringify(next[key])) pose[key]=next[key]??null;
    }
    if(Object.keys(pose).length) edits.push({type:'move_furniture',id:item.id,pose});
  }
  for(const instance of current.values()) edits.push({type:'place_furniture',instance});
  return edits;
}

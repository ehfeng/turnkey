import { wallSolids } from '../shared/placement-geometry.mjs';
export { wallSolids };
import { equal } from '../shared/project.mjs';
import { planToScene, planYawToScene } from './frame.mjs';
import { buildInlineSlidingDoor } from './doors.mjs';
import { applyImmutableModelOperations, createImmutableModelState, isImmutableModelState, roomToLevel, validateProjectModel } from '../shared/project-model.mjs';

function retainedGeometryMatches(baseline,record) {
  if (baseline.group==='walls') {
    const {boundaryAttachments:originalAttachments,classification:originalClassification,...original}=baseline.record;
    const {boundaryAttachments:currentAttachments,classification:currentClassification,...current}=record;
    return equal(original,current);
  }
  if (baseline.group==='rooms') {
    const {outdoor:originalOutdoor,...original}=baseline.record;
    const {outdoor:currentOutdoor,...current}=record;
    return equal(original,current);
  }
  return equal(baseline.record,record);
}

function openingInRoom(opening, wall, roomId) {
  if (!roomId) return true;
  const spans=(wall.boundaryAttachments??[]).filter(span=>span.roomId===roomId);
  return !spans.length || spans.some(span=>opening.offsetMm+opening.widthMm>span.fromMm && opening.offsetMm<span.toMm);
}

// Changing a door style does not change the aperture in a retained wall.
function wallCutouts(openings) {
  return openings.map(({doorType,faceSide,...cutout})=>cutout);
}

function meshBelongsToRoom(mesh, roomId, walls) {
  if (!roomId || mesh.roomId===roomId) return true;
  const baseline=mesh.replaces;
  const wallId=baseline?.group==='walls' ? baseline.id : baseline?.group==='openings' ? baseline.record?.wallId : null;
  const wall=walls.get(wallId);
  if(!wall?.roomIds.includes(roomId)) return false;
  return baseline.group!=='openings' || openingInRoom(baseline.record,wall,roomId);
}

export function viewAssetRevisions(model, design, roomId,roomContext=[]) {
  const walls = new Map((model?.walls ?? []).map(wall => [wall.id, wall]));
  const context=new Map(roomContext.filter(row=>row.roomId===roomId).map(row=>[row.meshId,row.assetRevision]));
  const revisions = new Set();
  for (const mesh of model?.meshes ?? []) {
    if (context.has(mesh.id)) {if(context.get(mesh.id)) revisions.add(context.get(mesh.id));}
    else if (meshBelongsToRoom(mesh, roomId, walls)) revisions.add(mesh.assetRevision);
  }
  for (const instance of design?.instances ?? []) {
    if (!roomId || instance.roomId === roomId) revisions.add(instance.assetRevision);
  }
  return revisions;
}

// The captured asset is shared by old revisions and other instances. Replace only
// explicitly bound surface materials, preserving textures, trim and sculpted vertices.
function tintedClone(source,finish,owned) {
  const clone=source.clone(true), replacements=new Map();
  function materialFor(material) {
    if (!finish.materials.has(material)) return material;
    if (!replacements.has(material)) {
      const replacement=material.clone();
      replacement.color.set(finish.color);
      replacements.set(material,replacement);
      owned.push(replacement);
    }
    return replacements.get(material);
  }
  clone.traverse(node=>{
    if (Array.isArray(node.material)) node.material=node.material.map(materialFor);
    else if (node.material) node.material=materialFor(node.material);
  });
  return clone;
}

function boundMaterials(source,ids) {
  const materials=new Set(),found=new Set();
  source.traverse(node=>{
    for (const material of Array.isArray(node.material)?node.material:[node.material]) {
      if (material?.color && ids.has(material.uuid)) {materials.add(material);found.add(material.uuid);}
    }
  });
  return found.size===ids.size ? materials : null;
}

// Geometry and material resources built here are owned by the scene. Cached
// source assets belong to the caller, including after their scene clones detach.
export function createHouseModelScene({THREE,resolveAsset=()=>null}) {
  const root=new THREE.Group(), entries=new Map();
  root.name='house-model';
  const disposeEntry=entry=>{
    root.remove(entry.object);
    for(const resource of entry.owned) resource.dispose();
  };
  function update(model,{design={instances:[]},records,roomId,levelId,validatedState,catalog=validatedState?.catalog,roomContext=[],draftDiagnostics}={}) {
    if (!isImmutableModelState(validatedState) || validatedState.model!==model || validatedState.records!==records || validatedState.design!==design) {
      validateProjectModel(model,records,design,catalog,draftDiagnostics);
    }
    const rooms=new Map(model.rooms.map(r=>[r.id,r])),levels=new Map(model.levels.map(l=>[l.id,l]));
    const finishes=new Map((model.finishes??[]).map(f=>[f.id,f.color]));
    const assets=new Map(Array.isArray(catalog?.assets)
      ? catalog.assets.map(asset=>[asset.id,asset]) : Object.entries(catalog?.assets??{}));
    const desired=new Set(),missing=new Set(),unmeasured=[];
    const visibleRoom=r=>(!roomId||r.id===roomId)&&(!levelId||r.levelId===levelId);
    function keep(kind,row,inputs,source,build) {
      const key=JSON.stringify([kind,row.id]),signature=JSON.stringify(inputs);
      desired.add(key);
      const previous=entries.get(key);
      if (previous?.signature===signature && previous.source===source) return previous.object;
      const owned=[];
      let object;
      try { object=build(owned); }
      catch(error){for(const resource of owned)resource.dispose();throw error;}
      object.name=kind+':'+row.id;object.userData.entityId=row.id;object.userData.kind=kind;
      if(previous)disposeEntry(previous);
      root.add(object);entries.set(key,{signature,source,owned,object});
      return object;
    }
    const walls=new Map(model.walls.map(w=>[w.id,w]));
    const openings=new Map();
    for (const o of model.openings) {
      if(!openings.has(o.wallId)) openings.set(o.wallId,[]);
      openings.get(o.wallId).push(o);
    }
    const openingIds=new Map(model.openings.map(opening=>[opening.id,opening]));
    const context=new Map(roomContext.filter(row=>row.roomId===roomId).map(row=>[row.meshId,row.assetRevision]));
    const replaced = {rooms:new Set(),walls:new Set(),openings:new Set()}, meshSources=new Map(), finishOverrides=new Map();
    const byId = list => [...list].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
    for (const mesh of model.meshes??[]) {
      const ownerRoom=rooms.get(mesh.roomId), ownerLevel=mesh.levelId??ownerRoom?.levelId;
      const baseline=mesh.replaces;
      if (levelId && ownerLevel!==levelId) continue;
      if (!context.has(mesh.id) && !meshBelongsToRoom(mesh,roomId,walls)) continue;
      if (!baseline && context.has(mesh.id) && !context.get(mesh.id)) continue;
      let changedFinish;
      if (baseline) {
        const record=baseline.group==='walls'?walls.get(baseline.id):
          baseline.group==='rooms'?rooms.get(baseline.id):openingIds.get(baseline.id);
        if (!record || !retainedGeometryMatches(baseline,record)) continue;
        if (baseline.group==='walls' && !equal(byId(wallCutouts(baseline.openings??[])),byId(wallCutouts(openings.get(record.id)??[])))) continue;
        if (baseline.group==='openings') {
          const wall=walls.get(record.wallId);
          if (!wall || !equal(baseline.wallFrame,{startMm:wall.startMm,endMm:wall.endMm,thicknessMm:wall.thicknessMm})) continue;
        }
        if(context.has(mesh.id) && !context.get(mesh.id)) {
          replaced[baseline.group].add(baseline.id);
          continue;
        }
        const finishColor=finishes.get(record.finishId);
        if (baseline.finishColor && finishColor && finishColor.toLowerCase()!==baseline.finishColor.toLowerCase()) {
          // Unbound color channels have no safe correspondence in a captured
          // asset. Render the edited surface using its normal typed geometry.
          if (!baseline.finishMaterialIds?.length) continue;
          changedFinish=finishColor;
        }
      }
      const revision=context.get(mesh.id)??mesh.assetRevision;
      const source=resolveAsset(revision,mesh);
      if (!source) {missing.add(revision);continue;}
      if (changedFinish) {
        const materials=boundMaterials(source,new Set(baseline.finishMaterialIds));
        if (!materials) continue;
        finishOverrides.set(mesh.id,{color:changedFinish,materials});
      }
      meshSources.set(mesh.id,source);
      if (baseline) replaced[baseline.group].add(baseline.id);
    }
    for (const room of rooms.values()) {
      if (!visibleRoom(room) || replaced.rooms.has(room.id)) continue;
      if (!room.polygonMm) {unmeasured.push(room.id);continue;}
      const elevation=levels.get(room.levelId).elevationMm,color=finishes.get(room.finishId)??'#d6cdc0';
      keep('room',room,[room.polygonMm,elevation,color],null,owned=>{
        const shape=new THREE.Shape();
        room.polygonMm.forEach(([x,y],i)=>i?shape.lineTo(x/1000,y/1000):shape.moveTo(x/1000,y/1000));
        shape.closePath();
        const geometry=new THREE.ShapeGeometry(shape),material=new THREE.MeshStandardMaterial({color,side:THREE.DoubleSide});
        owned.push(geometry,material);
        const floor=new THREE.Mesh(geometry,material);
        floor.rotation.x=-Math.PI/2;floor.position.y=elevation/1000;
        return floor;
      });
    }
    for (const wall of model.walls) {
      const level=wall.levelId??rooms.get(wall.roomIds[0]).levelId;
      if (roomId&&!wall.roomIds.includes(roomId) || levelId&&level!==levelId) continue;
      const rows=openings.get(wall.id)??[],elevation=levels.get(level).elevationMm,color=finishes.get(wall.finishId)??'#ede7db';
      const [x,y]=wall.startMm, yaw=Math.atan2(wall.endMm[1]-y,wall.endMm[0]-x);
      for (const opening of rows) {
        if (opening.doorType!=='inline-sliding' || replaced.openings.has(opening.id) || !openingInRoom(opening,wall,roomId)) continue;
        const {widthMm,heightMm,offsetMm,sillMm,faceSide}=opening;
        keep('opening',opening,[opening,wall.startMm,yaw,wall.thicknessMm,elevation],null,owned=>{
          const door=buildInlineSlidingDoor({THREE,widthMm,heightMm});
          const resources=new Set();
          door.traverse(node=>{
            if (node.isMesh) resources.add(node.geometry).add(node.material);
          });
          owned.push(...resources);
          door.userData.wallId=wall.id;
          door.userData.openingId=opening.id;
          door.position.set(...planToScene(x,y,elevation+sillMm));
          door.rotation.y=yaw;
          door.translateX((offsetMm+widthMm/2)/1000);
          // With +X along the wall, +Z points right in plan. Seat the
          // closed panels flush with the wall face selected for opening.
          if (faceSide==='left') door.rotateY(Math.PI);
          door.translateZ((wall.thicknessMm-door.userData.inlineSlidingDoor.thicknessMm)/2000);
          return door;
        });
      }
      if (replaced.walls.has(wall.id)) continue;
      const cutouts=wallCutouts(rows);
      keep('wall',wall,[wall,cutouts,elevation,color],null,owned=>{
        const group=new THREE.Group();
        group.position.set(...planToScene(x,y,elevation));
        group.rotation.y=yaw;
        const material=new THREE.MeshStandardMaterial({color});
        owned.push(material);
        for(const {start,end,bottom,top} of wallSolids(wall,cutouts)) {
          const geometry=new THREE.BoxGeometry((end-start)/1000,(top-bottom)/1000,wall.thicknessMm/1000);
          owned.push(geometry);
          const box=new THREE.Mesh(geometry,material);
          box.position.set((start+end)/2000,(bottom+top)/2000,0);
          group.add(box);
        }
        return group;
      });
    }
    function asset(kind,row,x,y,z,yaw,source=resolveAsset(row.assetRevision,row)) {
      // Only new native measurements opt into a box. A missing retained
      // asset must still report unavailable geometry, never a substitute.
      const item=kind==='furniture' && assets.get(row.assetRevision);
      const box=!source && item?.format==='turnkey-measured-box' && !item.sha256 && item.placementEnvelope;
      if (!source && !box) {missing.add(row.assetRevision);return;}
      const object=keep(kind,row,[row.assetRevision,box],source,owned=>{
        const group=new THREE.Group();
        if (source) group.add(source.clone(true));
        else {
          const {minMm,maxMm}=box;
          const [width,depth,height]=maxMm.map((value,i)=>(value-minMm[i])/1000);
          const geometry=new THREE.BoxGeometry(width,height,depth);
          const material=new THREE.MeshStandardMaterial({color:0x8d9f9e});
          owned.push(geometry,material);
          const proxy=new THREE.Mesh(geometry,material);
          proxy.position.set(...planToScene(...maxMm.map((value,i)=>(value+minMm[i])/2)));
          group.add(proxy);
        }
        return group;
      });
      if(kind==='furniture') {
        object.userData.itemId=row.id;
        object.userData.walkSeat=row.walkSeat===true;
        object.userData.designAssetRevision=row.assetRevision;
        object.userData.furnitureName=row.name||assets.get(row.assetRevision)?.name;
        if(row.wallMount) object.userData.wallId=row.wallMount.wallId;
        else delete object.userData.wallId;
      }
      object.position.set(...planToScene(x,y,z));object.rotation.y=planYawToScene(yaw);
    }
    for (const mesh of model.meshes??[]) {
      const room=rooms.get(mesh.roomId),level=mesh.levelId??room?.levelId;
      if (!meshSources.has(mesh.id)) continue;
      const [x,y,z]=mesh.positionMm??[0,0,0];
      const height=z+levels.get(level).elevationMm, yaw=mesh.yawDeg??0, source=meshSources.get(mesh.id);
      const finish=finishOverrides.get(mesh.id);
      if (!finish) {asset('mesh',mesh,x,y,height,yaw,source);continue;}
      keep('mesh',mesh,[mesh.assetRevision,x,y,height,yaw,finish.color,mesh.replaces.finishMaterialIds],source,owned=>{
        const group=new THREE.Group();
        group.add(tintedClone(source,finish,owned));
        group.position.set(...planToScene(x,y,height));group.rotation.y=planYawToScene(yaw);
        return group;
      });
    }
    for (const instance of design.instances) {
      const room=rooms.get(instance.roomId);
      if (!visibleRoom(room)) continue;
      const [x,y]=roomToLevel(room,instance.xMm,instance.yMm);
      asset('furniture',instance,x,y,instance.zMm+levels.get(room.levelId).elevationMm, instance.yawDeg+(room.yawDeg??0));
    }
    for (const [key,entry] of entries) if (!desired.has(key)) {disposeEntry(entry);entries.delete(key);}
    root.userData.unavailableAssetIds=[...missing];
    root.userData.unmeasuredRoomIds=unmeasured;
    return root;
  }
  return {root,update,dispose(){for(const entry of entries.values())disposeEntry(entry);entries.clear();}};
}

// Both the visible controls and the browser site tools can call this object.
// Publication is separate: submit snapshot().operations against its pinned base.
export function createHouseModelDraft({state,baseRevisionId,branch,render,waitForFrame,capture,immutableRenderer=false,isDisplayed}) {
  if (!state?.model || !baseRevisionId || !branch || typeof render!=='function'||typeof waitForFrame!=='function') throw new TypeError('A draft requires a model, revision, branch, renderer and frame acknowledgement.');
  const baseline=createImmutableModelState(state);
  let current=baseline,batches=[],revision=0,queue=Promise.resolve(),invalid=false;
  let acknowledged, previous;
  const status=()=>({baseRevisionId,branch,revision,canUndo:batches.length>0,invalid});
  const snapshot=({includeState=true}={})=>({...status(),operations:structuredClone(batches.flat()),...(includeState?{state:structuredClone(current)}:{})});
  function schedule(fn) {
    const next=queue.then(async()=>{if(invalid)throw Error('Preview was invalidated by a failed restoration.');return fn();});
    queue=next.catch(()=>{});
    return next;
  }
  async function display(candidate,id) {
    await render(immutableRenderer ? candidate : structuredClone(candidate),{revision:id});
    await waitForFrame({revision:id});
    acknowledged=candidate;
  }
  async function draw(candidate,history,options) {
    try {await display(candidate,revision+1);}
    catch(error) {
      try {await display(current,revision);} catch {invalid=true;}
      throw error;
    }
    previous=history.length>batches.length ? current : undefined;
    current=candidate;batches=history;revision++;
    return options?.receiptOnly ? status() : snapshot();
  }
  return {
    snapshot,status,readOnlyState:()=>current,
    apply(operations,options) {
      const batch=structuredClone(operations);
      return schedule(()=>draw(applyImmutableModelOperations(current,batch),[...batches,batch],options));
    },
    undo(options) {
      return schedule(()=>{
        if (!batches.length) throw Error('No local edit to undo.');
        const history=batches.slice(0,-1);
        const candidate=previous??history.reduce((s,b)=>applyImmutableModelOperations(s,b),baseline);
        return draw(candidate,history,options);
      });
    },
    reset:()=>schedule(()=>draw(baseline,[])),
    capture:()=>schedule(async()=>{
      if (typeof capture!=='function') throw Error('Image capture is unavailable.');
      // The first capture may precede any trial edit.
      if (!isDisplayed?.(current,revision)) await display(current,revision);
      else if (acknowledged!==current) {
        await waitForFrame({revision});
        acknowledged=current;
      }
      return {revision,baseRevisionId,branch,image:await capture({revision})};
    }),
  };
}

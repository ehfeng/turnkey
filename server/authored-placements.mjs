// Measure explicitly identified procedural placeables in the geometry the
// preview actually renders. Checks also include native placements in that room.
import {Box3, Matrix4, ObjectLoader, Quaternion, Vector3} from 'three';
import {modelRelationships,validateProjectModel} from '../shared/project-model.mjs';

function hasPlacement(obj) {
  return obj?.userData?.turnkeyPlacement != null || obj?.children?.some(hasPlacement);
}

export function measuredProceduralPlacements(model, mesh, document, pending=[]) {
  if (!pending.length && !hasPlacement(document.object)) return [];
  const captured=new Map(pending.map(row=>[row.itemId,row]));
  // Measurement has no need to instantiate materials, animations or images.
  const obj=structuredClone(document.object);
  function strip(node) {
    for(const key of ['background','environment','material','animations']) delete node[key];
    node.children?.forEach(strip);
  }
  strip(obj);
  const root=new ObjectLoader().parse({object:obj,geometries:document.geometries,shapes:document.shapes});
  const [x,y,z]=mesh.positionMm ?? [0,0,0];
  const matrix=new Matrix4().makeRotationY((mesh.yawDeg??0)*Math.PI/180);
  matrix.setPosition(x/1000,z/1000,-y/1000);
  root.applyMatrix4(matrix);
  root.updateMatrixWorld(true);
  const rooms=new Map(model.rooms.map(room=>[room.id,room]));
  const results=[];
  root.traverse(node=>{
    const retained=captured.get(node.userData.itemId);
    const obstacle=retained && !node.userData.turnkeyPlacement && node.userData.turnkeyRemovedPlacement!==retained.itemId;
    const tag=obstacle ? {id:'captured-obstacle:'+mesh.id+':'+retained.itemId,roomId:retained.roomId,support:'floor'} : node.userData.turnkeyPlacement;
    if(tag==null)return;
    const room=rooms.get(tag.roomId??mesh.roomId);
    if (!room || (mesh.levelId && mesh.levelId!==room.levelId) || typeof tag.id!=='string' || !tag.id || !['floor','wall'].includes(tag.support)) {
      throw Error('Identify a procedural placeable by its stable ID, room, and floor or wall support.');
    }
    for(let parent=node.parent;parent;parent=parent.parent) if(parent.userData.turnkeyPlacement) throw Error('Nested placement identities at '+tag.id);
    const position=node.getWorldPosition(new Vector3());
    const direction=new Vector3(1,0,0).applyQuaternion(node.getWorldQuaternion(new Quaternion()));
    const yaw=Math.atan2(-direction.z,direction.x);
    const frame=new Matrix4().makeRotationY(yaw).setPosition(position).invert();
    const boxes=[];
    node.traverse(child=>{
      if(!child.isMesh) return;
      if(child.isSkinnedMesh || child.isInstancedMesh || child.morphTargetInfluences?.some(n=>n!==0)) throw Error('Supply static collision geometry for '+tag.id);
      const vertices=child.geometry.getAttribute('position');
      if(!vertices) throw Error('Missing placement vertices for '+tag.id);
      const transform=new Matrix4().multiplyMatrices(frame,child.matrixWorld);
      const bounds=new Box3(),point=new Vector3();
      for(let i=0;i<vertices.count;i++) bounds.expandByPoint(point.fromBufferAttribute(vertices,i).applyMatrix4(transform));
      if(!bounds.isEmpty()) boxes.push(bounds);
    });
    const overall=new Box3();
    boxes.forEach(box=>overall.union(box));
    if(overall.isEmpty()) throw Error('Missing placement geometry for '+tag.id);
    const mmBounds=box=>({minMm:[box.min.x,-box.max.z,box.min.y].map(n=>n*1000),maxMm:[box.max.x,-box.min.z,box.max.y].map(n=>n*1000)});
    const solids=boxes.map(mmBounds).filter(box=>box.minMm.every((n,i)=>n<box.maxMm[i]));
    if(!solids.length) throw Error('Missing solid volume for '+tag.id);
    const angle=(room.yawDeg??0)*Math.PI/180;
    const [ox,oy]=room.originMm??[0,0],dx=position.x*1000-ox,dy=-position.z*1000-oy;
    const assetRevision='procedural:'+tag.id;
    results.push({
      ...(obstacle?{obstacle:true}:{}),
      instance:{id:tag.id,roomId:room.id,assetRevision,xMm:dx*Math.cos(angle)+dy*Math.sin(angle),
        yMm:-dx*Math.sin(angle)+dy*Math.cos(angle),zMm:position.y*1000,yawDeg:yaw*180/Math.PI-(room.yawDeg??0),
        ...(tag.wallMount?{wallMount:tag.wallMount}:{}),...(tag.supportInstanceId?{supportInstanceId:tag.supportInstanceId}:{})},
      asset:{id:assetRevision,placementEnvelope:{support:tag.support,...mmBounds(overall),solids}}
    });
  });
  return results;
}

export function validateProceduralPlacements(preview, placements, draftDiagnostics) {
  if(!placements.length) return;
  const ids=new Set(preview.design.instances.map(row=>row.id));
  for(const {instance} of placements) {
    if(ids.has(instance.id)) throw Error('Duplicate physical instance '+instance.id);
    ids.add(instance.id);
  }
  const declared=placements.filter(row=>!row.obstacle);
  const design=rows=>({...preview.design,instances:[...preview.design.instances,...rows.map(row=>row.instance)]});
  const catalog=rows=>({...preview.catalog,assets:[...preview.catalog.assets,...rows.map(row=>row.asset)]});
  if(declared.length) validateProjectModel(preview.model,preview.records,design(declared),catalog(declared),draftDiagnostics);
  const obstacles=new Set(placements.filter(row=>row.obstacle).map(row=>row.instance.id));
  if(!obstacles.size) return;
  // A historical fixture with unresolved support still occupies real space.
  // Only its intersection with a declared or newly placed object matters here.
  const overlaps=modelRelationships(preview.model,preview.records,design(placements),catalog(placements)).filter(issue=>{
    if(issue.kind!=='solid_overlap') return false;
    const owners=issue.entities.filter(entity=>entity.group==='instances');
    return owners.some(entity=>obstacles.has(entity.id)) && owners.some(entity=>!obstacles.has(entity.id));
  });
  if(overlaps.length && !draftDiagnostics) throw Object.assign(Error(overlaps[0].message),{details:overlaps[0]});
  draftDiagnostics?.push(...overlaps);
}

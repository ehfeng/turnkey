import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {roomProjection} from '../server/room-projection.mjs';
import {viewAssetRevisions,createHouseModelScene} from '../lib/house-model.mjs';

test('selected rooms project the original level subtrees, transforms, and referenced materials',()=>{
  const assembly=new THREE.Group(),interiors=new THREE.Group();
  assembly.add(interiors);interiors.position.set(1,0,2);interiors.rotation.y=0.35;
  for(const [id,x] of [['bench',1],['glazing',4]]) {
    const feature=new THREE.Group();feature.userData={itemId:id,wallId:'long-wall'};feature.position.set(x,0,-2);
    const mesh=new THREE.Mesh(new THREE.BoxGeometry(1,0.45,0.4),new THREE.MeshStandardMaterial({color:id==='bench'?'#014907':'#ffffff',opacity:id==='bench'?1:0.35,transparent:id==='glazing'}));
    feature.add(mesh);interiors.add(feature);
  }
  const doc=assembly.toJSON(),room=roomProjection(doc,'alcove',{itemId:['bench'],wallId:['long-wall']});
  assert.equal(room.object.children[0].children.length,1);
  assert.deepEqual(room.object.children[0].matrix,doc.object.children[0].matrix);
  assert.equal(room.geometries.length,1);assert.equal(room.materials.length,1);
  assert.equal(roomProjection(doc,'hall',{}),null);
  const model={schemaVersion:1,levels:[{id:'ground',name:'Ground',elevationMm:0}],rooms:[{id:'alcove',name:'Alcove',levelId:'ground',polygonMm:[[0,0],[3000,0],[3000,3000]]}],walls:[],openings:[],meshes:[{id:'joinery',levelId:'ground',editableParameters:[],assetRevision:'whole'}]};
  const roomContext=[{roomId:'alcove',meshId:'joinery',assetRevision:'part'}];
  assert.deepEqual([...viewAssetRevisions(model,null,'alcove',roomContext)],['part']);
  assert.deepEqual([...viewAssetRevisions(model,null,null,roomContext)],['whole']);
  const source={whole:assembly,part:new THREE.ObjectLoader().parse(room)};
  const scene=createHouseModelScene({THREE,resolveAsset:id=>source[id]});
  scene.update(model,{roomId:'alcove',roomContext});
  assert.equal(scene.root.getObjectByProperty('uuid',source.whole.uuid),undefined);
  let count=0;scene.root.traverse(n=>{if(n.userData.itemId)count++;});assert.equal(count,1);
  scene.update(model,{roomContext});
  count=0;scene.root.traverse(n=>{if(n.userData.itemId)count++;});assert.equal(count,2);
  scene.dispose();
});

test('an intentionally omitted standalone shell does not grow a replacement floor or wall',()=>{
  const room={id:'gallery',name:'Gallery',levelId:'deck',polygonMm:[[0,0],[2500,0],[0,2500]]};
  const wall={id:'edge',levelId:'deck',roomIds:['gallery'],startMm:[0,0],endMm:[2500,0],heightMm:2400,thicknessMm:90};
  const model={schemaVersion:1,levels:[{id:'deck',name:'Deck',elevationMm:0}],rooms:[room],walls:[wall],openings:[],meshes:[
    {id:'captured-floor',roomId:'gallery',levelId:'deck',assetRevision:'floor',editableParameters:[],replaces:{group:'rooms',id:room.id,record:room}},
    {id:'captured-wall',levelId:'deck',assetRevision:'wall',editableParameters:[],replaces:{group:'walls',id:wall.id,record:wall}},
    {id:'sculpture',roomId:'gallery',levelId:'deck',assetRevision:'art',editableParameters:[]}
  ]};
  const roomContext=[{roomId:'gallery',meshId:'captured-floor',omitted:true},{roomId:'gallery',meshId:'captured-wall',omitted:true}];
  assert.deepEqual([...viewAssetRevisions(model,null,'gallery',roomContext)],['art']);
  const scene=createHouseModelScene({THREE,resolveAsset:()=>new THREE.Group()});
  scene.update(model,{roomId:'gallery',roomContext});assert.deepEqual(scene.root.children.map(o=>o.userData.entityId),['sculpture']);
  scene.update(model);assert.equal(scene.root.children.length,3);scene.dispose();
});

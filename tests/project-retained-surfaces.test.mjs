import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createHouseModelScene,viewAssetRevisions} from '../lib/house-model.mjs';
import {applyModelOperations,validateProjectModel} from '../shared/project-model.mjs';

const ivory='#e3dbbd', navy='#233c77';
function fixture() {
  const finish={id:'paint',color:ivory};
  const room={id:'atelier',name:'Atelier',levelId:'up',polygonMm:[[0,0],[5000,0],[5000,3000],[0,3000]],finishId:finish.id};
  const hall={...room,id:'landing',name:'Landing'};
  const wall={id:'south',levelId:'up',roomIds:[room.id,hall.id],startMm:[0,0],endMm:[5000,0],thicknessMm:150,heightMm:2500,finishId:finish.id};
  const door={id:'passage',wallId:wall.id,kind:'door',offsetMm:300,widthMm:850,sillMm:0,heightMm:2200};
  const window={id:'light',wallId:wall.id,kind:'window',offsetMm:2000,widthMm:800,sillMm:800,heightMm:1200};
  const frame={startMm:wall.startMm,endMm:wall.endMm,thicknessMm:wall.thicknessMm};
  const paint=new THREE.MeshStandardMaterial({color:ivory});
  const trim=new THREE.MeshStandardMaterial({color:'#522d1b'});
  const panel=new THREE.Mesh(new THREE.BoxGeometry(1,.5,.1),[paint,trim,paint,trim,paint,trim]);panel.name='sculpted-panel';
  const fixtureMaterial=new THREE.MeshStandardMaterial({color:ivory});
  const attached=new THREE.Mesh(new THREE.BoxGeometry(.2,.2,.2),fixtureMaterial);attached.name='attached-fitting';panel.add(attached);
  const floor=new THREE.Mesh(new THREE.BoxGeometry(3,.05,3),paint);floor.name='sculpted-floor';
  const sources=new Map();
  function retained(id,object,baseline) {
    sources.set(id,object);
    return {id,levelId:'up',assetRevision:id,editableParameters:[],replaces:structuredClone(baseline)};
  }
  const doorAssembly=new THREE.Group();
  const handle=new THREE.Mesh(new THREE.SphereGeometry(.05),trim);handle.name='door-handle';doorAssembly.add(handle);
  const bookcase={id:'bookcase',roomId:'landing',objectSlug:'bookcase',assetRevision:'cabinet-source',xMm:1000,yMm:300,zMm:0,yawDeg:0};
  sources.set(bookcase.assetRevision,new THREE.Group());
  const meshes=[
    retained('wall-capture',panel,{group:'walls',id:wall.id,record:wall,openings:[door,window],finishColor:ivory,finishMaterialIds:[paint.uuid]}),
    {...retained('floor-capture',floor,{group:'rooms',id:room.id,record:room,finishColor:ivory,finishMaterialIds:[paint.uuid]}),roomId:room.id},
    retained('door-leaves',doorAssembly,{group:'openings',id:door.id,record:door,wallFrame:frame}),
    retained('window-frame',new THREE.Group(),{group:'openings',id:window.id,record:window,wallFrame:frame}),
  ];
  const state={model:{schemaVersion:1,levels:[{id:'up',name:'Upper',elevationMm:2700}],rooms:[room,hall],walls:[wall],openings:[door,window],finishes:[finish],meshes},
    design:{schemaVersion:1,geometryRevision:'survey',instances:[bookcase]},boards:{},viewer:{}};
  return {state,scene:createHouseModelScene({THREE,resolveAsset:id=>sources.get(id)}),paint,trim,fixtureMaterial,panel};
}

test('an in-place finish edit updates only its bound materials on the retained room and wall',()=>{
  const {state,scene,paint,trim,panel,fixtureMaterial}=fixture();
  scene.update(state.model);
  const leaf=scene.root.getObjectByName('mesh:door-leaves');
  const revised=structuredClone(state.model);revised.finishes[0].color=navy;
  scene.update(revised);
  const wall=scene.root.getObjectByName('sculpted-panel'),floor=scene.root.getObjectByName('sculpted-floor');
  assert.equal(wall.geometry,panel.geometry);
  assert.equal(wall.material[0].color.getHexString(),navy.slice(1));
  assert.equal(floor.material.color.getHexString(),navy.slice(1));
  assert.equal(wall.material[0],wall.material[2]);assert.equal(wall.material[1],trim);
  assert.equal(scene.root.getObjectByName('attached-fitting').material,fixtureMaterial);
  assert.equal(paint.color.getHexString(),ivory.slice(1));assert.equal(scene.root.getObjectByName('mesh:door-leaves'),leaf);
  let disposed=0;wall.material[0].addEventListener('dispose',()=>disposed++);
  scene.update(state.model);
  assert.equal(scene.root.getObjectByName('sculpted-panel').material[0],paint);
  assert.equal(disposed,1);
  // Missing material correspondence switches to typed geometry on the changed revision.
  revised.meshes[0].replaces.finishMaterialIds=['missing'];scene.update(revised);
  assert.equal(scene.root.getObjectByName('sculpted-panel'),undefined);
  assert.equal(scene.root.getObjectByName('wall:south').children[0].material.color.getHexString(),navy.slice(1));
  scene.dispose();
});

test('changing to inline leaves preserves the captured wall and replaces only its door detail',()=>{
  const {state,scene}=fixture();
  scene.update(state.model);
  const wall=scene.root.getObjectByName('mesh:wall-capture');
  const revised=applyModelOperations(state,[{type:'edit_opening',id:'passage',doorType:'inline-sliding'}]);
  scene.update(revised.model);
  assert.ok(scene.root.getObjectByName('opening:passage'));
  assert.equal(scene.root.getObjectByName('mesh:door-leaves'),undefined);
  assert.equal(scene.root.getObjectByName('mesh:wall-capture'),wall);
  scene.update(state.model);
  assert.ok(scene.root.getObjectByName('mesh:door-leaves'));
  assert.equal(scene.root.getObjectByName('opening:passage'),undefined);
  scene.dispose();
});

test('assigning a native wall finish preserves imported opening details and rejects imported wall replacements',()=>{
  const {state,scene}=fixture();
  state.model.finishes.push({id:'navy',color:navy});
  const edit={type:'set_wall_finish',id:'south',finishId:'navy'};
  assert.throws(()=>applyModelOperations(state,[edit]),error=>error.code==='retained_wall_finish' && error.details.meshId==='wall-capture');
  assert.throws(()=>applyModelOperations({...state,source:{}},[edit]),error=>error.code==='source_build_required');
  state.model.meshes.shift();
  scene.update(state.model);
  const window=scene.root.getObjectByName('mesh:window-frame');
  assert.ok(window);
  const original=scene.root.getObjectByName('wall:south').children;
  assert.ok(original.length>1);
  const cutout=original.map(({position,geometry})=>({position:position.toArray(),dimensions:geometry.parameters}));
  const revised=applyModelOperations(state,[edit]);
  scene.update(revised.model);
  const painted=scene.root.getObjectByName('wall:south').children;
  assert.deepEqual(painted.map(({position,geometry})=>({position:position.toArray(),dimensions:geometry.parameters})),cutout);
  assert.ok(painted.every(solid=>solid.material.color.getHexString()===navy.slice(1)));
  assert.equal(scene.root.getObjectByName('mesh:window-frame'),window);
  assert.equal(scene.root.getObjectByName('sculpted-floor').material.color.getHexString(),ivory.slice(1));
  scene.dispose();
});

test('an independently edited window preserves the surveyed door on both sides of the wall',()=>{
  const {state,scene}=fixture();
  for (const roomId of ['atelier','landing']) {
    const assets=viewAssetRevisions(state.model,state.design,roomId);
    assert(assets.has('door-leaves'));assert(assets.has('window-frame'));
  }
  const scope={roomId:'landing',design:state.design};
  scene.update(state.model,scope);
  const originalDoor=scene.root.getObjectByName('mesh:door-leaves');assert(originalDoor);
  const handle=scene.root.getObjectByName('door-handle'),furniture=scene.root.getObjectByName('furniture:bookcase');
  assert(handle && furniture);assert(scene.root.getObjectByName('mesh:window-frame'));
  const edited=applyModelOperations(state,[{type:'edit_opening',id:'light',widthMm:1000}]);
  scene.update(edited.model,scope);
  assert.equal(scene.root.getObjectByName('mesh:door-leaves'),originalDoor);
  assert.equal(scene.root.getObjectByName('door-handle'),handle);
  assert.equal(scene.root.getObjectByName('furniture:bookcase'),furniture);
  assert.equal(scene.root.getObjectByName('mesh:window-frame'),undefined);
  assert.equal(scene.root.getObjectByName('mesh:wall-capture'),undefined);
  assert(scene.root.getObjectByName('wall:south'));
  const removed=applyModelOperations(edited,[{type:'remove_opening',id:'passage'}]);
  scene.update(removed.model,scope);
  assert.equal(scene.root.getObjectByName('mesh:door-leaves'),undefined);
  const moved=applyModelOperations(state,[{type:'resize_wall',id:'south',thicknessMm:220}]);
  scene.update(moved.model);
  assert.equal(scene.root.getObjectByName('mesh:door-leaves'),undefined);
  const invalid=structuredClone(state.model);delete invalid.meshes[2].replaces.wallFrame;
  assert.throws(()=>validateProjectModel(invalid),/original wall endpoints/);
  scene.dispose();
});

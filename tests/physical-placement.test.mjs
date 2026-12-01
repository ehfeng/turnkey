import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import { DatabaseSync } from 'node:sqlite';
import { normalizeProjectState } from '../shared/project.mjs';
import { applyModelOperations } from '../shared/project-model.mjs';
import { furnitureEditTypes } from '../server/project-edits.mjs';
import { createProjectStore } from '../server/project-store.mjs';
import { createHouseModelScene } from '../lib/house-model.mjs';

const sofa={id:'couch',widthMm:800,depthMm:400,placementEnvelope:{support:'floor',minMm:[-400,-200,-100],maxMm:[400,200,700]}};
const lamp={id:'lamp',widthMm:100,depthMm:100,offsetMm:[0,50],placementEnvelope:{support:'wall',minMm:[-50,0,0],maxMm:[50,100,100]}};
const rug={id:'rug',widthMm:1200,depthMm:900,placementEnvelope:{support:'floor',minMm:[-600,-450,0],maxMm:[600,450,12]}};
const fixture=()=>({
  model:{schemaVersion:1,placementValidationVersion:1,
    levels:[{id:'loft',name:'Loft',elevationMm:3000}],
    rooms:[{id:'nook',name:'Nook',levelId:'loft',originMm:[2000,1000],yawDeg:90,polygonMm:[[0,0],[4000,0],[4000,4000],[0,4000]]}],
    walls:[{id:'front',roomIds:['nook'],startMm:[0,0],endMm:[4000,0],heightMm:3000,thicknessMm:100}],openings:[]},
  catalog:{assets:structuredClone([sofa,lamp,rug])},
  design:{schemaVersion:1,geometryRevision:'v1',instances:[]},viewer:{},boards:{},
});
const couch={id:'sofa',roomId:'nook',assetRevision:'couch',xMm:0,yMm:0,zMm:100,yawDeg:30};
// After the room rotation the local origin below is (2000,50) in the level.
const sconce={id:'light-a',roomId:'nook',assetRevision:'lamp',xMm:-950,yMm:0,zMm:1400,yawDeg:-90,wallMount:{wallId:'front',side:'left'}};
const place=instance=>({type:'place_furniture',instance});
const move=(id,pose)=>({type:'move_furniture',id,pose});
const problem=kind=>error=>error.details?.kind===kind;

test('floor support uses the built asset frame and reports the signed millimetre correction',()=>{
  const base=applyModelOperations(fixture(),[place(couch)]);
  for(const gap of [60,-25]) assert.throws(()=>applyModelOperations(base,[move('sofa',{zMm:100+gap})]),
    error=>error.details.kind==='floor_contact' && error.details.roomId==='nook' && error.details.gapMm===gap && error.details.expectedZMm===100);
  const covered=applyModelOperations(base,[place({...couch,id:'mat',assetRevision:'rug',zMm:0}),move('sofa',{zMm:112,supportInstanceId:'mat'})]);
  assert.throws(()=>applyModelOperations(covered,[move('mat',{xMm:1500})]),problem('support_contact'));
});

test('wall attachment uses the finished wall face, room transform and rendered level height',()=>{
  const source=fixture();
  furnitureEditTypes.place_furniture.apply(source,place(sconce));
  const state=normalizeProjectState(source);
  assert.deepEqual(state.design.instances[0].wallMount,sconce.wallMount);
  const scene=createHouseModelScene({THREE,resolveAsset:()=>new THREE.Group()});
  scene.update(state.model,{design:state.design,catalog:state.catalog});
  const rendered=scene.root.getObjectByName('furniture:light-a');
  assert.equal(rendered.userData.wallId,sconce.wallMount.wallId);
  assert.equal(rendered.userData.itemId,'light-a');
  assert.ok(rendered.position.distanceTo(new THREE.Vector3(2,4.4,-0.05))<1e-9);
  scene.dispose();
  assert.throws(()=>applyModelOperations(state,[move('light-a',{xMm:-930})]),error=>error.details.kind==='mount_contact' && Math.abs(error.details.gapMm-20)<1e-8);
  assert.throws(()=>applyModelOperations(state,[move('light-a',{wallMount:{wallId:'front',side:'right'}})]),problem('mount_contact'));
  assert.throws(()=>applyModelOperations(state,[{type:'add_window',id:'pane',wallId:'front',offsetMm:1900,widthMm:250,heightMm:550,sillMm:1200}]),problem('mount_contact'));
  assert.throws(()=>applyModelOperations(state,[place({...sconce,id:'light-b',yMm:45})]),error=>
    error.details.kind==='solid_overlap' && Math.abs(error.details.penetrationMm-55)<1e-8 &&
    ['light-a','light-b'].every(id=>error.details.entities.some(e=>e.id===id)));
  applyModelOperations(state,[place({...sconce,id:'light-b',yMm:100})]);
});

test('solid cuboids allow empty space within a piece and reject physical wall penetration',()=>{
  const base=fixture();
  base.catalog.assets[0].placementEnvelope.solids=[
    {minMm:[-400,-200,-100],maxMm:[-350,200,700]},{minMm:[350,-200,-100],maxMm:[400,200,700]},
  ];
  const small={id:'block',widthMm:150,depthMm:150,placementEnvelope:{support:'floor',minMm:[-75,-75,0],maxMm:[75,75,140]}};
  base.catalog.assets.push(small);
  applyModelOperations(base,[place(couch),place({...couch,id:'inside',assetRevision:'block',zMm:0})]);
  assert.throws(()=>applyModelOperations(base,[place({...couch,id:'against-wall',xMm:-790,yawDeg:-90})]),problem('wall_penetration'));
});

test('old native snapshots keep original data and strict projects report missing coverage',()=>{
  const state=fixture(); delete state.catalog.assets[0].placementEnvelope;
  assert.throws(()=>applyModelOperations(state,[place(couch)]),problem('missing_placement_geometry'));
  delete state.model.placementValidationVersion;
  assert.deepEqual(applyModelOperations(state,[place(couch)]).design.instances[0],couch);
  state.catalog.assets[0].placementEnvelope={support:'floor',minMm:[0,0,0],maxMm:[0,1,2]};
  assert.throws(()=>normalizeProjectState(state),error=>error.details.path==='/catalog/assets/couch/placementEnvelope');
});

test('rejected exact-state saves and intersecting branch merges preserve the accepted design',t=>{
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  const store=createProjectStore({projectId:'synthetic',sql:{exec:(query,...args)=>db.prepare(query).all(...args)},
    transaction(fn){db.exec('BEGIN');try{const result=fn();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}});
  const actor={id:'designer'},state=fixture();
  const {revisionId:base}=store.initializeProject({actor,operationId:'init',state});
  store.createBranch({actor,operationId:'branch',name:'lighting',fromRevisionId:base});
  const invalid=structuredClone(state); invalid.design.instances=[{...couch,zMm:700}];
  assert.throws(()=>store.commit({actor,branch:'main',expectedHeadRevisionId:base,operationId:'float',state:invalid}),problem('floor_contact'));
  const main=store.applyEdits({actor,branch:'main',baseRevisionId:base,operationId:'first',edits:[place(sconce)]});
  const alternate=store.applyEdits({actor,branch:'lighting',baseRevisionId:base,operationId:'second',edits:[place({...sconce,id:'light-b'})]});
  const plan=store.prepareMerge({actor,operationId:'merge-review',targetBranch:'main',sourceBranch:'lighting',
    expectedTargetHeadRevisionId:main.revisionId,expectedSourceHeadRevisionId:alternate.revisionId});
  assert.equal(plan.conflicts[0].kind,'solid_overlap');
  assert.throws(()=>store.commitMerge({actor,operationId:'merge',planId:plan.id}),error=>error.code==='merge_blocked');
  assert.equal(store.listBranches().find(branch=>branch.name==='main').headRevisionId,main.revisionId);
});

test('wall fixtures use the measured mounting plane along a surveyed inset floor edge',()=>{
  const base=fixture();
  const room=base.model.rooms[0];
  room.polygonMm=[[0,55],[4000,55],[4000,4000],[0,4000]];
  const wall=base.model.walls[0];
  wall.boundaryAttachments=[{id:'nook-edge',roomId:room.id,edgeIndex:0,fromMm:0,toMm:4000,toleranceMm:60,sourceRef:'measured edge'}];
  assert.doesNotThrow(()=>applyModelOperations(base,[place(sconce)]));
  assert.throws(()=>applyModelOperations(base,[place({...sconce,xMm:-1050,yawDeg:90,wallMount:{wallId:'front',side:'right'}})]));
  const floorItem={...couch,yawDeg:-90,xMm:-749,zMm:100};
  assert.throws(()=>applyModelOperations(base,[place(floorItem)]),problem('placement_bounds'));
});

test('Float32 measurement roundoff on the boundary keeps a flush placement valid',()=>{
  const base=fixture();
  base.model.walls=[];
  const flush={...couch,yawDeg:-90,xMm:-800.000006,yMm:0};
  assert.doesNotThrow(()=>applyModelOperations(base,[place(flush)]));
  assert.throws(()=>applyModelOperations(base,[place({...flush,xMm:-800.01})]),problem('placement_bounds'));
});

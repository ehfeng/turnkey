import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import * as THREE from 'three';
import {createProjectStore} from '../server/project-store.mjs';
import {applyModelOperations,getModelRoomContext} from '../shared/project-model.mjs';
import {createHouseModelScene} from '../lib/house-model.mjs';

const room=(id,left,right)=>({id,name:id,levelId:'level',polygonMm:[[left,0],[right,0],[right,4000],[left,4000]]});
const attachment=(id,roomId,edgeIndex,fromMm,toMm)=>({id,roomId,edgeIndex,fromMm,toMm,toleranceMm:100,sourceRef:'survey-rule-A'});
function fixture(){
  const wall={id:'partition',roomIds:['east','west'],startMm:[0,0],endMm:[0,4000],heightMm:2800,thicknessMm:100,
    boundaryAttachments:[attachment('east-span','east',3,100,2500),attachment('west-span','west',1,2000,3800)]};
  return {model:{schemaVersion:1,levels:[{id:'level',name:'Level',elevationMm:0}],rooms:[room('east',50,3050),room('west',-3050,-50)],walls:[wall],openings:[]},
    design:{schemaVersion:1,geometryRevision:'frame',instances:[]},viewer:{renderer:'native'},boards:{}};
}
const moveWall=x=>({type:'resize_wall',id:'partition',startMm:[x,0],endMm:[x,4000]});
const shiftRoom=(r,dx)=>({type:'set_room_footprint',id:r.id,polygonMm:r.polygonMm.map(([x,y])=>[x+dx,y])});
const detached=e=>e.code==='invalid_model' && e.details.kind==='incompatible_geometry' && e.details.attachmentId==='east-span';

test('explicit shared boundary spans survive aligned atomic moves while detached or uncovered intervals fail',()=>{
  const state=fixture(),[east,west]=state.model.rooms;
  assert.throws(()=>applyModelOperations(state,[moveWall(50000)]),detached);
  const aligned=applyModelOperations(state,[moveWall(50000),shiftRoom(east,50000),shiftRoom(west,50000)]);
  assert.equal(aligned.model.walls[0].startMm[0],50000);
  assert.throws(()=>applyModelOperations(state,[{type:'resize_wall',id:'partition',endMm:[0,2400]}]),detached);
  assert.throws(()=>applyModelOperations(state,[{type:'set_room_footprint',id:'east',polygonMm:[[50,500],[3050,500],[3050,4000],[50,4000]]}]),detached);
  assert.throws(()=>applyModelOperations(state,[{type:'set_room_footprint',id:'east',polygonMm:[[50,0],[3050,0],[3050,4000],[200,4000]]}]),detached);
  const [edge]=state.model.walls[0].boundaryAttachments;
  assert.throws(()=>applyModelOperations(state,[{type:'resize_wall',id:'partition',boundaryAttachments:[{...edge,toleranceMm:null}]}]),/tolerance/);
  assert.throws(()=>applyModelOperations(state,[{type:'resize_wall',id:'partition',boundaryAttachments:[{...edge,evidenceId:'lost'}]}]),e=>e.details.kind==='missing_reference');
  state.records={evidence:[{id:'survey',sourcePath:'survey.pdf'}]};
  const sourced=applyModelOperations(state,[{type:'resize_wall',id:'partition',boundaryAttachments:[{...edge,evidenceId:'survey'}]}]);
  assert.deepEqual(getModelRoomContext(sourced,'east').records.evidence,state.records.evidence);
  delete state.model.walls[0].boundaryAttachments;
  assert.equal(applyModelOperations(state,[moveWall(50000)]).model.walls[0].startMm[0],50000);
});

test('exact-state and resolved merge publication enforce boundary provenance across both rooms and wall',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const sql={exec:(q,...args)=>db.prepare(q).all(...args)};
  const transaction=fn=>{db.exec('BEGIN');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}};
  const store=createProjectStore({sql,transaction,projectId:'synthetic'}),actor={id:'editor'},state=fixture();
  const old=structuredClone(state);delete old.model.walls[0].boundaryAttachments;
  const {revisionId:preSurvey}=store.initializeProject({actor,operationId:'init',state:old});
  const {revisionId:base}=store.commit({actor,branch:'main',operationId:'record-survey',expectedHeadRevisionId:preSurvey,state});
  store.createBranch({actor,operationId:'alternative',name:'alt',fromRevisionId:base});
  const invalid=structuredClone(state);invalid.model.walls[0].startMm=[50000,0];invalid.model.walls[0].endMm=[50000,4000];
  assert.throws(()=>store.commit({actor,operationId:'detach',branch:'main',expectedHeadRevisionId:base,state:invalid}),detached);
  delete invalid.model.walls[0].boundaryAttachments;
  assert.throws(()=>store.commit({actor,operationId:'omit-attachment',branch:'main',expectedHeadRevisionId:base,state:invalid}),e=>e.code==='boundary_attachment_update_required');
  const target=store.applyEdits({actor,operationId:'move-wall',branch:'main',baseRevisionId:base,edits:[moveWall(-40)]}).revisionId;
  const source=store.applyEdits({actor,operationId:'move-room',branch:'alt',baseRevisionId:base,edits:[shiftRoom(state.model.rooms[0],40)]}).revisionId;
  const plan=store.prepareMerge({actor,operationId:'prepare',targetBranch:'main',sourceBranch:'alt',expectedTargetHeadRevisionId:target,expectedSourceHeadRevisionId:source});
  assert.equal(plan.conflicts.length,1);
  const conflict=plan.conflicts[0];assert.equal(conflict.kind,'incompatible_geometry');
  assert.equal(conflict.issues[0].sourceRef,'survey-rule-A');
  assert.throws(()=>store.commitMerge({actor,operationId:'wrong',planId:plan.id}),e=>e.code==='merge_blocked');
  const badRows=conflict.entities.map(entity=>plan.candidate.model[entity.group].find(row=>row.id===entity.id));
  const unreconciled=store.resolveMerge({actor,operationId:'keep-detached',planId:plan.id,resolutions:{[conflict.id]:{choice:'value',value:badRows}}});
  assert.equal(unreconciled.validation.valid,false);
  assert.throws(()=>store.commitMerge({actor,operationId:'publish-detached',planId:unreconciled.id}),e=>e.code==='merge_blocked');
  delete badRows.find(row=>row.id==='partition').boundaryAttachments;
  const omitted=store.resolveMerge({actor,operationId:'strip-metadata',planId:unreconciled.id,resolutions:{[conflict.id]:{choice:'value',value:badRows}}});
  assert.equal(omitted.validation.errors[0].code,'boundary_attachment_update_required');
  const fixed=store.resolveMerge({actor,operationId:'keep-wall-room-pair',planId:omitted.id,resolutions:{[conflict.id]:{choice:'source'}}});
  assert.equal(fixed.validation.valid,true);
  const result=store.commitMerge({actor,operationId:'merge',planId:fixed.id,summary:'Keep wall and room together'});
  assert.deepEqual(store.getRevision(result.revisionId).parentRevisionIds,[target,source]);
  assert.deepEqual(store.getRevision(base).state,state);
  invalid.model.walls[0].boundaryAttachments=[];
  const released=store.commit({actor,operationId:'release-span',branch:'main',expectedHeadRevisionId:result.revisionId,state:invalid});
  assert.deepEqual(store.getRevision(released.revisionId).state.model.walls[0].boundaryAttachments,[]);
  const restored=store.revert({actor,operationId:'restore-before-survey',branch:'alt',expectedHeadRevisionId:source,revisionId:preSurvey});
  assert.deepEqual(store.getRevision(restored.revisionId).state,old);
});

test('recording a boundary constraint does not replace retained visible shell geometry',()=>{
  const state=fixture(),wall=state.model.walls[0],original=structuredClone(wall);delete original.boundaryAttachments;
  state.model.meshes=[{id:'retained-shell',assetRevision:'measured',levelId:'level',editableParameters:[],replaces:{group:'walls',id:wall.id,record:original,openings:[]}}];
  const source=new THREE.Group(),scene=createHouseModelScene({THREE,resolveAsset:()=>source});
  scene.update(state.model);
  assert.ok(scene.root.getObjectByName('mesh:retained-shell'));
  assert.equal(scene.root.getObjectByName('wall:partition'),undefined);
  scene.dispose();
});

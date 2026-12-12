import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { normalizeProjectState } from '../shared/project.mjs';
import { mergeProjectStates } from '../shared/project-merge.mjs';
import { applyModelOperations, calibratedPlanPoint, getModelRoomContext, validateProjectModel } from '../shared/project-model.mjs';
import { createHouseModelDraft, createHouseModelScene, viewAssetRevisions, wallSolids } from '../lib/house-model.mjs';

test('room views load their furniture and both sides of a shared wall', () => {
  const model = {walls:[{id:'shared',roomIds:['study','entry']}],meshes:[
    {roomId:'entry',assetRevision:'wall-model',replaces:{group:'walls',id:'shared'}},
    {roomId:'entry',assetRevision:'entry-floor'}, {roomId:'study',assetRevision:'study-floor'},
    {levelId:'upper',assetRevision:'level-model'}]};
  const design = {instances:[{roomId:'study',assetRevision:'chair'},{roomId:'entry',assetRevision:'lamp'}]};
  assert.deepEqual([...viewAssetRevisions(model,design,'study')],['wall-model','study-floor','chair']);
  assert.equal(viewAssetRevisions(model,design,null).size,6);
});

function fixture() {
  return {model:{schemaVersion:1,levels:[{id:'upper',name:'Upper',elevationMm:2200}],
    rooms:[{id:'study',name:'Study',levelId:'upper',polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]}],
    walls:[{id:'west',roomIds:['study'],startMm:[0,0],endMm:[0,3000],thicknessMm:160,heightMm:2700}],
    openings:[], calibrations:[{id:'survey',levelId:'upper',floorPlanId:'plan',matrix:[8000,0,0,0,-6000,6000]}]},
    records:{decisions:[],measurements:[{id:'height',classification:'measured',normalizedMm:2700,rawValue:270,rawUnit:'cm',roomId:'study'}]},
    boards:{},viewer:{packageVersion:'fixture'},design:{schemaVersion:1,geometryRevision:'survey-frame',instances:[]}};
}
const add={type:'add_window',id:'view',wallId:'west',offsetMm:200,widthMm:1000,heightMm:900,sillMm:800};
const closet={type:'add_door',id:'closet',wallId:'west',offsetMm:200,widthMm:1800,heightMm:2100,sillMm:50,doorType:'inline-sliding'};

test('an inline closet fits its wall face and follows the opening through edits',()=>{
  const state=applyModelOperations(fixture(),[closet]);
  const scene=createHouseModelScene({THREE});
  const render=(state,scope={})=>scene.update(state.model,scope).getObjectByName('opening:closet');
  const right=render(state,{roomId:'study'});
  assert.equal(right.userData.wallId,'west');
  assert.equal(right.userData.inlineSlidingDoor.widthMm,1800);
  // Looking up-plan along this wall, the right face is at x = +80 mm.
  const bounds=new THREE.Box3().setFromObject(right);
  assert.ok(Math.abs(bounds.max.x-0.08)<1e-6);
  assert.ok(right.position.distanceTo(new THREE.Vector3(.07,2.25,-1.1))<1e-6);
  assert.equal(render(state),right);
  const surface=right.getObjectByProperty('isMesh',true);
  let disposals=0;
  surface.geometry.addEventListener('dispose',()=>disposals++);
  const left=applyModelOperations(state,[{type:'edit_opening',id:'closet',faceSide:'left'}]);
  const reversed=render(left);
  assert.equal(disposals,1);
  assert.ok(reversed.getWorldDirection(new THREE.Vector3()).distanceTo(new THREE.Vector3(-1,0,0))<1e-6);
  assert.ok(Math.abs(bounds.setFromObject(reversed).min.x+0.08)<1e-6);
  assert.equal(render(left,{levelId:'elsewhere'}),undefined);
  const plain=applyModelOperations(left,[{type:'edit_opening',id:'closet',doorType:null}]);
  assert.equal(render(plain),undefined);
  assert.equal(plain.model.openings[0].kind,'door');
  assert.equal(plain.model.openings[0].faceSide,undefined);
  assert.ok(render(applyModelOperations(plain,[{type:'edit_opening',id:'closet',doorType:'inline-sliding'}])));
  scene.dispose();
});

test('closet properties are specific to doors and preserve opening checks',()=>{
  const apply=edit=>applyModelOperations(fixture(),[edit]);
  assert.throws(()=>apply({...closet,faceSide:'above'}),/left or right/);
  assert.throws(()=>apply({...closet,doorType:'other'}),/inline-sliding/);
  assert.throws(()=>apply({...closet,widthMm:3000}),e=>e.details.kind==='opening_bounds');
  assert.throws(()=>apply({...add,doorType:'inline-sliding'}),/Unsupported field/);
  assert.throws(()=>applyModelOperations(apply(add),[{type:'edit_opening',id:'view',doorType:'inline-sliding'}]),/Unsupported field/);
});

test('warm trials isolate shared state and capture only the acknowledged visible draft',async()=>{
  const input=fixture();input.context={history:[{original:'retained'}]};
  let displayed,renders=0,frames=0;
  const draft=createHouseModelDraft({state:input,baseRevisionId:'base',branch:'main',immutableRenderer:true,
    render(state){displayed=state;renders++;},waitForFrame(){frames++;},
    isDisplayed:state=>state===displayed,capture:()=>({height:displayed.model.walls[0].heightMm})});
  const base=draft.readOnlyState();
  input.context.history[0].original='outside mutation';
  assert.equal(base.context.history[0].original,'retained');
  const edit={type:'resize_wall',id:'west',heightMm:2500};
  const result=await draft.apply([edit],{receiptOnly:true});
  assert.equal(result.revision,1);assert.equal(result.state,undefined);
  const changed=draft.readOnlyState();
  assert.equal(changed.context,base.context);assert.equal(changed.records,base.records);
  assert.notEqual(changed.model,base.model);
  assert.throws(()=>{changed.context.history[0].original='unsafe';},TypeError);
  const detached=draft.snapshot();detached.state.model.walls[0].heightMm=0;detached.operations[0].heightMm=0;
  assert.equal((await draft.capture()).image.height,2500);
  assert.equal(renders,1);assert.equal(frames,1);
  displayed=undefined;
  assert.equal((await draft.capture()).image.height,2500);
  assert.equal(renders,2);assert.equal(frames,2);
  assert.deepEqual(draft.snapshot({includeState:false}).operations,[edit]);
  assert.equal((await draft.undo({receiptOnly:true})).canUndo,false);
  assert.equal((await draft.capture()).image.height,2700);
  assert.equal(renders,3);assert.equal(frames,3);
});

test('warm furniture moves preserve the retained object hierarchy and replace changed source assets',()=>{
  const state=fixture(); let source=new THREE.Group();
  source.add(new THREE.Object3D());
  const scene=createHouseModelScene({THREE,resolveAsset:()=>source});
  const instance={id:'chair',roomId:'study',assetRevision:'catalog-chair',xMm:100,yMm:200,zMm:0,yawDeg:0};
  function update(){scene.update(state.model,{design:{...state.design,instances:[instance]}});return scene.root.getObjectByName('furniture:chair');}
  const placed=update(),geometry=placed.children[0];
  instance.xMm=500;instance.yawDeg=90;
  assert.equal(update().children[0],geometry);
  assert.equal(placed.position.x,0.5);assert.equal(placed.rotation.y,Math.PI/2);
  source=new THREE.Group();assert.notEqual(update().children[0],geometry);
  scene.dispose();
});

test('native data loads without a repository and validates opening dimensions and source frames',()=>{
  const state=normalizeProjectState(fixture());
  const next=applyModelOperations(state,[add]);
  assert.equal(state.model.openings.length,0);
  assert.equal(next.model.openings[0].kind,'window');
  assert.throws(()=>applyModelOperations(next,[{type:'edit_opening',id:'view',offsetMm:2100}]),e=>e.details.maxOffsetMm===2000 && e.details.documentationTopic==='wall_openings');
  assert.deepEqual(calibratedPlanPoint(next.model.calibrations[0],0.5,0.25),[4000,4500]);
  const context=getModelRoomContext(next,'study');
  assert.equal(context.walls[0].id,'west');assert.equal(context.openings[0].id,'view');
  assert.equal(context.records.measurements[0].rawUnit,'cm');
  assert.throws(()=>applyModelOperations(state,[{...add,type:'erase_everything'}]),/Unsupported model edit/);
});
test('model validation rejects overlapping openings and cross-level shared walls',()=>{
  const state=applyModelOperations(fixture(),[add]);
  assert.throws(()=>applyModelOperations(state,[{...add,id:'other'}]),e=>e.details.kind==='opening_overlap');
  state.model.levels.push({id:'lower',name:'Lower',elevationMm:0});
  state.model.rooms.push({id:'other-room',levelId:'lower',name:'Other room',polygonMm:null});
  state.model.walls[0].roomIds.push('other-room');
  assert.throws(()=>validateProjectModel(state.model),e=>e.details.kind==='incompatible_geometry');
});
test('native merge resolves deleted wall and concurrent opening without losing independent changes',()=>{
  const base=fixture(),target=applyModelOperations(base,[{type:'remove_wall',id:'west'}]),source=applyModelOperations(base,[add]);
  target.viewer.choice='target'; source.viewer.style='source';
  const plan=mergeProjectStates(base,target,source);
  assert.equal(plan.conflicts.length,1);
  assert.equal(plan.conflicts[0].kind,'missing_reference');
  for(const choice of ['source','target']){
    const resolved=mergeProjectStates(base,target,source,{[plan.conflicts[0].id]:{choice}});
    assert.deepEqual(resolved.conflicts,[]);normalizeProjectState(resolved.candidate);
    assert.equal(resolved.candidate.model.openings.length,choice==='source'?1:0);
    assert.equal(resolved.candidate.model.walls.length,choice==='source'?1:0);
    assert.equal(resolved.candidate.viewer.choice,'target');assert.equal(resolved.candidate.viewer.style,'source');
  }
  assert.equal(source.model.walls.length,1);
});
test('mutually exclusive accepted decisions conflict across IDs; proposed alternatives coexist',()=>{
  const base=fixture(),t=fixture(),s=fixture();
  t.records.decisions.push({id:'left',questionId:'finish',status:'accepted',choice:'oak'});
  s.records.decisions.push({id:'right',questionId:'finish',status:'accepted',choice:'pine'});
  const {conflicts}=mergeProjectStates(base,t,s);assert.equal(conflicts[0].kind,'contradictory_decisions');
  const rows=conflicts[0].entities.map(r=>r.id==='left'?t.records.decisions[0]:{...s.records.decisions[0],status:'superseded'});
  const resolved=mergeProjectStates(base,t,s,{[conflicts[0].id]:{choice:'value',value:rows}});
  normalizeProjectState(resolved.candidate);assert.equal(resolved.candidate.records.decisions.length,2);
  s.records.decisions[0].status='proposed';
  assert.deepEqual(mergeProjectStates(base,t,s).conflicts,[]);
});
test('room edits and saved placements require physical compatibility; unknown regions block new placements',()=>{
  const base=fixture(),target=fixture(),source=fixture();
  target.model.rooms[0].polygonMm=[[0,0],[1000,0],[1000,1000],[0,1000]];
  const instance={id:'chair',assetRevision:'chair-v1',roomId:'study',xMm:2000,yMm:500,zMm:0,yawDeg:0};
  source.design.instances.push(instance);
  assert.equal(mergeProjectStates(base,target,source).conflicts[0].kind,'placement_bounds');
  base.model.rooms[0].polygonMm=null;
  assert.throws(()=>applyModelOperations(base,[{type:'place_furniture',instance}]),/measured room/);
});
test('shared Three scene cuts real apertures and keeps unrelated geometry and camera state across private trials',async()=>{
  const base=fixture(),scene=createHouseModelScene({THREE});
  let frames=0;
  scene.update(base.model,{design:base.design});
  const floor=scene.root.getObjectByName('room:study');
  const draft=createHouseModelDraft({state:base,baseRevisionId:'r1',branch:'main',render:s=>scene.update(s.model,{design:s.design}),
    waitForFrame:()=>{frames++;},capture:()=>({projectedWalls:scene.root.getObjectByName('wall:west').children.length})});
  const edit=await draft.apply([add]);
  assert.deepEqual(edit.operations,[add]);assert.equal(scene.root.getObjectByName('room:study'),floor);
  const wall=scene.root.getObjectByName('wall:west');
  assert.equal(wall.children.length,4);
  assert.equal(wall.rotation.y,Math.PI/2);
  assert.equal(wall.position.y,2.2);
  const solids=wallSolids(edit.state.model.walls[0],edit.state.model.openings);
  assert.deepEqual(solids.filter(p=>p.start===200).map(p=>[p.bottom,p.top]),[[0,800],[1700,2700]]);
  assert.equal((await draft.capture()).image.projectedWalls,4);
  await assert.rejects(draft.apply([{type:'resize_wall',id:'west',heightMm:2400},{type:'edit_opening',id:'view',widthMm:9900}]));
  assert.equal(frames,2);assert.deepEqual(draft.snapshot().operations,[add]);
  const undo=await draft.undo();assert.deepEqual(undo.operations,[]);assert.equal(undo.baseRevisionId,'r1');
  assert.equal(scene.root.getObjectByName('wall:west').children.length,1);
  assert.deepEqual(base.model.openings,[]);scene.dispose();assert.equal(scene.root.children.length,0);
});
test('immutable asset instances reuse retained Three sources and report unavailable geometry',()=>{
  const model=fixture().model,source=new THREE.Group();model.meshes=[{id:'ornament',roomId:'study',assetRevision:'sha256:example',editableParameters:[]}];
  let cached=null;
  const scene=createHouseModelScene({THREE,resolveAsset:()=>cached});
  scene.update(model);assert.deepEqual(scene.root.userData.unavailableAssetIds,['sha256:example']);
  cached=source;scene.update(model);
  const mesh=scene.root.getObjectByName('mesh:ornament');
  assert.notEqual(mesh.children[0],source);assert.equal(mesh.position.y,2.2);
  scene.dispose();assert.equal(source.parent,null);
});
test('retained custom wall detail follows its imported wall and opening versions',()=>{
  const state=fixture(), record=structuredClone(state.model.walls[0]);
  state.model.meshes=[{id:'survey-wall',levelId:'upper',assetRevision:'retained-wall',editableParameters:[],
    replaces:{group:'walls',id:'west',record,openings:[]}}];
  let cached=null;
  const scene=createHouseModelScene({THREE,resolveAsset:()=>cached});
  scene.update(state.model,{roomId:'study'});assert.ok(scene.root.getObjectByName('wall:west'));
  cached=new THREE.Group();scene.update(state.model,{roomId:'study'});
  assert.ok(scene.root.getObjectByName('mesh:survey-wall'));
  assert.equal(scene.root.getObjectByName('wall:west'),undefined);
  const edited=applyModelOperations(state,[add]);scene.update(edited.model);
  assert.equal(scene.root.getObjectByName('wall:west').children.length,4);
  assert.equal(scene.root.getObjectByName('mesh:survey-wall'),undefined);
  scene.update(state.model);assert.ok(scene.root.getObjectByName('mesh:survey-wall'));
  scene.dispose();
});

test('measured room setup and a new shared wall validate in one batch',()=>{
  const base=fixture();base.model.walls=[];base.model.rooms[0].polygonMm=null;
  const operations=[
    {type:'set_room_footprint',id:'study',polygonMm:[[0,0],[0,2500],[3000,2500],[3000,0]]},
    {type:'add_wall',id:'west',roomIds:['study'],startMm:[0,0],endMm:[0,2500],heightMm:3000,thicknessMm:180},
    add,
  ];
  const next=applyModelOperations(base,operations);assert.equal(next.model.openings.length,1);
  assert.equal(base.model.rooms[0].polygonMm,null);
  assert.throws(()=>applyModelOperations(base,[...operations,operations[1]]),/already exists/);
});
test('evidence, measured originals, and decisions remain linked when a correction supersedes a reading',()=>{
  const base=fixture();
  const evidence={id:'survey',sourcePath:'survey.pdf',page:2};
  const first={id:'ceiling',original:{value:9,unit:'ft'},normalizedMm:2743.2,classification:'reported',roomId:'study',evidenceIds:['survey']};
  const second={...first,id:'checked',original:{value:2689,unit:'mm'},normalizedMm:2689,classification:'measured'};
  const ops=[{type:'add_evidence',record:evidence},{type:'add_measurement',record:first},{type:'add_measurement',record:second,supersedesId:'ceiling'}];
  const next=applyModelOperations(base,ops),context=getModelRoomContext(next,'study');
  assert.deepEqual(context.records.evidence,[evidence]);
  assert.equal(context.records.measurements.find(r=>r.id==='ceiling').supersededById,'checked');
  assert.deepEqual(context.records.measurements.find(r=>r.id==='ceiling').original,{value:9,unit:'ft'});
  assert.throws(()=>applyModelOperations(next,[{type:'add_measurement',record:{...second,id:'recheck'},supersedesId:'ceiling'}]),/already been superseded/);
  const choice={id:'finish-oak',roomId:'study',status:'accepted',questionId:'floor',choice:'oak',rationale:'Survey'};
  const accepted=applyModelOperations(next,[{type:'record_decision',record:choice}]);
  const changed=applyModelOperations(accepted,[{type:'record_decision',supersedesId:choice.id,record:{...choice,id:'finish-maple',choice:'maple'}}]);
  assert.deepEqual(changed.records.decisions.map(d=>[d.id,d.status]),[['finish-oak','superseded'],['finish-maple','accepted']]);
  assert.deepEqual(accepted.records.decisions,[choice]);
});
test('rotated full catalog footprints must fit the physical room, including concave indentations',()=>{
  const state=fixture();
  const item={id:'table',roomId:'study',assetRevision:'oak',xMm:1000,yMm:250,zMm:0,yawDeg:0};
  state.catalog={assets:[{id:'oak',widthMm:1500,depthMm:400}]};
  const placed=applyModelOperations(state,[{type:'place_furniture',instance:item}]);
  assert.throws(()=>applyModelOperations(placed,[{type:'move_furniture',id:item.id,pose:{yawDeg:90}}]),e=>e.details.kind==='placement_bounds');
  const indented=[[0,0],[400,0],[400,300],[500,300],[500,0],[4000,0],[4000,3000],[0,3000]];
  assert.throws(()=>applyModelOperations(placed,[{type:'set_room_footprint',id:'study',polygonMm:indented}]),e=>e.details.kind==='placement_bounds');
  assert.throws(()=>applyModelOperations(state,[{type:'place_furniture',instance:{...item,assetRevision:'unknown'}}]),/measured asset footprint/);
});
test('permit deliverables and validation receipts pin exact retained inputs and preserve frozen versions',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {createProjectStore}=await import('../server/project-store.mjs');
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const sql={exec:(query,...args)=>db.prepare(query).all(...args)};
  const transaction=fn=>{db.exec('BEGIN');try{const r=fn();db.exec('COMMIT');return r;}catch(error){db.exec('ROLLBACK');throw error;}};
  const actor={id:'project-editor'};
  const store=createProjectStore({sql,transaction,projectId:'synthetic'});
  const initial=store.initializeProject({actor,operationId:'setup',state:fixture()});
  const frozenRelease={revisionId:initial.revisionId,artifacts:[{sha256:'2'.repeat(64),label:'Survey drawing'}]};
  const permit={id:'survey-release',roomId:'study',scope:'New study window',status:'submitted',frozenRelease};
  const validation={id:'bounds',ruleRevision:'wall-rules-v1',inputRevisionId:initial.revisionId,valid:true};
  const edits=[{type:'record_permit',record:permit},{type:'record_validation',record:validation}];
  const op={actor,branch:'main',operationId:'release',baseRevisionId:initial.revisionId,edits};
  const saved=store.applyEdits(op);assert.deepEqual(store.applyEdits(op),saved);
  const state=store.getRevision(saved.revisionId).state;
  assert.deepEqual(state.records.permits[0],permit);assert.deepEqual(state.records.validations[0],validation);
  state.records.permits[0].frozenRelease.artifacts[0].sha256='a'.repeat(64);
  assert.throws(()=>store.commit({actor,branch:'main',operationId:'replace-frozen',expectedHeadRevisionId:saved.revisionId,state}),e=>e.code==='frozen_release_changed');
  delete state.records.permits;
  const releaseWasRemoved=e=>e.code==='frozen_release_changed' && e.details.entityId===permit.id;
  assert.throws(()=>store.commit({actor,branch:'main',operationId:'remove-frozen',expectedHeadRevisionId:saved.revisionId,state}),releaseWasRemoved);
  assert.throws(()=>store.commit({actor,branch:'main',operationId:'spoof-restore',expectedHeadRevisionId:saved.revisionId,state,
    kind:'project.reverted',restoredRevisionId:initial.revisionId}),releaseWasRemoved);
  assert.equal(store.listBranches()[0].headRevisionId,saved.revisionId);
  assert.equal(store.getRevision(initial.revisionId).state.records.permits,undefined);
  assert.throws(()=>store.applyEdits({...op,baseRevisionId:saved.revisionId,operationId:'no-input',edits:[{type:'record_validation',record:{...validation,id:'other',inputRevisionId:'absent'}}]}),e=>e.code==='not_found');
  const corrected=store.applyEdits({...op,baseRevisionId:saved.revisionId,operationId:'correct',edits:[{type:'record_permit',supersedesId:permit.id,record:{...permit,id:'revised',status:'reviewed'}}]});
  assert.deepEqual(store.getRevision(saved.revisionId).state.records.permits[0],permit);
  assert.equal(store.getRevision(corrected.revisionId).state.records.permits[1].supersedesId,permit.id);
  const restore={actor,branch:'main',operationId:'restore-before-release',expectedHeadRevisionId:corrected.revisionId,revisionId:initial.revisionId};
  const earlier=store.revert(restore);
  assert.deepEqual(store.revert(restore),earlier);
  assert.deepEqual(store.getRevision(earlier.revisionId).state,store.getRevision(initial.revisionId).state);
  assert.deepEqual(store.getRevision(earlier.revisionId).parentRevisionIds,[corrected.revisionId]);
  const forged=store.getRevision(earlier.revisionId).state;
  forged.records.permits=[{...permit,frozenRelease:{...frozenRelease,artifacts:[{sha256:'9'.repeat(64)}]}}];
  assert.throws(()=>store.commit({actor,branch:'main',operationId:'reuse-frozen-id',expectedHeadRevisionId:earlier.revisionId,state:forged}),releaseWasRemoved);
  assert.deepEqual(store.getRevision(saved.revisionId).state.records.permits[0].frozenRelease,frozenRelease);
});
test('first records on parallel branches merge by identity and reach semantic decision review',()=>{
  const base=fixture();delete base.records;
  const row={id:'afternoon',questionId:'screen',choice:'retain',status:'accepted'};
  const target=applyModelOperations(base,[{type:'record_decision',record:row}]);
  const source=applyModelOperations(base,[{type:'record_decision',record:{...row,id:'evening',choice:'replace'}}]);
  const result=mergeProjectStates(base,target,source);
  assert.deepEqual(result.conflicts.map(c=>c.kind),['contradictory_decisions']);
  source.records.decisions[0].status='proposed';
  assert.equal(mergeProjectStates(base,target,source).candidate.records.decisions.length,2);
});
test('independent endpoint edits which collapse a wall produce a resolvable conflict',()=>{
  const base=fixture();
  const target=applyModelOperations(base,[{type:'resize_wall',id:'west',startMm:[0,1200]}]);
  const source=applyModelOperations(base,[{type:'resize_wall',id:'west',endMm:[0,1200]}]);
  const plan=mergeProjectStates(base,target,source);
  assert.equal(plan.conflicts[0].kind,'incompatible_geometry');
  assert.equal(plan.conflicts[0].entityId,'west');
  const resolved=mergeProjectStates(base,target,source,{[plan.conflicts[0].id]:{choice:'source'}});
  assert.deepEqual(resolved.candidate.model.walls,source.model.walls);
});

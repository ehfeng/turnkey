import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {normalizeProjectState} from '../shared/project.mjs';
import {applyImmutableModelOperations,applyModelOperations,constraintResults,createImmutableModelState,
  getModelRoomContext} from '../shared/project-model.mjs';

const rule={id:'aisle',type:'minimum_clearance',instanceIds:['oak','birch'],minimumMm:800,
  priority:'required',source:'Owner brief, seating layout'};
const set=(changes={})=>({type:'set_constraint',constraint:{...rule,...changes}});
const remove={type:'remove_constraint',id:rule.id};
const move=(id,xMm)=>({type:'move_furniture',id,pose:{xMm}});
const problem=kind=>error=>error.details?.kind===kind;
const actor={id:'owner'};

function fixture() {
  const chair=(id,xMm)=>({id,assetRevision:'stool',roomId:'alcove',xMm,yMm:1000,zMm:0,yawDeg:0});
  return {
    model:{schemaVersion:1,levels:[{id:'terrace',name:'Terrace',elevationMm:0}],
      rooms:[{id:'alcove',name:'Alcove',levelId:'terrace',polygonMm:[[0,0],[5000,0],[5000,3000],[0,3000]]},
        {id:'hall',name:'Hall',levelId:'terrace',polygonMm:[[0,3000],[5000,3000],[5000,4500],[0,4500]]}],
      walls:[],openings:[]},
    catalog:{assets:[{id:'stool',widthMm:500,depthMm:500,heightMm:400,
      placementEnvelope:{support:'floor',minMm:[-250,-250,0],maxMm:[250,250,400]}}]},
    design:{schemaVersion:1,geometryRevision:'survey',instances:[chair('oak',1000),chair('birch',2500)]},
    viewer:{},boards:{},
  };
}

function saved(t,state) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const store=createProjectStore({projectId:'pavilion',...nodeDesignStorage(db)});
  const {revisionId}=store.initializeProject({actor,operationId:'start',state});
  const write=(operationId,edits,options={})=>store.applyEdits({
    operationId,actor,branch:'main',baseRevisionId:revisionId,edits,...options,
  });
  return {store,revisionId,write};
}

test('clearance uses the gap between footprints, updates by ID and remains scoped to affected rooms',()=>{
  const original=createImmutableModelState(fixture());
  assert.deepEqual(constraintResults(original),[]);
  const initial=applyImmutableModelOperations(original,[set({minimumMm:1000})]);
  const [result]=constraintResults(initial);
  assert.equal(result.measurement.distanceMm,1000);
  assert.equal(result.status,'pass');
  assert.deepEqual(getModelRoomContext(initial,'alcove').constraints,[result]);
  assert.deepEqual(getModelRoomContext(initial,'hall').constraints,[]);
  const preferred=applyImmutableModelOperations(initial,[set({priority:'preferred',minimumMm:1050})]);
  assert.equal(preferred.model.constraints.length,1);
  const [advice]=getModelRoomContext(preferred,'alcove').constraints;
  assert.equal(advice.status,'fail');
  assert.equal(advice.source,rule.source);
  assert.equal(advice.priority,'preferred');
  assert.equal(constraintResults(applyImmutableModelOperations(preferred,[move('oak',900)]))[0].status,'pass');
  assert.deepEqual(constraintResults(applyImmutableModelOperations(initial,[remove])),[]);
  assert.deepEqual(constraintResults(initial),[result]);
  assert.equal(original.model.constraints,undefined);
});

test('malformed or dangling rules fail, including preferred rules and whole-state updates',()=>{
  for (const invalid of [{id:''},{type:'other'},{priority:'maybe'},{minimumMm:-1},{minimumMm:0},{minimumMm:Infinity},
    {instanceIds:['oak','oak']},{instanceIds:['oak']},{instanceIds:['oak',123]},{source:' '},{ignored:true}]) {
    assert.throws(()=>applyModelOperations(fixture(),[set(invalid)]),error=>error.status===400);
  }
  for (const constraints of [null,{},[rule,rule],[{...rule,minimumMm:'800'}],[{...rule,source:''}]]) {
    const state=fixture();
    state.model.constraints=constraints;
    assert.throws(()=>normalizeProjectState(state),error=>error.status===400);
  }
  const preferred=applyModelOperations(fixture(),[set({priority:'preferred'})]);
  const erase={type:'remove_furniture',id:'oak'};
  assert.throws(()=>applyModelOperations(preferred,[erase]),problem('missing_reference'));
  const cleaned=applyModelOperations(preferred,[erase,remove]);
  assert.deepEqual(cleaned.model.constraints,[]);
  assert.throws(()=>applyModelOperations(cleaned,[remove]),error=>error.code==='model_object_not_found');
});

test('required unknown gaps block publication, preferred unknowns stay observable',()=>{
  const state=fixture();
  delete state.catalog.assets[0].placementEnvelope;
  assert.throws(()=>applyModelOperations(state,[set()]),problem('constraint_unknown'));
  const advisory=applyModelOperations(state,[set({priority:'preferred'})]);
  const [result]=constraintResults(advisory);
  assert.equal(result.status,'unknown');
  assert.ok(result.measurement.reason);
  assert.equal(getModelRoomContext(advisory,'alcove').validation.valid,true);
});

test('a full-state update or a catalog edit must recheck clearance even when the furniture did not move',t=>{
  const state=applyModelOperations(fixture(),[set()]);
  const {store,write,revisionId}=saved(t,state);
  const unmeasured=structuredClone(state);
  delete unmeasured.catalog.assets[0].placementEnvelope;
  assert.throws(()=>store.commit({actor,branch:'main',expectedHeadRevisionId:revisionId,
    state:unmeasured,operationId:'replace'}),problem('constraint_unknown'));
  const wider={type:'update_catalog_asset',id:'stool',placementEnvelope:{
    support:'floor',minMm:[-400,-250,0],maxMm:[400,250,400],
  }};
  assert.throws(()=>write('grow',[wider]),problem('constraint_violation'));
  assert.equal(store.listBranches()[0].headRevisionId,revisionId);
});

test('atomic batches and concurrent saves validate the final layout against the latest rules',t=>{
  const {store,write}=saved(t,fixture());
  const locked=write('reserve',[set()]);
  const slide=[move('oak',1300)];
  assert.throws(()=>write('stale',slide,{actor:{id:'peer'}}),error=>error.code==='edit_conflict' &&
    error.details.conflicts[0].details.kind==='constraint_violation');
  const base={baseRevisionId:locked.revisionId};
  assert.throws(()=>write('bad',slide,base),error=>error.details.constraintId==='aisle' &&
    error.details.measurement.distanceMm===700);
  assert.equal(store.listBranches()[0].headRevisionId,locked.revisionId);
  assert.throws(()=>store.receipt('bad'),error=>error.code==='not_found');
  const both=[...slide,move('birch',2800)];
  const savedPair=write('both',both,base);
  assert.deepEqual(write('both',both,base),savedPair);
  assert.equal(constraintResults(store.getRevision(savedPair.revisionId).state)[0].measurement.distanceMm,1000);
});

test('merging independently valid moves exposes a shared constraint conflict and supports a resolution',t=>{
  const {store,revisionId,write}=saved(t,applyModelOperations(fixture(),[set()]));
  store.createBranch({actor,operationId:'fork',name:'study',fromRevisionId:revisionId});
  const left=write('left',[move('oak',1150)]);
  const right=write('right',[move('birch',2350)],{branch:'study'});
  const plan=store.prepareMerge({actor,operationId:'plan',sourceBranch:'study',targetBranch:'main',
    expectedSourceHeadRevisionId:right.revisionId,expectedTargetHeadRevisionId:left.revisionId});
  assert.equal(plan.conflicts.length,1);
  const [conflict]=plan.conflicts;
  assert.equal(conflict.kind,'constraint_violation');
  assert.equal(conflict.issues[0].measurement.distanceMm,700);
  assert.ok(conflict.entities.some(entity=>entity.group==='constraints' && entity.id===rule.id));
  assert.throws(()=>store.commitMerge({actor,operationId:'invalid',planId:plan.id}),error=>error.code==='merge_blocked');
  const resolved=store.resolveMerge({actor,operationId:'resolve',planId:plan.id,resolutions:{[conflict.id]:{choice:'target'}}});
  assert.equal(resolved.validation.valid,true);
  const merged=store.commitMerge({actor,operationId:'accepted',planId:resolved.id,summary:'Keep the clearance'});
  assert.equal(constraintResults(store.getRevision(merged.revisionId).state)[0].measurement.distanceMm,850);
});

test('two authors can independently set the first rules on a legacy model',t=>{
  const {store,write}=saved(t,fixture());
  write('one',[set()]);
  const other=write('two',[set({id:'comfort',minimumMm:1200,priority:'preferred'})],{actor:{id:'peer'}});
  const results=constraintResults(store.getRevision(other.revisionId).state);
  assert.deepEqual(results.map(row=>[row.id,row.status]),[['aisle','pass'],['comfort','fail']]);
});

test('a newly constrained pair cannot lose one endpoint to a concurrent deletion',t=>{
  const {store,write}=saved(t,fixture());
  const first=write('reserve',[set({priority:'preferred'})]);
  assert.throws(()=>write('erase',[{type:'remove_furniture',id:'oak'}],{actor:{id:'peer'}}),
    error=>error.code==='edit_conflict' && error.details.conflicts[0].details.kind==='missing_reference');
  assert.equal(store.listBranches()[0].headRevisionId,first.revisionId);
});

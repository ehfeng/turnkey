import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeProjectState } from '../shared/project.mjs';
import { applyModelOperations } from '../shared/project-model.mjs';
import { mergeProjectStates } from '../shared/project-merge.mjs';

function fixture() {
  return {
    model:{
      schemaVersion:1,
      levels:[{id:'quay',name:'Quay',elevationMm:0},{id:'loft',name:'Loft',elevationMm:2900}],
      rooms:[{id:'bindery',name:'Bindery',levelId:'quay',polygonMm:[[0,0],[3000,0],[3000,2500],[0,2500]]}],
      walls:[], openings:[],
    },
    design:{schemaVersion:1,geometryRevision:'survey',instances:[]}, boards:{}, viewer:{},
  };
}

test('a mesh cannot inherit a room on one level and render on another after a merge',()=>{
  const base=fixture();
  base.model.meshes=[{id:'rail',assetRevision:'brass',editableParameters:[],roomId:'bindery'}];
  const target=structuredClone(base), source=structuredClone(base);
  target.model.rooms[0].levelId='loft';
  source.model.meshes[0].levelId='quay';
  normalizeProjectState(target);
  normalizeProjectState(source);
  const {candidate,conflicts}=mergeProjectStates(base,target,source);
  assert.throws(()=>normalizeProjectState(candidate),e=>e.details.kind==='incompatible_geometry');
  assert.equal(conflicts.length,1);
  assert.deepEqual(conflicts[0].entities.map(e=>e.id).sort(),['bindery','rail']);
  for (const choice of ['source','target']) {
    const resolved=mergeProjectStates(base,target,source,{[conflicts[0].id]:{choice}});
    assert.deepEqual(resolved.conflicts,[]);
    normalizeProjectState(resolved.candidate);
  }
});

test('reciprocal correction links still need a beginning and a current reading',()=>{
  const parent=normalizeProjectState(fixture());
  const readings=['early','second','latest'].map(id=>({id,classification:'measured',normalizedMm:900}));
  const [early,second,latest]=readings;
  early.supersededById=second.id;
  second.supersedesId=early.id;
  second.supersededById=latest.id;
  latest.supersedesId=second.id;
  const state={...parent,records:{measurements:[second,latest,early]}};
  normalizeProjectState(state,{validatedParent:parent});
  early.supersedesId=latest.id;
  latest.supersededById=early.id;
  for (const options of [{},{validatedParent:parent}]) {
    assert.throws(()=>normalizeProjectState(state,options),e=>
      e.details.kind==='incompatible_supersession' && e.details.entities.length===3);
  }
});

test('replacing records enforces the same decision links as record_decision',()=>{
  const choice={id:'oak',questionId:'floor',status:'accepted',choice:'oak'};
  const parent=applyModelOperations(fixture(),[{type:'record_decision',record:choice}]);
  const next=applyModelOperations(parent,[{type:'record_decision',supersedesId:choice.id,
    record:{...choice,id:'ash',choice:'ash'}}]);
  normalizeProjectState(next,{validatedParent:parent});
  for (const change of [{questionId:'ceiling'},{status:'proposed'}]) {
    const candidate=structuredClone(next);
    Object.assign(candidate.records.decisions[0],change);
    assert.throws(()=>normalizeProjectState(candidate,{validatedParent:parent}),
      e=>e.details.kind==='incompatible_supersession');
  }
});

test('typed placements reject unsupported attributes instead of silently dropping them',()=>{
  const instance={id:'bench',roomId:'bindery',assetRevision:'bench-v1',xMm:900,yMm:500,zMm:0,yawDeg:0};
  const place=instance=>applyModelOperations(fixture(),[{type:'place_furniture',instance}]);
  const state=place(instance);
  assert.deepEqual(state.design.instances,[instance]);
  assert.throws(()=>place({...instance,rotationDeg:90}),e=>
    e.code==='invalid_model' && e.details.path==='/operations/instance/rotationDeg');
  assert.throws(()=>applyModelOperations(state,[{type:'move_furniture',id:'bench',pose:{assetRevision:'other'}}]),
    e=>e.code==='invalid_model' && e.details.path==='/operations/pose/assetRevision');
});

test('catalog height is optional and must be positive when measured',()=>{
  const state=fixture();
  state.catalog=null;
  normalizeProjectState(state);
  const asset={id:'bench-v1',widthMm:500,depthMm:300};
  state.catalog={assets:[asset]};
  normalizeProjectState(state);
  for (const invalid of [-100,'500']) {
    asset.heightMm=invalid;
    assert.throws(()=>normalizeProjectState(state),e=>e.code==='invalid_model');
  }
});

test('a typed model rejects a malformed catalog instead of treating it as absent',()=>{
  for (const catalog of [false,'unavailable',[]]) {
    assert.throws(()=>normalizeProjectState({...fixture(),catalog}),e=>
      e.code==='invalid_model' && e.details.path==='/catalog');
  }
});

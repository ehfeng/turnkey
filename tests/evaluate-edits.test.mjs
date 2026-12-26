import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { nodeDesignStorage } from '../server/design-plugin.mjs';
import { createProjectStore } from '../server/project-store.mjs';

function fixture(t,options={}) {
  const db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const store = createProjectStore({...nodeDesignStorage(db),projectId:'independent',...options});
  const writes = ()=>db.prepare('SELECT total_changes() AS n').get().n;
  return {store,writes};
}
const actor = {id:'owner'};
function initial() {
  return {
    model:{
      schemaVersion:1,
      levels:[{id:'lower',name:'Lower',elevationMm:0}],
      rooms:[{id:'booth',name:'Booth',levelId:'lower',polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]}],
      walls:[{id:'south',roomIds:['booth'],startMm:[0,0],endMm:[4000,0],thicknessMm:120,heightMm:2600}],
      openings:[],
    },
    design:{schemaVersion:1,geometryRevision:'test',instances:[]},
    viewer:{schemaVersion:1,renderer:'turnkey-native'},
    boards:{schemaVersion:1,floorPlans:[],pins:[],memberships:[],assets:[]},
  };
}
function start(store,state=initial()) {
  const {revisionId:baseRevisionId} = store.initializeProject({actor,operationId:'seed',state});
  return {actor,branch:'main',baseRevisionId};
}
const asset = {type:'add_catalog_asset',id:'box',name:'Bench',widthMm:600,depthMm:400,heightMm:500};
const place = (id,xMm,yMm=1100)=>({type:'place_furniture',instance:{id,assetRevision:'box',roomId:'booth',xMm,yMm,zMm:0,yawDeg:0}});

test('initial evaluation and sequential native edits predict the saved state without any SQL writes', t=>{
  const {store,writes} = fixture(t);
  const empty = writes();
  const draft = store.evaluateInitialState(initial());
  assert.deepEqual(draft.issues,[]);
  assert.equal(writes(),empty);
  const input = {...start(store),edits:[asset,place('a',1000),place('b',2300),{type:'move_furniture',id:'a',pose:{xMm:1100}}]};
  assert.deepEqual(draft.state,store.getRevision(input.baseRevisionId).state);
  const before = writes();
  const proposal = store.evaluateEdits(input);
  assert.deepEqual(proposal.baseState,draft.state);
  assert.deepEqual(proposal.issues,[]);
  assert.deepEqual(proposal.affectedObjectIds,['box','a','b']);
  assert.equal(writes(),before);
  const saved = store.applyEdits({...input,operationId:'actual'});
  assert.deepEqual(proposal.state,store.getRevision(saved.revisionId).state);
  const after = writes();
  assert.throws(()=>store.evaluateEdits(input),{code:'branch_conflict'});
  assert.throws(()=>store.evaluateInitialState(initial()),{code:'project_initialized'});
  assert.equal(writes(),after);
});

test('an initial proposal gathers missing references and still rejects malformed records', t=>{
  const {store,writes} = fixture(t);
  const state = initial();
  const before = writes();
  state.model.rooms[0].levelId = 'unknown';
  state.model.walls[0].roomIds = ['unlisted'];
  const {issues} = store.evaluateInitialState(state);
  assert.deepEqual(issues.map(issue=>issue.kind),['missing_reference','missing_reference']);
  state.model.rooms.push(state.model.rooms[0]);
  assert.throws(()=>store.evaluateInitialState(state),{code:'duplicate_id'});
  assert.equal(writes(),before);
});

test('reading a proposal does not require or grant write access to protected main', t=>{
  const {store,writes} = fixture(t,{mainOwner:actor.id});
  const input = {...start(store),actor:{id:'viewer'},edits:[asset]};
  const before = writes();
  assert.deepEqual(store.evaluateEdits(input).issues,[]);
  assert.equal(writes(),before);
  assert.throws(()=>store.applyEdits({...input,operationId:'denied'}),{code:'protected_branch'});
});

test('all relationship failures accompany the candidate while invalid commands still throw', t=>{
  const {store,writes} = fixture(t);
  const input = {...start(store),edits:[asset,place('a',100,100),place('b',150,100),
    {type:'add_window',id:'skylight',wallId:'south',offsetMm:3500,widthMm:1200,sillMm:1500,heightMm:1400}]};
  const before = writes();
  const {state,issues} = store.evaluateEdits(input);
  assert.equal(state.design.instances.length,2);
  for (const kind of ['opening_bounds','placement_bounds','wall_penetration','solid_overlap']) {
    assert.ok(issues.some(issue=>issue.kind===kind && issue.message && issue.entities.length),kind);
  }
  assert.throws(()=>store.evaluateEdits({...input,edits:[]}),{code:'invalid_edit'});
  assert.throws(()=>store.evaluateEdits({...input,edits:[{type:'invented'}]}),{code:'unsupported_edit'});
  assert.throws(()=>store.evaluateEdits({...input,edits:[{type:'move_furniture',id:'a',pose:{extra:1}}]}),{code:'invalid_edit'});
  assert.equal(writes(),before);
  assert.throws(()=>store.applyEdits({...input,operationId:'invalid'}),error=>error.details.kind==='opening_bounds');
});

test('evaluating proposals runs the publication validator and surfaces its errors', t=>{
  const {store,writes} = fixture(t,{validateState:(state,parent,context)=>{
    if (state.design.instances.length) return {valid:false,errors:[context.kind]};
  }});
  const input = {...start(store),edits:[asset,place('a',1000)]};
  const before = writes();
  const {issues} = store.evaluateEdits(input);
  assert.equal(issues[0].kind,'validation_failed');
  assert.deepEqual(issues[0].details.errors,['project.revision_committed']);
  assert.equal(writes(),before);
  assert.throws(()=>store.applyEdits({...input,operationId:'blocked'}),{code:'validation_failed'});
});

test('source-backed input cannot be evaluated as a native model', t=>{
  const {store,writes} = fixture(t,{validateState:()=>true});
  const state = {...initial(),source:{}};
  assert.throws(()=>store.evaluateInitialState(state),{code:'source_build_required'});
  const input = {...start(store,state),edits:[asset]};
  const before = writes();
  assert.throws(()=>store.evaluateEdits(input),{code:'source_build_required'});
  assert.equal(writes(),before);
});

const constrainedLayout = [asset,place('one',1000),place('two',2600),{
  type:'set_constraint',constraint:{id:'gap',type:'minimum_clearance',instanceIds:['one','two'],
    minimumMm:800,priority:'required',source:'Walkway'},
}];

test('whole-state saves must explicitly clear constraints, but a historical revert can omit them', t=>{
  const {store} = fixture(t);
  const input = start(store);
  const {revisionId} = store.applyEdits({...input,operationId:'reserve',edits:constrainedLayout});
  const {state} = store.getRevision(revisionId);
  const next = {actor,branch:'main',expectedHeadRevisionId:revisionId};
  delete state.model.constraints;
  assert.throws(()=>store.commit({...next,state,operationId:'forgot'}),{code:'constraint_update_required'});
  state.model.constraints = [];
  const cleared = store.commit({...next,state,operationId:'clear'});
  assert.deepEqual(store.getRevision(cleared.revisionId).state.model.constraints,[]);
  const restored = store.revert({...next,operationId:'restore',expectedHeadRevisionId:cleared.revisionId,revisionId});
  const original = store.revert({...next,operationId:'undo',expectedHeadRevisionId:restored.revisionId,revisionId:input.baseRevisionId});
  assert.equal(store.getRevision(original.revisionId).state.model.constraints,undefined);
});

test('a source validator cannot authorize publishing native constraints', t=>{
  const {store} = fixture(t,{validateState:()=>true});
  const input = start(store,{...initial(),source:{}});
  assert.throws(()=>store.applyEdits({...input,operationId:'reserve',edits:constrainedLayout}),
    {code:'source_constraints_unsupported'});
  assert.equal(store.listBranches()[0].headRevisionId,input.baseRevisionId);
});

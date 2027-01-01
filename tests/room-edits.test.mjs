import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {roomEdit} from '../server/room-edits.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const actor={id:'owner'},roomId='reading',branch='main';
const pair={instanceIds:['oak','elm']};
const approach={type:'move_toward',id:'oak',targetId:'elm',distanceMm:200};

function fixture(t,configure=()=>{},options={}) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const store=createProjectStore({...nodeDesignStorage(db),projectId:'independent',...options});
  const {state}=setupArguments('unused',{roomId,levelId:'mezzanine'});
  state.viewer={};
  state.boards={};
  state.model.placementValidationVersion=1;
  state.catalog={assets:[{id:'bench',name:'Bench',widthMm:600,depthMm:400,heightMm:500,
    placementEnvelope:{support:'floor',minMm:[-300,-200,0],maxMm:[300,200,500]}}]};
  state.design.instances=['oak','elm'].map((id,i)=>({
    id,roomId,assetRevision:'bench',xMm:1000+i*2000,yMm:1200,zMm:0,yawDeg:0,
  }));
  configure(state);
  const {revisionId:baseRevisionId}=store.initializeProject({branch,actor,operationId:'seed',state});
  const input={branch,roomId,baseRevisionId,actions:[approach],clearances:[{...pair,minimumMm:1200}]};
  const writes=()=>db.prepare('SELECT total_changes() AS n').get().n;
  const head=()=>store.listBranches()[0].headRevisionId;
  const evaluate=(overrides={},who=actor)=>roomEdit(store,{...input,...overrides},who,false);
  const apply=(overrides={},who=actor)=>roomEdit(store,{...input,operationId:'save',...overrides},who,true);
  return {store,input,writes,head,evaluate,apply};
}

test('preview is read-only and a checked save publishes one revision at the exact inclusive gap', async t=>{
  const advances=[];
  const {store,input,writes,head,evaluate,apply}=fixture(t,undefined,{onBranchAdvance:event=>advances.push(event)});
  await Promise.resolve();
  advances.length=0;
  const before=writes();
  const preview=evaluate();
  assert.equal(writes(),before);
  assert.equal(preview.saved,false);
  assert.equal(preview.status,'pass');
  assert.deepEqual(preview.edits,[{type:'move_furniture',id:'oak',pose:{xMm:1200}}]);
  assert.deepEqual(preview.clearances,[{...pair,status:'measured',levelId:'mezzanine',
    minimumMm:1200,previousDistanceMm:1400,distanceMm:1200,met:true}]);
  const saved=apply();
  assert.deepEqual(saved,{...preview,saved:true,revisionId:head(),headRevisionId:head()});
  const revision=store.getRevision(saved.revisionId);
  assert.deepEqual(revision.parentRevisionIds,[input.baseRevisionId]);
  assert.deepEqual(revision.affectedObjectIds,['oak']);
  assert.equal(revision.state.design.instances[0].xMm,1200);
  assert.equal(revision.state.model.constraints,undefined);
  await Promise.resolve();
  assert.deepEqual(advances,[{projectId:store.projectId,branch,revisionId:saved.revisionId}]);
  const after=writes();
  assert.deepEqual(apply(),saved);
  assert.throws(()=>apply({clearances:[pair]}),{code:'operation_reused'});
  assert.throws(()=>apply({actions:[{type:'move_by',id:'oak',dxMm:200}]}),{code:'operation_reused'});
  assert.throws(()=>apply({},{id:'peer'}),{code:'operation_reused'});
  assert.throws(()=>apply({operationId:'stale'}),{code:'branch_conflict'});
  assert.throws(()=>evaluate(),{code:'branch_conflict'});
  await Promise.resolve();
  assert.equal(advances.length,1);
  assert.equal(writes(),after);
});

test('ordered diagonal moves and rotations use the latest local poses and coalesce into one edit per item',t=>{
  const {store,apply}=fixture(t,state=>{
    Object.assign(state.model.rooms[0],{originMm:[4000,0],yawDeg:90});
    Object.assign(state.design.instances[0],{xMm:800,yMm:1050});
    Object.assign(state.design.instances[1],{xMm:2400,yMm:2300});
  });
  const result=apply({actions:[
    {type:'move_by',id:'elm',dxMm:200,dyMm:100},
    {...approach,distanceMm:500},
    {type:'rotate_by',id:'oak',degrees:-90},
    {type:'rotate_by',id:'oak',degrees:15},
    {...approach,type:'move_away',distanceMm:100},
  ],clearances:[pair]});
  assert.equal(result.saved,true);
  assert.deepEqual(result.edits,[
    {type:'move_furniture',id:'elm',pose:{xMm:2600,yMm:2400}},
    {type:'move_furniture',id:'oak',pose:{xMm:1120,yMm:1290,yawDeg:-75}},
  ]);
  assert.deepEqual(result.affectedObjectIds,['elm','oak']);
  assert.equal(result.clearances[0].status,'measured');
  assert.equal(result.clearances[0].met,undefined);
  const {state}=store.getRevision(result.revisionId);
  assert.deepEqual(state.design.instances.map(({xMm,yMm,yawDeg})=>[xMm,yMm,yawDeg]),[[1120,1290,-75],[2600,2400,0]]);
});

test('relative actions round each axis and measure the rotated footprints of the final batch',t=>{
  const {evaluate,apply}=fixture(t);
  const diagonal=evaluate({actions:[{type:'move_by',id:'elm',dxMm:-1000,dyMm:1000},
    {...approach,id:'elm',targetId:'oak',distanceMm:100}],clearances:undefined});
  assert.deepEqual(diagonal.edits[0].pose,{xMm:1929,yMm:2129});
  const rotated=apply({actions:[
    {type:'move_by',id:'oak',dxMm:2000},
    {type:'move_by',id:'elm',dxMm:-2000},
    {type:'rotate_by',id:'elm',degrees:90},
    {...approach,targetId:'oak',id:'elm'},
  ]});
  assert.equal(rotated.saved,true);
  assert.equal(rotated.clearances[0].distanceMm,1300);
});

test('one missed minimum blocks the entire save and replays the unsaved evaluation',t=>{
  const {input,head,apply,writes}=fixture(t);
  const request={actions:[approach,{type:'move_by',id:'elm',dxMm:-100}],
    clearances:[{...pair,minimumMm:1100},{instanceIds:['elm','oak'],minimumMm:1101}]};
  const result=apply(request);
  assert.equal(result.saved,false);
  assert.equal(result.status,'blocked');
  assert.equal(result.revisionId,undefined);
  assert.deepEqual(result.clearances.map(({met,distanceMm})=>[met,distanceMm]),[[true,1100],[false,1100]]);
  assert.equal(result.issues[0].kind,'minimum_clearance');
  assert.equal(result.counts.issues,1);
  assert.equal(head(),input.baseRevisionId);
  const after=writes();
  assert.deepEqual(apply(request),result);
  assert.throws(()=>apply(),{code:'operation_reused'});
  assert.equal(writes(),after);
});

test('overlaps and unknown geometry stop saves, even with no explicit minimum',t=>{
  const {input,apply,head}=fixture(t);
  const overlap=apply({actions:[{...approach,distanceMm:1600}],clearances:[pair]});
  assert.equal(overlap.saved,false);
  assert.equal(overlap.status,'blocked');
  assert.ok(overlap.issues.some(issue=>issue.kind==='solid_overlap'));
  assert.equal(head(),input.baseRevisionId);
  const missing=fixture(t,state=>{
    delete state.model.placementValidationVersion;
    delete state.catalog.assets[0].placementEnvelope;
  });
  const unknown=missing.apply({clearances:[pair]});
  assert.equal(unknown.saved,false);
  assert.equal(unknown.status,'incomplete');
  assert.equal(unknown.clearances[0].status,'unknown');
  assert.equal(unknown.clearances[0].met,undefined);
  assert.equal(missing.head(),missing.input.baseRevisionId);
});

test('both preferred and required persistent constraints prevent saving',t=>{
  for (const priority of ['preferred','required']) {
    const {input,apply,head}=fixture(t,state=>{
      state.model.constraints=[{id:'space',type:'minimum_clearance',...pair,minimumMm:1300,priority,source:'Recorded'}];
    });
    const result=apply();
    assert.equal(result.saved,false);
    assert.equal(result.status,priority==='preferred'?'warning':'blocked');
    assert.equal(result.constraints[0].status,'fail');
    assert.equal(result.clearances[0].met,true);
    assert.equal(head(),input.baseRevisionId);
  }
});

test('protected branches, validators and source-backed models preserve their normal permissions',t=>{
  const guest={id:'guest'};
  const protectedStore=fixture(t,undefined,{mainOwner:actor.id});
  assert.equal(protectedStore.evaluate({},guest).status,'pass');
  assert.throws(()=>protectedStore.apply({},guest),{code:'protected_branch'});
  assert.equal(protectedStore.apply().saved,true);
  assert.throws(()=>protectedStore.apply({},guest),{code:'protected_branch'});
  const host=fixture(t,undefined,{validateState:(_state,parent)=>parent?{valid:false,errors:['locked']}:true});
  const denied=host.apply();
  assert.equal(denied.saved,false);
  assert.equal(denied.issues[0].kind,'validation_failed');
  assert.equal(host.head(),host.input.baseRevisionId);
  const source=fixture(t,state=>{state.source={};},{validateState:()=>true});
  assert.throws(()=>source.evaluate(),{code:'source_build_required'});
  assert.throws(()=>source.apply(),{code:'source_build_required'});
  const custom=fixture(t,undefined,{editTypes:{move_furniture:{apply(){return [];}}}});
  assert.equal(custom.store.applyRoomEdit,undefined);
});

test('invalid and out-of-room references fail without writing or reserving an operation ID',t=>{
  const {input,writes,apply,head}=fixture(t,state=>{
    state.model.rooms.push({id:'office',name:'Office',levelId:'mezzanine',originMm:[5000,0],
      polygonMm:[[5000,0],[9000,0],[9000,3000],[5000,3000]]});
    state.design.instances.push({...state.design.instances[0],id:'pine',roomId:'office'});
  });
  const before=writes();
  assert.throws(()=>apply({roomId:'unknown'}),{code:'room_not_found'});
  for (const overrides of [
    {actions:[]},{actions:Array(17).fill(approach)},{clearances:Array(17).fill(pair)},
    {actions:[{...approach,targetId:'oak'}]},{actions:[{...approach,id:'pine'}]},
    {actions:[{...approach,targetId:'pine'}]},{actions:[{...approach,distanceMm:2001}]},
    {actions:[{type:'move_by',id:'oak',dxMm:2000},approach]},
    {actions:[{type:'move_by',id:'elm',dxMm:-1999,dyMm:1},{...approach,distanceMm:1}]},
    {actions:[{type:'move_by',id:'oak',dxMm:0}]},{actions:[{type:'rotate_by',id:'oak',degrees:1.2}]},
    {clearances:[{instanceIds:['oak','pine']}]},{clearances:[{...pair,minimumMm:-1}]},
  ]) assert.throws(()=>apply(overrides),{code:'invalid_arguments'});
  assert.equal(writes(),before);
  const noop=apply({actions:[approach,{...approach,type:'move_away'}]});
  assert.equal(noop.saved,false);
  assert.equal(noop.status,'pass');
  assert.equal(head(),input.baseRevisionId);
});

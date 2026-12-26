import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeProjectState} from '../shared/project.mjs';
import {diffProjectStates, mergeProjectStates} from '../shared/project-merge.mjs';
import {applyProjectPatch} from '../shared/project-patch.mjs';
import {createBranchSession} from '../preview/branch-session.mjs';

function fixture() {
  const chair = (id,xMm) => ({id,xMm,yMm:500,zMm:0,yawDeg:0,roomId:'terrarium',assetRevision:'seat'});
  return normalizeProjectState({
    model:{schemaVersion:1,levels:[{id:'loft',name:'Loft',elevationMm:2500}],
      rooms:[{id:'terrarium',name:'Terrarium',levelId:'loft',polygonMm:[[0,0],[4500,0],[4500,2800],[0,2800]]}],
      walls:[],openings:[]},
    catalog:{assets:[{id:'seat',widthMm:400,depthMm:400}]},
    design:{schemaVersion:1,geometryRevision:'survey',instances:[chair('pine',1000),chair('ash',3000)]},
    boards:{},viewer:{}
  });
}

function firstTables(id) {
  const state = fixture();
  state.model.finishes = [{id,color:'#224466'}];
  state.model.meshes = [{id,roomId:'terrarium',assetRevision:'shade-'+id,editableParameters:[]}];
  state.model.calibrations = [{id,levelId:'loft',floorPlanId:'survey-'+id,matrix:[4500,0,0,0,2800,0]}];
  state.model.constraints = [{id,type:'minimum_clearance',instanceIds:['pine','ash'],minimumMm:600,
    priority:'preferred',source:'Layout notes'}];
  return normalizeProjectState(state);
}

test('independent first entries in omitted model tables merge by ID', () => {
  const base = fixture(), target = firstTables('one'), source = firstTables('two');
  const {candidate,conflicts} = mergeProjectStates(base,target,source);
  assert.deepEqual(conflicts,[]);
  for (const table of ['finishes','meshes','calibrations','constraints']) {
    assert.deepEqual(candidate.model[table],[...target.model[table],...source.model[table]]);
    assert.equal(Object.hasOwn(base.model,table),false);
  }
  assert.deepEqual(applyProjectPatch(target,diffProjectStates(target,candidate)),candidate);
});

test('first entries with the same ID and different values need an explicit resolution', () => {
  const base = fixture(), target = firstTables('oak/~1'), source = structuredClone(target);
  source.model.finishes[0].color = '#886644';
  const {conflicts} = mergeProjectStates(base,target,source);
  assert.deepEqual(conflicts.map(c => [c.kind,c.path]),[['add/add','/model/finishes/@oak~1~01']]);
  const resolved = mergeProjectStates(base,target,source,{[conflicts[0].id]:{choice:'source'}});
  assert.deepEqual(resolved,{candidate:source,conflicts:[]});
});

test('patches replay nested edits, removals and order changes both ways after JSON transport', () => {
  const a = {rows:[{id:'x',meta:{flag:true,count:2}},{id:'y',price:null},{id:'z'}],extra:null};
  const b = {rows:[{id:'z'},{id:'y',price:0},{id:'a/b~',notes:[]}],added:null};
  for (const [before,after] of [[a,b],[b,a]]) {
    const changes = JSON.parse(JSON.stringify(diffProjectStates(before,after)));
    assert.deepEqual(applyProjectPatch(before,changes),after);
  }
  const reorderedKeys = structuredClone(a);
  reorderedKeys.rows[0].meta = {count:2,flag:true};
  assert.deepEqual(applyProjectPatch(reorderedKeys,diffProjectStates(a,b)),b);
});

test('a stale field, deleted row or record order rejects the patch without modifying its input', () => {
  const before = {rows:[{id:'x',meta:{flag:true}},{id:'y',price:null},{id:'z'}]};
  const after = {rows:[{id:'z'},{id:'y',price:0}]};
  const changes = diffProjectStates(before,after);
  for (const edit of [rows => rows[1].price = 2, rows => rows[0].meta.flag = false, rows => rows.reverse()]) {
    const stale = structuredClone(before);
    edit(stale.rows);
    const original = structuredClone(stale);
    assert.throws(() => applyProjectPatch(stale,changes),/does not apply/);
    assert.deepEqual(stale,original);
  }
});

test('invalid patch presence cannot remove an unrelated row or write an absent value', () => {
  const state = {rows:[{id:'keep'}],note:null};
  for (const change of [
    {path:'/rows/@missing',present:{before:false,after:false}},
    {path:'/rows/@missing',present:{before:false}},
    {path:'/rows/@keep',before:{id:'keep'},present:{before:true,after:0}},
    {path:'/rows/$order',before:['keep'],after:['keep'],present:{before:true,after:false}},
    {path:'/note',present:{before:true,after:false}},
    {path:'/note',before:null,present:{before:true,after:true}},
    {path:'/new',after:undefined,present:{before:false,after:true}},
    {path:'/new',after:null,present:{before:false,after:'yes'}},
  ]) assert.throws(() => applyProjectPatch(state,[change]),/does not apply/);
  assert.deepEqual(state,{rows:[{id:'keep'}],note:null});
});

async function verifyRecovery(cachedState,changes,state) {
  const projectId = 'greenhouse', branch = 'main';
  const cached = {projectId,id:'previous',state:cachedState};
  const revision = {projectId,id:'next'};
  const session = createBranchSession({projectId,branch,editorId:'designer',baseUrl:'https://test.example/',WebSocket:null,
    storage:{getItem:key => key.endsWith(':snapshot') ? JSON.stringify({revision:cached,cursor:'c1'}) : null,setItem() {}},
    fetch:async url => {
      if (new URL(url).pathname.endsWith('/changes')) return Response.json({projectId,branch,nextCursor:'c2',
        changes:[{previousRevisionId:cached.id,revisionId:revision.id,patch:{revision,changes}}]});
      assert.equal(new URL(url).pathname,'/api/projects/greenhouse/revisions/next');
      return Response.json({...revision,state});
    },
  });
  await session.refresh();
  assert.deepEqual(session.state().revision,{...revision,state});
  session.stop();
}

test('stale and malformed patches cause the branch session to recover the exact revision', async () => {
  const state = {color:'green',note:'current'};
  await verifyRecovery({color:'red',note:'stale'},diffProjectStates({...state,color:'blue'},state),state);
  const rows = [{id:'keep'}];
  await verifyRecovery({rows},[{path:'/rows/@missing',present:{before:false,after:false}}],{rows,note:'current'});
});

test('the first assets in a typed catalog merge by ID without relaxing conflicts on unknown components', () => {
  for (const initial of [undefined, null, {}]) {
    const base=fixture();
    base.design.instances=[];
    if (initial===undefined) delete base.catalog;
    else base.catalog=initial;
    const add=id=>({...base,catalog:{assets:[{id,widthMm:550,depthMm:400}]}});
    const {candidate,conflicts}=mergeProjectStates(base,add('fern'),add('ivy'));
    assert.deepEqual(conflicts,[]);
    assert.deepEqual(candidate.catalog.assets.map(a=>a.id),['fern','ivy']);
    const other=mergeProjectStates(base,{...base,custom:[{id:'x'}]},{...base,custom:[{id:'y'}]});
    assert.equal(other.conflicts[0].path,'/custom');
  }
});

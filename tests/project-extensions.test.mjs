import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createProjectStore} from '../server/project-store.mjs';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {normalizeProjectState} from '../shared/project.mjs';

const namespace='studio.electrical', actor={id:'author'}, branch='main';
const definition={
  schemaVersion:1,dependsOn:['model'],
  validate(data,{model}) {return model.rooms.some(room=>room.id===data.room && room.name===data.label);},
};
const registry={[namespace]:definition};
const data={room:'potting',label:'Potting',items:[{id:'light'},{id:'light'}]};
const extension={schemaVersion:1,dependsOn:['model'],data};
const set={type:'set_extension',namespace,schemaVersion:1,data};
const remove={type:'remove_extension',namespace,schemaVersion:1};
const upgrade={type:'upgrade_extension',namespace,fromVersion:1};
const resize={type:'set_room_footprint',id:'potting',polygonMm:[[0,0],[4100,0],[4100,2000],[0,2000]]};
const asset={type:'add_catalog_asset',id:'desk-light',name:'Desk light',widthMm:180,depthMm:220,heightMm:420};
const state={
  model:{schemaVersion:1,levels:[{id:'deck',name:'Deck',elevationMm:1200}],
    rooms:[{id:'potting',levelId:'deck',name:'Potting',polygonMm:[[0,0],[3200,0],[3200,2100],[0,2100]]}],
    walls:[],openings:[]},
  design:{schemaVersion:1,geometryRevision:'survey',instances:[]},
  boards:{schemaVersion:1,floorPlans:[],pins:[],memberships:[],assets:[]},
  viewer:{schemaVersion:1,renderer:'turnkey-native'},
};
const initial={actor,branch,state,operationId:'initial'};
const failure=code=>({code});
function fixture(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const storage=nodeDesignStorage(db);
  const open=(projectExtensions,options={})=>createProjectStore({...storage,projectId:'orchard',projectExtensions,...options});
  const fork=open(registry);
  const {revisionId:root}=fork.initializeProject(initial);
  const write=(store,baseRevisionId,edits,head=branch)=>store.applyEdits({
    branch:head,baseRevisionId,actor,edits,operationId:crypto.randomUUID(),
  }).revisionId;
  return {fork,root,open,write};
}

test('extensions are optional, bounded UTF-8 JSON with opaque IDs and strict metadata',()=>{
  const withMap=extensions=>normalizeProjectState({...state,extensions});
  assert.deepEqual(normalizeProjectState(state),state);
  assert.deepEqual(withMap({[namespace]:extension}).extensions[namespace],extension);
  for (const map of [null,[],{plain:extension},{'foo.':extension},{'A.b':extension},
    {['a.'+'b'.repeat(127)]:extension},Object.fromEntries(Array.from({length:33},(_,i)=>['test.n'+i,extension])),
    ...[{extra:true},{schemaVersion:0},{schemaVersion:1.1},{schemaVersion:2**53},{dependsOn:undefined},
      {dependsOn:['model','model']},{dependsOn:['extensions']},{data:[]},{data:{large:'é'.repeat(140000)}}]
      .map(fields=>({[namespace]:JSON.parse(JSON.stringify({...extension,...fields}))})),
  ]) assert.throws(()=>withMap(map),failure('invalid_extension'));
  assert.throws(()=>withMap({[namespace]:{...extension,data:{value:Infinity}}}),failure('invalid_state'));
});

test('a main build reopens the same SQLite project without a handler and preserves unknown data',t=>{
  const {fork,root,open,write}=fixture(t);
  const original=write(fork,root,[set]), main=open();
  const before=main.getRevision(original);
  assert.deepEqual(before.state.extensions,{[namespace]:extension});
  const unrelated=write(main,original,[asset]);
  const {extensions,...legacy}=main.getRevision(unrelated).state;
  legacy.boards.notes='New board';
  const request={actor,branch,expectedHeadRevisionId:unrelated,state:legacy,operationId:'legacy'};
  main.validateCommitCandidate(request);
  const head=main.commit(request).revisionId;
  assert.equal(fork.getRevision(head).components.extensions,before.components.extensions);
  assert.equal(main.evaluateEdits({branch,baseRevisionId:head,edits:[resize]}).issues[0].kind,'extension_dependency_conflict');
  assert.throws(()=>write(main,head,[resize]),failure('extension_dependency_conflict'));
  assert.throws(()=>main.revert({actor,branch,operationId:'restore',revisionId:root,expectedHeadRevisionId:head}),failure('extension_dependency_conflict'));
  assert.throws(()=>write(main,head,[remove]),failure('unsupported_edit'));
  for (const map of [{},{[namespace]:{...extension,data:{}}}]) {
    const change={...request,state:{...legacy,extensions:map},expectedHeadRevisionId:head,operationId:'replace',edits:[remove]};
    assert.throws(()=>main.validateCommitCandidate(change),failure('extension_edit_required'));
    assert.throws(()=>fork.commit(change),failure('extension_edit_required'));
  }
  const edited=write(fork,head,[resize]);
  assert.deepEqual(main.getRevision(edited).state.extensions,extensions);
});

test('legacy component names survive import and old-client saves, new fields require registration',t=>{
  const {fork,root}=fixture(t);
  const older={...state,evidence:{survey:'archived'}};
  const saved={actor,branch,operationId:'extra',expectedHeadRevisionId:root,state:older};
  assert.throws(()=>fork.commit(saved),failure('unsupported_component'));
  const revision={actor:null,id:'prior',state:older,createdAt:'2025-01-01',completeness:'complete',parentRevisionIds:[]};
  fork.importHistory({actor,operationId:'archive',revisions:[revision],branches:[{name:'old',headRevisionId:'prior'}]});
  const legacy={...saved,branch:'old',expectedHeadRevisionId:'prior'};
  assert.throws(()=>fork.commit({...legacy,state:{...state,evidence:{}}}),failure('unsupported_component'));
  const id=fork.commit({...legacy,state}).revisionId;
  assert.deepEqual(fork.getRevision(id).state.evidence,older.evidence);
});

test('stale commands check the declared core and their own namespace but allow independent writes',t=>{
  const {fork,root,open,write}=fixture(t);
  write(fork,root,[set]);
  const stationery=open({...registry,'tools.notes':{schemaVersion:1,dependsOn:[],validate:()=>true}});
  const id=write(stationery,root,[{...set,namespace:'tools.notes',data:{text:'hello'}}]);
  assert.deepEqual(Object.keys(fork.getRevision(id).state.extensions),[namespace,'tools.notes']);
  assert.throws(()=>write(fork,root,[set]),failure('edit_conflict'));
  write(fork,id,[resize]);
  assert.throws(()=>write(fork,id,[remove]),failure('edit_conflict'));
});

test('an upgrade writes one validated revision and preserves old versions and receipts',t=>{
  const {fork,root,open,write}=fixture(t);
  const original=write(fork,root,[set]);
  const next={...definition,schemaVersion:3,migrations:{
    1:({room,label})=>({room,label,active:true}),
    2:(data,{model})=>({...data,count:model.rooms.length}),
  },validate:entry=>entry.active && entry.count===1};
  const upgraded=open({[namespace]:next});
  for (const edit of [set,{...set,schemaVersion:3},{...remove,schemaVersion:3},{...upgrade,fromVersion:2}])
    assert.throws(()=>write(upgraded,original,[edit]),failure('extension_version_conflict'));
  const request={actor,operationId:'migrate',branch,baseRevisionId:original,edits:[upgrade]};
  const receipt=upgraded.applyEdits(request);
  assert.deepEqual(upgraded.applyEdits(request),receipt);
  const rev=fork.getRevision(receipt.revisionId);
  assert.deepEqual(rev.parentRevisionIds,[original]);
  assert.deepEqual(rev.state.extensions[namespace],{schemaVersion:3,dependsOn:['model'],data:{room:'potting',label:'Potting',active:true,count:1}});
  assert.deepEqual(upgraded.getRevision(original).state.extensions[namespace],extension);
  assert.throws(()=>write(fork,rev.id,[set]),failure('extension_version_conflict'));
  assert.throws(()=>write(fork,rev.id,[upgrade]),failure('extension_version_conflict'));
  assert.throws(()=>write(fork,rev.id,[resize]),failure('extension_dependency_conflict'));
  assert.throws(()=>upgraded.revert({actor,operationId:'downgrade',branch,expectedHeadRevisionId:rev.id,revisionId:original}),failure('unsupported_extension'));
});

test('missing or faulty migrations and invalid payloads leave the head and core untouched',t=>{
  const {fork,root,open,write}=fixture(t);
  const id=write(fork,root,[set]);
  for (const [migrations,code] of [
    [{},'extension_migration_missing'],[{1:()=>null},'extension_migration_failed'],
    [{1:async()=>data},'extension_migration_failed'],[{1:()=>{throw Error('private');}},'extension_migration_failed'],
    [{1:()=>({room:'unknown'})},'extension_validation_failed'],
  ]) {
    const store=open({[namespace]:{...definition,schemaVersion:2,migrations}});
    assert.throws(()=>write(store,id,[asset,upgrade]),failure(code));
    assert.equal(store.listBranches()[0].headRevisionId,id);
  }
  const malicious=open({[namespace]:{...definition,validate(payload,core){
    payload.label='Changed';core.model.rooms.length=0;return !core.viewer;
  }}});
  const result=write(malicious,id,[asset]);
  assert.deepEqual(fork.getRevision(result).state.model,state.model);
  assert.deepEqual(fork.getRevision(result).state.extensions[namespace],extension);
  const incompatible=open({[namespace]:{...definition,dependsOn:[]}});
  assert.throws(()=>write(incompatible,result,[resize]),failure('extension_dependency_conflict'));
  assert.throws(()=>open(registry,{editTypes:{set_extension:{}}}),/projectExtensions/);
});

test('promote fork measurements to core and retire the namespace in one atomic edit batch',t=>{
  const {fork,root,open,write}=fixture(t);
  const id=write(fork,root,[{...set,data:{...data,light:asset}}]);
  const measured=fork.getRevision(id).state.extensions[namespace].data.light;
  assert.throws(()=>write(fork,id,[remove,{...measured,widthMm:-1}]));
  assert.equal(fork.listBranches()[0].headRevisionId,id);
  const promoted=write(fork,id,[measured,remove]);
  const main=open();
  assert.equal(main.getRevision(promoted).state.catalog.assets[0].widthMm,180);
  assert.equal(main.getRevision(promoted).state.extensions,undefined);
  assert.deepEqual(main.getRevision(id).state.extensions[namespace].data.light,asset);
});

test('merge publication checks registry and dependencies again after a change of application build',t=>{
  const {fork,root,open,write}=fixture(t);
  fork.createBranch({actor,operationId:'branch',name:'lighting',fromRevisionId:root});
  const source=write(fork,root,[set],'lighting');
  const main=open();
  const plan=(store,target)=>store.prepareMerge({actor,operationId:crypto.randomUUID(),sourceBranch:'lighting',targetBranch:branch,
    expectedSourceHeadRevisionId:source,expectedTargetHeadRevisionId:target});
  assert.equal(plan(main,root).validation.valid,true);
  const collision=open({[namespace]:{...definition,dependsOn:[]}});
  assert.equal(plan(collision,root).validation.errors[0].code,'unsupported_extension');
  const target=write(main,root,[resize]);
  assert.equal(plan(main,target).validation.errors[0].code,'unsupported_extension');
  const ready=plan(fork,target);
  assert.equal(ready.validation.valid,true);
  const publish={actor,operationId:'publish',summary:'Accept the lighting plan',planId:ready.id};
  assert.throws(()=>main.commitMerge(publish),failure('unsupported_extension'));
  assert.equal(main.listDecisions().length,0);
  const merged=fork.commitMerge(publish);
  assert.equal(main.getRevision(merged.revisionId).decisionId,merged.decisionId);
  assert.deepEqual(main.getRevision(merged.revisionId).state.extensions[namespace],extension);
});

test('room runners can propose core changes but cannot write extensions',t=>{
  const {fork,root}=fixture(t);
  const proposal={actor,operationId:'proposal',branch,expectedHeadRevisionId:root,jobId:'job',
    roomId:'potting',originEventId:'request',proposalBranch:'proposal/lighting',edits:[set]};
  assert.throws(()=>fork.createProposal(proposal),failure('unsupported_edit'));
  assert.equal(fork.listBranches().length,1);
});

test('registered references must validate against the final state of every batch',t=>{
  const {fork,root,write}=fixture(t);
  const original=write(fork,root,[set]);
  const renamed=fork.getRevision(original).state;
  renamed.model.rooms[0].name='Greenhouse';
  const commit={actor,branch,operationId:'rename',expectedHeadRevisionId:original,state:renamed};
  assert.throws(()=>fork.commit(commit),failure('extension_validation_failed'));
  const broken={...set,data:{...data,room:'unknown'}};
  assert.equal(fork.evaluateEdits({branch,baseRevisionId:original,edits:[broken]}).issues[0].kind,'extension_validation_failed');
  assert.throws(()=>write(fork,original,[broken]),failure('extension_validation_failed'));
  assert.equal(fork.listBranches()[0].headRevisionId,original);
});

test('a different schema using the same name and version cannot erase incompatible data',t=>{
  const {fork,root,open,write}=fixture(t);
  const original=write(fork,root,[set]);
  const collision=open({[namespace]:{...definition,validate:value=>value.kind==='different'}});
  for (const command of [remove,{...set,data:{kind:'different'}}])
    assert.throws(()=>write(collision,original,[command]),failure('extension_validation_failed'));
  assert.equal(fork.listBranches()[0].headRevisionId,original);
  assert.deepEqual(fork.getRevision(original).state.extensions[namespace],extension);
});

test('reordering declared dependencies does not change the saved representation',t=>{
  const {root,open,write}=fixture(t);
  const first=open({[namespace]:{...definition,dependsOn:['model','viewer']}});
  const id=write(first,root,[set]);
  const second=open({[namespace]:{...definition,dependsOn:['viewer','model']}});
  const saved=write(second,id,[{...set,data:{...data,area:21}}]);
  assert.deepEqual(first.getRevision(saved).state.extensions[namespace].dependsOn,['model','viewer']);
});

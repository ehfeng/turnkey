import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {roomEditContext} from '../server/room-edit-context.mjs';
import {createSourceWorkingCopies} from '../server/source-working-copies.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const actor={id:'owner'},scope={branch:'main',roomId:'den'};
const repository={id:'fennel',initialCommit:'a'.repeat(40)};
const move={type:'move_furniture',id:'oak',pose:{xMm:1200}};

function fixture(t,{source=false,measured=true}={}) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const storage=nodeDesignStorage(db);
  const store=createProjectStore({projectId:'marsh',mainOwner:actor.id,validateState:()=>true,...storage});
  const {state}=setupArguments('survey',{roomId:'den',levelId:'deck'});
  state.model.rooms.push({id:'wing',name:'Wing',levelId:'deck',originMm:[5000,0],
    polygonMm:[[5000,0],[9000,0],[9000,3000],[5000,3000]]});
  state.model.openings=[{id:'entry',kind:'door',wallId:'den-wall-0',widthMm:800,heightMm:2100,offsetMm:300,sillMm:0}];
  state.catalog={assets:[{id:'bench',name:'Bench',widthMm:600,depthMm:400,heightMm:500,notes:'omit-catalog'}]};
  if (measured) {
    state.catalog.assets[0].placementEnvelope={support:'floor',minMm:[-300,-200,0],maxMm:[300,200,500]};
    state.model.placementValidationVersion=1;
    if (!source) state.model.constraints=[{id:'space',instanceIds:['oak','elm'],priority:'required',type:'minimum_clearance',minimumMm:1000,source:'request'}];
  }
  state.design.instances=['oak','elm','other'].map((id,i)=>({id,roomId:i===2?'wing':'den',assetRevision:'bench',
    xMm:i===1?3000:1000,yMm:1200,zMm:0,yawDeg:0}));
  state.records={decisions:[{id:'wood',objectId:'oak',questionId:'finish',choice:'natural',status:'accepted'},
    {id:'paint',roomId:'wing',questionId:'color',choice:'omit-record',status:'accepted'}]};
  if (source) state.source={repositoryId:repository.id,commit:repository.initialCommit,build:{spatial:{opaque:'omit-source'}}};
  const {revisionId}=store.initializeProject({actor,operationId:'seed',branch:'main',state:{...state,boards:{},viewer:{}}});
  const sourceAuthoring=source && createSourceWorkingCopies({store,...storage,repository,build:()=>assert.fail('No builds on preload')});
  const defaults={actor,writer:actor,sourceAuthoring,names:new Set(['apply_project_edits'])};
  const read=(args={},options={})=>roomEditContext(store,{...scope,...args},{...defaults,...options});
  return {store,sourceAuthoring,revisionId,read,storage};
}

test('preload scopes inputs to the room, keeps exact poses and refreshes independent project decisions',async t=>{
  const {read,revisionId,store}=fixture(t);
  const context=await read();
  assert.equal(context.projectId,'marsh');
  assert.equal(context.revisionId,revisionId);
  assert.equal(context.canEdit,true);
  assert.equal(context.editPath,'typed');
  assert.equal(context.scope,'native');
  assert.equal(context.units,'millimeters');
  assert.equal(context.coordinates.furniture,'room-local');
  assert.deepEqual(context.room.originMm,[0,0]);
  assert.equal(context.selection,null);
  assert.deepEqual(context.furniture.map(i=>i.id),['oak','elm']);
  assert.deepEqual(context.furniture[0],{id:'oak',assetRevision:'bench',name:'Bench',xMm:1000,yMm:1200,zMm:0,
    yawDeg:0,widthMm:600,depthMm:400,heightMm:500,support:'floor',placementEnvelope:'measured'});
  assert.deepEqual(context.openings.map(o=>o.id),['entry']);
  assert.deepEqual(context.constraints.map(c=>[c.id,c.minimumMm]),[['space',1000]]);
  assert.deepEqual(context.recordedDecisions.map(d=>d.choice),['natural']);
  assert.deepEqual(context.relatedDecisions,[]);
  assert.doesNotMatch(JSON.stringify(context),/omit-|other/);
  const state=store.getRevision(revisionId).state;
  store.recordForkDecision({requestId:'one'},{actor,outcome:'declined',summary:'Changes in both rooms',
    choices:[{objectIds:['oak'],summary:'Keep oak'},{objectIds:['other'],summary:'Unrelated'}]},
    {roomIds:['den','wing'],objectIds:['oak','other']},[state]);
  const next=await read();
  assert.equal(next.revisionId,revisionId);
  const [decision]=next.relatedDecisions;
  assert.equal(decision.outcome,'declined');
  assert.equal(decision.partialChoices,true);
  assert.deepEqual(decision.choices.map(c=>c.summary),['Keep oak']);
  assert.equal(decision.actor,undefined);
  const wing=await read({roomId:'wing'});
  assert.deepEqual(wing.room.originMm,[5000,0]);
  assert.equal(wing.furniture[0].xMm,1000);
  assert.deepEqual(wing.constraints,[]);
});

test('pinned reads stay at that revision on retry, with current access and head checked separately',async t=>{
  const {read,revisionId,store}=fixture(t);
  assert.equal((await read({},{writer:undefined})).canEdit,false);
  assert.equal((await read({},{writer:{id:'collaborator'}})).canEdit,false);
  assert.equal((await read({},{names:new Set()})).editPath,'unavailable');
  const saved=store.applyEdits({branch:'main',actor,operationId:'save',baseRevisionId:revisionId,
    expectedHeadRevisionId:revisionId,edits:[move]});
  const past=await read({revisionId});
  assert.equal(past.revisionId,revisionId);
  assert.equal(past.stale,true);
  assert.equal(past.canEdit,false);
  assert.equal(past.headRevisionId,saved.revisionId);
  assert.equal(past.furniture[0].xMm,1000);
  const current=await read();
  assert.equal(current.revisionId,saved.revisionId);
  assert.equal(current.furniture[0].xMm,1200);
  assert.equal(current.stale,false);
  await assert.rejects(read({branch:'missing'}),{code:'not_found'});
  await assert.rejects(read({roomId:'missing'}),{code:'room_not_found'});
});

test('dimensions alone never imply clearance coverage and omitted decisions are explicit',async t=>{
  const {read,store}=fixture(t,{measured:false});
  for (let i=0;i<5;i++) store.recordForkDecision({requestId:'long-'+i},{actor,outcome:'accepted',summary:'a'.repeat(2000)},
    {roomIds:['den'],objectIds:[]},[]);
  const context=await read();
  assert.equal(context.furniture[0].widthMm,600);
  assert.equal(context.furniture[0].placementEnvelope,'unknown');
  assert.ok(context.unchecked.includes('walking_paths'));
  assert.equal(context.truncated,true);
  assert.ok(context.omitted.relatedDecisions>0);
  assert.equal(context.relatedDecisions.length+context.omitted.relatedDecisions,5);
});

test('source inputs stay separate from generated geometry and private drafts are owner- and version-bound',async t=>{
  const {read,sourceAuthoring,revisionId}=fixture(t,{source:true});
  const saved=await read();
  assert.equal(saved.editPath,'working_copy');
  assert.equal(saved.scope,'source_inputs');
  assert.equal(saved.furniture[0].placementEnvelope,'declared');
  assert.ok(saved.unchecked.includes('generated_geometry'));
  assert.doesNotMatch(JSON.stringify(saved),/omit-source/);
  assert.equal((await read({},{sourceAuthoring:null})).editPath,'unavailable');
  assert.equal((await read({},{geometryAssets:{sourceRepository:{id:'other'}}})).canEdit,false);
  const {workingCopyId}=await sourceAuthoring.open({branch:'main',fromRevisionId:revisionId,operationId:'open'},{actor});
  const first=await read({workingCopyId,draftVersion:0});
  assert.equal(first.workingCopyId,workingCopyId);
  assert.equal(first.draftVersion,0);
  const {draftVersion}=await sourceAuthoring.updateModel({workingCopyId,expectedDraftVersion:0,operationId:'change',
    selection:{draftVersion:1,instanceId:'oak',untrusted:'omit-selection'},edits:[move]},{actor});
  const args={workingCopyId,draftVersion};
  const draft=await read(args);
  assert.equal(draft.revisionId,revisionId);
  assert.equal(draft.furniture[0].xMm,1200);
  assert.equal((await read()).furniture[0].xMm,1000);
  assert.deepEqual(draft.selection,{instanceId:'oak'});
  assert.deepEqual(draft.validation,{draftVersion,status:'unknown'});
  await assert.rejects(read({...args,draftVersion:0}),{code:'draft_conflict'});
  await assert.rejects(read({...args,branch:'elsewhere'}),{code:'draft_conflict'});
  await assert.rejects(read({...args,revisionId:'elsewhere'}),{code:'draft_conflict'});
  await assert.rejects(read(args,{actor:{id:'other'}}),{code:'working_copy_not_found'});
  await assert.rejects(read({workingCopyId}),{code:'invalid_arguments'});
  await assert.rejects(read({draftVersion}),{code:'invalid_arguments'});
});

test('incomplete draft inputs never borrow the saved catalog, selection or pose',async t=>{
  const {read,sourceAuthoring,revisionId}=fixture(t,{source:true});
  const {workingCopyId}=await sourceAuthoring.open({branch:'main',fromRevisionId:revisionId,operationId:'open'},{actor});
  await sourceAuthoring.updateModel({workingCopyId,expectedDraftVersion:0,operationId:'move',
    selection:{draftVersion:1,instanceId:'oak'},edits:[move]},{actor});
  await sourceAuthoring.replaceInputs({workingCopyId,expectedDraftVersion:1,operationId:'catalog',
    components:{catalog:{assets:[]}}},{actor});
  const context=await read({workingCopyId,draftVersion:2});
  assert.equal(context.incomplete,true);
  assert.equal(context.selection,null);
  assert.equal(context.furniture[0].widthMm,null);
  assert.equal(context.furniture[0].placementEnvelope,'unknown');
  assert.equal(context.furniture[0].xMm,1200);
  await sourceAuthoring.replaceInputs({workingCopyId,expectedDraftVersion:2,operationId:'partial',
    components:{design:{schemaVersion:1,geometryRevision:'partial',instances:[{id:'oak',roomId:'den'}]}}},{actor});
  await assert.rejects(read({workingCopyId,draftVersion:3}),{code:'invalid_design'});
});

test('private preload reads one pinned version and only inherited base components without starting compute',async t=>{
  const {read,sourceAuthoring,revisionId,store,storage}=fixture(t,{source:true});
  const {workingCopyId}=await sourceAuthoring.open({branch:'main',fromRevisionId:revisionId,operationId:'open'},{actor});
  const {draftVersion}=await sourceAuthoring.updateModel({workingCopyId,expectedDraftVersion:0,operationId:'move',edits:[move]},{actor});
  const args={workingCopyId,draftVersion};
  // Start a new service so the earlier opening hint cannot mask a second prewarm.
  const hints=[];
  let builds=0;
  const resumed=createSourceWorkingCopies({store,...storage,repository,prewarm:()=>{},waitUntil:job=>hints.push(job),
    build:()=>{ builds++; return {status:'ready',outputId:'synthetic',viewerUrl:'/private/test'}; }});
  const baseReads=t.mock.method(store,'getRevision');
  const queries=t.mock.method(storage.sql,'exec');
  const context=await read(args,{sourceAuthoring:resumed});
  assert.deepEqual(baseReads.mock.calls.map(call=>call.arguments),[
    [revisionId,{kinds:['source','importProvenance','model','catalog','records']}],
  ]);
  assert.equal(queries.mock.calls.filter(call=>call.arguments[0].includes('FROM source_versions')).length,1);
  assert.equal(context.furniture[0].xMm,1200);
  assert.deepEqual(context.validation,{draftVersion,status:'unknown'});
  assert.equal(hints.length,0);
  assert.equal(builds,0);
  resumed.get({workingCopyId},{actor});
  assert.equal(hints.length,1);
  await Promise.all(hints);
  await resumed.review(args,{actor});
  const reviewed=await read(args,{sourceAuthoring:resumed});
  assert.deepEqual(reviewed.validation,{draftVersion,status:'passed'});
  assert.equal(builds,1);
});

test('custom source adapters retain the pinned per-input fallback and reject mixed versions',async t=>{
  const {read,sourceAuthoring,revisionId}=fixture(t,{source:true});
  const {workingCopyId}=await sourceAuthoring.open({branch:'main',fromRevisionId:revisionId,operationId:'open'},{actor});
  const args={workingCopyId,draftVersion:0};
  const {get,readInput}=sourceAuthoring;
  const adapter={get,readInput};
  assert.deepEqual(await read(args,{sourceAuthoring:adapter}),await read(args));
  await assert.rejects(read(args,{sourceAuthoring:adapter,actor:{id:'other'}}),{code:'working_copy_not_found'});
  adapter.readInput=(input,ctx)=>({...readInput(input,ctx),draftVersion:input.component==='catalog'?1:0});
  await assert.rejects(read(args,{sourceAuthoring:adapter}),{code:'draft_conflict'});
  adapter.readInput=readInput;
  adapter.get=(input,ctx)=>({...get(input,ctx),draftVersion:1});
  await assert.rejects(read(args,{sourceAuthoring:adapter}),{code:'draft_conflict'});
});

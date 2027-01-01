import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {roomEditConfirmation} from '../lib/room-agent-receipt.mjs';
import {preloadRoomEdit} from 'turnkey/room-edit-session';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectService} from '../server/project-api.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';
import {createProjectStore} from '../server/project-store.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const scope={projectId:'azure',branch:'main',roomId:'alcove'};
const actions=[
  {type:'move_by',id:'east',dxMm:100},
  {type:'move_toward',id:'west',targetId:'east',distanceMm:200},
  {type:'rotate_by',id:'west',degrees:90},
];
const gaps=[
  {instanceIds:['west','east'],minimumMm:1400},
  {instanceIds:['east','west']},
];

async function fixture(t,{writer=true,configure=()=>{}}={}){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const {projectId,branch,roomId}=scope;
  const {state}=setupArguments('unused',{roomId,levelId:'terrace'});
  state.model.placementValidationVersion=1;
  state.catalog={assets:[{id:'seat',name:'Oak seat',widthMm:600,depthMm:400,heightMm:500,
    placementEnvelope:{support:'floor',minMm:[-300,-200,0],maxMm:[300,200,500]}}]};
  state.design.instances=['west','east'].map((id,i)=>({
    id,roomId,assetRevision:'seat',xMm:1000+i*2000,yMm:1200,zMm:0,yawDeg:0,
  }));
  configure(state);
  const store=createProjectStore({projectId,...nodeDesignStorage(db)});
  const actor={id:'owner'};
  const {revisionId}=store.initializeProject({actor,branch,operationId:'init',state:{...state,boards:{},viewer:{}}});
  const service=createProjectService({store,authorize:(_,options)=>options.action==='read'||writer?{actor}:null});
  const calls=[];
  async function call(name,args){
    calls.push(name);
    const req=new Request('https://example.test/mcp',{method:'POST',
      headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({id:1,jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}})});
    const response=await (await handleProjectMcpRequest(req,service)).json();
    assert.equal(response.result?.isError,false,JSON.stringify(response.error));
    return response.result.structuredContent;
  }
  const room=await preloadRoomEdit(call,scope);
  async function run(save,input={actions,clearances:gaps}){
    input=structuredClone(save?{operationId:'save',...input}:input);
    return {input,save,context:room.context,result:await room[save?'apply':'evaluate'](input)};
  }
  return {run,calls,revisionId,head:()=>store.listBranches()[0].headRevisionId};
}

test('preview, exact-threshold save and repeated receipt use the same labeled gaps and persisted context',async t=>{
  const {run,calls,head,revisionId}=await fixture(t);
  const text=' The proposed gaps were Oak seat (west)–Oak seat (east) 1400 mm and Oak seat (east)–Oak seat (west) 1400 mm.';
  const preview=await run(false);
  assert.equal(roomEditConfirmation(preview),'Preview only. Nothing was saved.'+text);
  assert.equal(head(),revisionId);
  const saved=await run(true);
  assert.equal(saved.result.edits.length,2);
  assert.notEqual(head(),revisionId);
  assert.equal(saved.result.revisionId,head());
  const before=structuredClone(saved);
  assert.equal(roomEditConfirmation(saved),'Changes saved.'+text);
  assert.deepEqual(saved,before);
  assert.equal(roomEditConfirmation(await run(true)),'Changes saved.'+text);
  assert.deepEqual(calls,['get_room_edit_context','evaluate_room_edit','apply_room_edit','apply_room_edit']);
});

test('read-only previews need no operation ID, and a no-gap save needs no follow-up call',async t=>{
  const {run}=await fixture(t,{writer:false});
  const input={actions:[{type:'move_away',id:'east',targetId:'west',distanceMm:50}]};
  const preview=await run(false,input);
  assert.equal(preview.context.canEdit,false);
  assert.equal(roomEditConfirmation(preview),'Preview only. Nothing was saved.');
  const editable=await fixture(t);
  assert.equal(roomEditConfirmation(await editable.run(true,input)),'Changes saved.');
  assert.equal(editable.calls.length,2);
});

test('a minimum miss by one mm reports the failed measure and leaves the room unchanged',async t=>{
  const {run,head,revisionId}=await fixture(t);
  const packet=await run(true,{actions,clearances:[{...gaps[0],minimumMm:1401}]});
  assert.equal(roomEditConfirmation(packet),'Nothing was saved. The proposed gap was Oak seat (west)–Oak seat (east) 1400 mm (below the 1401 mm minimum).');
  assert.equal(head(),revisionId);
  for(const change of [r=>r.issues[0].kind='collision',r=>r.issues[0].minimumMm--,r=>r.clearances[0].met=true,
    r=>r.saved=true,r=>r.revisionId='unexpected',r=>r.displayMode='saved']){
    const bad=structuredClone(packet);
    change(bad.result);
    assert.equal(roomEditConfirmation(bad),null);
  }
});

test('an off-center measured envelope uses its actual bounds',async t=>{
  const {run}=await fixture(t,{configure:state=>{
    state.catalog.assets[0].placementEnvelope={support:'floor',minMm:[-200,-200,0],maxMm:[400,200,500]};
  }});
  const packet=await run(false,{actions,clearances:[gaps[1]]});
  assert.equal(roomEditConfirmation(packet),'Preview only. Nothing was saved. The proposed gap was Oak seat (east)–Oak seat (west) 1500 mm.');
});

test('unknown geometry, compound measurements, no-ops and unrelated issues require full handling',async t=>{
  const {run}=await fixture(t);
  const noop=await run(true,{actions:[{type:'move_by',id:'east',dxMm:10},{type:'move_by',id:'east',dxMm:-10}]});
  assert.equal(roomEditConfirmation(noop),null);
  const collision=await run(false,{actions:[{type:'move_by',id:'east',dxMm:-1900}]});
  assert.equal(collision.result.status,'blocked');
  assert.equal(roomEditConfirmation(collision),null);
  const compound=await fixture(t,{configure:state=>{
    const envelope=state.catalog.assets[0].placementEnvelope;
    envelope.solids=[{minMm:envelope.minMm,maxMm:envelope.maxMm}];
  }});
  assert.equal(roomEditConfirmation(await compound.run(false)),null);
  const unknown=await fixture(t,{configure:state=>{
    delete state.model.placementValidationVersion;
    delete state.catalog.assets[0].placementEnvelope;
  }});
  assert.equal(roomEditConfirmation(await unknown.run(false)),null);
});

test('suppress a confirmation on stale scope, drift, incomplete evidence or unexpected responses',async t=>{
  const {run}=await fixture(t);
  const packet=await run(true);
  for(const change of [
    p=>p.save=false,p=>delete p.input.operationId,p=>p.input.actions[0].dxMm++,
    p=>p.input.clearances.reverse(),p=>p.context.stale=true,p=>p.context.canEdit=false,
    p=>p.context.scope='source_inputs',p=>p.context.furniture[0].id='elsewhere',
    p=>p.result.projectId='other',p=>p.result.branch='elsewhere',p=>p.result.roomId='other',
    p=>p.result.baseRevisionId='other',p=>p.result.headRevisionId='other',p=>p.result.status='warning',
    p=>p.result.saved=false,p=>p.result.displayMode='preview',p=>p.result.warnings.push({}),
    p=>p.result.counts.issues++,p=>p.result.truncated=true,p=>p.result.units='cm',
    p=>p.result.edits[0].pose.xMm++,p=>p.result.affectedObjectIds.pop(),
    p=>p.result.clearances[0].distanceMm++,p=>p.result.clearances[0].status='unknown',
    p=>p.result.clearances[0].minimumMm--,p=>p.result.clearances[1].previousDistanceMm++,
    p=>p.result.clearances.reverse(),p=>p.result.clearances.pop(),p=>delete p.result.context,
    p=>p.result.context.headRevisionId='later',p=>p.result.context.stale=true,p=>p.result.context.incomplete=true,
    p=>p.result.context.canEdit=false,p=>p.result.context.furniture[0].yawDeg++,
    p=>p.result.context.relatedDecisions.push({id:'other'}),p=>p.result.contextUnavailable=true,
  ]){
    const copy=structuredClone(packet);
    change(copy);
    assert.equal(roomEditConfirmation(copy),null,String(change));
  }
  assert.equal(roomEditConfirmation({}),null);
});

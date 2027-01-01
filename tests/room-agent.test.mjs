import test from 'node:test';
import assert from 'node:assert/strict';
import {createRoomAgent} from '../lib/room-agent.mjs';
import {openFixture} from './benchmarks/room-agent/fixture.mjs';

const read='get_room_edit_context',preview='evaluate_room_edit',save='apply_room_edit';
const left='oak-bench',right='elm-bench';
const shift={do:[{move:left,dx:100,dy:0}],gaps:[]};
const write={mode:'save',operationId:'move-the-bench'};

// The editor observes the real branch head unless a test deliberately pins it.
// Only the transport boundary is intercepted. Commands go through MCP validation.
function fixture(t,intercept){
  const room=openFixture(':memory:');
  t.after(()=>room.db.close());
  const editor={actor:'owner',projectId:room.projectId,branch:'main',roomId:room.roomId,
    canEdit:true,live:true,accessVersion:'access-1',decisionVersion:'decisions-1'};
  const calls=[];
  const agent=createRoomAgent(async(name,args)=>{
    assert.equal(args.projectId,room.projectId);
    calls.push({name,args:structuredClone(args)});
    const response=await room.call(name,args);
    if(intercept)await intercept(name,response,editor);
    return response;
  },()=>({revisionId:room.head(),...editor}));
  return {agent,editor,room,calls,names:()=>calls.map(c=>c.name)};
}

test('coalesces trusted reads and omits empty clearance arrays from preview and save',async t=>{
  const {agent,room,calls,names}=fixture(t);
  const base=room.head();
  const [ready,turn]=await Promise.all([agent.preload(),agent.prepare({requiredGaps:[]})]);
  assert.equal(ready,true);
  assert.equal(await agent.preload(),true);
  assert.deepEqual(names(),[read]);
  assert.equal(turn.packet.mode,'preview');
  const sample=await turn.submit(shift);
  assert.equal(sample.result.displayMode,'preview');
  assert.match(sample.confirmation,/Preview/);
  assert.equal(room.head(),base);
  const commit=await agent.prepare(write);
  assert.ok(!JSON.stringify(commit.packet).includes(write.operationId));
  const pending=commit.submit(shift);
  await assert.rejects(commit.submit(shift),/already/);
  const receipt=await pending;
  assert.equal(receipt.result.saved,true);
  assert.equal(receipt.result.revisionId,room.head());
  assert.notEqual(room.head(),base);
  assert.match(receipt.confirmation,/saved/);
  assert.equal(room.state().design.instances.find(f=>f.id===left).xMm,1100);
  assert.deepEqual(names(),[read,preview,save]);
  assert.deepEqual(calls[1].args,{projectId:room.projectId,branch:'main',roomId:room.roomId,baseRevisionId:base,
    actions:[{type:'move_by',id:left,dxMm:100,dyMm:0}]});
  assert.deepEqual(calls[2].args,{...calls[1].args,operationId:write.operationId});
});

test('binds exact ordered gap checks and translates relative moves and signed rotations',async t=>{
  const {agent,calls,names,room}=fixture(t);
  const gaps=[{a:left,b:right,min:1300},{a:right,b:left}];
  const requiredGaps=[{instanceIds:[left,right],minimumMm:1300},{instanceIds:[right,left]}];
  const command={do:[{move:left,to:right,mm:200},{move:right,from:left,mm:50},{turn:left,deg:-90}],gaps};
  const turn=await agent.prepare({...write,requiredGaps});
  const expected=structuredClone(requiredGaps);
  requiredGaps[0].minimumMm=1;
  for(const bad of [[],gaps.slice(1),[...gaps].reverse(),[{...gaps[0],min:1},gaps[1]]])
    await assert.rejects(turn.submit({...command,gaps:bad}),/gap checks/);
  assert.deepEqual(names(),[read]);
  const receipt=await turn.submit(command);
  assert.equal(receipt.result.saved,true);
  assert.deepEqual(calls[1].args.clearances,expected);
  assert.deepEqual(calls[1].args.actions,[
    {type:'move_toward',id:left,targetId:right,distanceMm:200},
    {type:'move_away',id:right,targetId:left,distanceMm:50},
    {type:'rotate_by',id:left,degrees:-90},
  ]);
  assert.deepEqual(room.state().design.instances.map(f=>[f.id,f.xMm,f.yawDeg]),[[left,1200,-90],[right,3050,0]]);
});

test('rejects unsupported, ambiguous and out-of-room commands locally and consumes a question once',async t=>{
  const {agent,names}=fixture(t);
  const turn=await agent.prepare(write);
  const pair={a:left,b:right};
  const invalidActions=[
    {move:left,dx:0,dy:0},{move:left,dx:2.5,dy:1},{move:left,dx:1},{turn:right,deg:0},
    {turn:right,deg:'90'},{turn:'missing',deg:90},{turn:left,deg:1e10},{move:left,to:right,from:right,mm:1},
    {move:left,to:'missing',mm:5},{move:left,from:left,mm:1},{move:left,to:right,mm:-1},
    {move:left,to:right,mm:2000},{move:left,dx:1,dy:2,operationId:'other'},{remove:left},null,
  ];
  for(const command of [
    null,'move the bench',{}, {ask:' '},{ask:'x'.repeat(1001)},{ask:'Which?',...shift},
    {...shift,mode:'save'},{...shift,operationId:'wrong'},{...shift,roomId:'another'},{do:shift.do},
    {...shift,do:[]},{...shift,do:Array(17).fill(shift.do[0])},{...shift,gaps:Array(17).fill(pair)},
    {...shift,do:[...shift.do,{move:left,to:right,mm:1900}]},
    ...invalidActions.map(action=>({...shift,do:[action]})),
    ...[{a:left,b:left},{a:left,b:'missing'},{...pair,min:-1},{...pair,min:0.1},{...pair,extra:true}]
      .map(gap=>({...shift,gaps:[gap]})),
  ])await assert.rejects(turn.submit(command),JSON.stringify(command));
  assert.deepEqual(await turn.submit({ask:' Which bench? '}),{question:'Which bench?'});
  await assert.rejects(turn.submit(shift),/already/);
  assert.deepEqual(names(),[read]);
});

test('requires host write intent and complete authorization before a dispatch',async t=>{
  const {agent,editor,names}=fixture(t,(name,result)=>{
    if(name===read)result.canEdit=false;
    if(name===preview)result.context.canEdit=false;
  });
  for(const options of [{mode:'apply'},{mode:'save'},{...write,operationId:' '},{operationId:'preview'}])
    await assert.rejects(agent.prepare(options));
  editor.canEdit=false;
  await assert.rejects(agent.prepare(write));
  const accessVersion=editor.accessVersion;
  editor.accessVersion={token:'mutable'};
  await assert.rejects(agent.prepare());
  editor.accessVersion=accessVersion;
  assert.deepEqual(names(),[]);
  const turn=await agent.prepare();
  assert.equal(turn.packet.context.canEdit,false);
  assert.match((await turn.submit(shift)).confirmation,/Preview/);
  editor.actor='';
  await assert.rejects(agent.prepare());
  assert.deepEqual(names(),[read,preview]);
});

test('every scope, version, permission or selection change invalidates prepared turns and cached reads',async t=>{
  const {agent,editor,calls,names}=fixture(t);
  for(const [key,value] of Object.entries({actor:'guest',projectId:'other',branch:'side',roomId:'den',
    revisionId:'older',canEdit:false,live:false,instanceId:left,accessVersion:'access-2',decisionVersion:'decisions-2'})){
    const before=calls.length,turn=await agent.prepare(write);
    assert.equal(calls.length,before+1,key);
    const saved=editor[key];
    editor[key]=value;
    await assert.rejects(turn.submit(shift),/changed/);
    if(saved===undefined)delete editor[key];
    else editor[key]=saved;
  }
  editor.instanceId=left;
  const selected=await agent.prepare(write);
  assert.deepEqual(selected.packet.context.selection,{instanceId:left});
  agent.clear();
  await assert.rejects(selected.submit(shift),/changed/);
  editor.instanceId='missing';
  await assert.rejects(agent.prepare(),/outside/);
  assert.ok(names().every(name=>name===read));
});

test('restoring a previous selection does not reactivate its pending save',async t=>{
  const {agent,editor,names}=fixture(t);
  const turn=await agent.prepare(write);
  editor.instanceId=right;
  await agent.prepare();
  delete editor.instanceId;
  await agent.preload();
  await assert.rejects(turn.submit(shift),/changed/);
  assert.deepEqual(names(),[read,read,read]);
});

test('give extra origin guidance only for shapes that may be off-center',async t=>{
  const {agent}=fixture(t,(name,packet)=>{
    if(name===read)packet.furniture[0].bounds={minMm:[0,-200,0],maxMm:[600,200,500]};
  });
  assert.match((await agent.prepare()).packet.instructions,/current instance origins/);
});

test('without live version signals, re-read both at preparation and before use',async t=>{
  const {agent,editor,names}=fixture(t);
  for(const override of [{live:false},{accessVersion:null},{decisionVersion:null}]){
    const original={...editor};
    Object.assign(editor,override);
    const start=names().length;
    assert.equal(await agent.preload(),false);
    const turn=await agent.prepare();
    assert.deepEqual(names().slice(start),[read]);
    assert.equal((await turn.submit(shift)).result.displayMode,'preview');
    assert.deepEqual(names().slice(start),[read,read,preview]);
    Object.assign(editor,original);
  }
});

test('a changed decision on a second read prevents writing against an unchanged revision',async t=>{
  let reads=0;
  const {agent,editor,names}=fixture(t,(name,result)=>{
    if(name===read&&++reads===2)result.relatedDecisions.push({id:'later',summary:'Keep the bench in place.'});
  });
  editor.live=false;
  const turn=await agent.prepare(write);
  await assert.rejects(turn.submit(shift),/facts changed/);
  await assert.rejects(turn.submit(shift),/already/);
  assert.deepEqual(names(),[read,read]);
});

test('re-reading before a save cannot change the proposal after validation',async t=>{
  const {agent,editor,room,names}=fixture(t);
  editor.live=false;
  const command=structuredClone(shift);
  const turn=await agent.prepare(write);
  const pending=turn.submit(command);
  command.do[0].dx=700;
  command.do[0].move=right;
  assert.equal((await pending).result.saved,true);
  assert.deepEqual(room.state().design.instances.map(f=>f.xMm),[1100,3000]);
  assert.deepEqual(names(),[read,read,save]);
});

test('caller mutations to an earlier prompt or result cannot change the cached room or enable a partial prompt',async t=>{
  const {agent,names}=fixture(t);
  const turn=await agent.prepare();
  const expected=structuredClone(turn.packet);
  const {result}=await turn.submit(shift);
  result.context.relatedDecisions.push({id:'forged'});
  turn.packet.context.room.id='elsewhere';
  const fresh=await agent.prepare({previous:turn});
  assert.deepEqual(fresh.packet,expected);
  assert.deepEqual(names(),[read,preview]);
});

test('failed or inconsistent reads never become a cached room',async t=>{
  const changes=[
    ()=>{throw Error('offline');},c=>c.roomId='other',c=>c.revisionId='old',c=>c.canEdit=false,
    c=>c.stale=true,c=>c.truncated=true,c=>c.scope='source_inputs',c=>c.furniture[0].placementEnvelope='unknown',
  ];
  const {agent,names}=fixture(t,(name,result)=>changes.shift()?.(result));
  const expected=changes.length+1;
  for(let i=1;i<expected;i++)await assert.rejects(agent.preload());
  assert.equal(await agent.preload(),true);
  await agent.prepare();
  assert.deepEqual(names(),Array(expected).fill(read));
});

test('drop a late preload after clearing a session',async t=>{
  const {agent,names}=fixture(t);
  const pending=agent.preload();
  agent.clear();
  await assert.rejects(pending,/changed/);
  await agent.prepare();
  assert.deepEqual(names(),[read,read]);
});

test('a late successful write is withheld from a different actor without retrying',async t=>{
  const {agent,names,room}=fixture(t,(name,result,editor)=>{
    if(name===save)editor.actor='another-user';
  });
  const turn=await agent.prepare(write);
  await assert.rejects(turn.submit(shift),/changed/);
  assert.equal(room.revision().operationId,write.operationId);
  await assert.rejects(turn.submit(shift),/already/);
  await agent.prepare();
  assert.deepEqual(names(),[read,save,read]);
});

test('malformed or lost save replies evict the cached base even when the editor has not observed the new head',async t=>{
  for(const corrupt of [r=>r.branch='other',r=>delete r.saved,()=>{throw Error('disconnected');}]){
    const {agent,editor,room,names}=fixture(t,(name,result)=>{if(name===save)corrupt(result);});
    editor.revisionId=room.head();
    const turn=await agent.prepare(write);
    await assert.rejects(turn.submit(shift));
    assert.notEqual(room.head(),editor.revisionId);
    await assert.rejects(agent.prepare());
    assert.deepEqual(names(),[read,save,read]);
  }
});

test('a superseded save keeps the stale warning but cannot seed an abbreviated follow-up',async t=>{
  const {agent,editor,room,names}=fixture(t);
  editor.revisionId=room.head();
  const turn=await agent.prepare(write);
  const args={branch:'main',roomId:room.roomId,baseRevisionId:room.head(),operationId:write.operationId,
    actions:[{type:'move_by',id:left,dxMm:100,dyMm:0}]};
  const original=await room.call(save,args);
  await room.call(save,{...args,baseRevisionId:room.head(),operationId:'later-edit'});
  const latest=room.head();
  const {result,confirmation}=await turn.submit(shift);
  assert.equal(confirmation,null);
  assert.equal(result.revisionId,original.revisionId);
  assert.equal(result.context.stale,true);
  assert.equal(result.context.headRevisionId,latest);
  assert.notEqual(latest,original.revisionId);
  assert.equal(room.head(),latest);
  delete editor.revisionId;
  const fresh=await agent.prepare({previous:turn});
  assert.ok(fresh.packet.context);
  assert.deepEqual(names(),[read,save,read]);
});

test('preserve a saved receipt but suppress a mismatched refreshed context and force a new read',async t=>{
  const {agent,room,names}=fixture(t,(name,result)=>{
    if(name===save)result.context.projectId='another-project';
  });
  const turn=await agent.prepare(write);
  const {result,confirmation}=await turn.submit(shift);
  assert.equal(result.saved,true);
  assert.equal(result.revisionId,room.head());
  assert.equal(result.context,undefined);
  assert.equal(result.contextUnavailable,true);
  assert.equal(confirmation,null);
  const fresh=await agent.prepare({previous:turn});
  assert.ok(fresh.packet.context);
  assert.deepEqual(names(),[read,save,read]);
});

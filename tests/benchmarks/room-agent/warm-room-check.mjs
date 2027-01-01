import assert from 'node:assert/strict';
import test from 'node:test';
import {openFixture} from './fixture.mjs';
import {inputCases} from './input-cases.mjs';
import {createWarmRoom} from './warm-room.mjs';
import {sequence} from './warm-study.mjs';

const change={operationId:'move',actions:[{type:'move_toward',id:'oak-bench',targetId:'elm-bench',distanceMm:100}],
  clearances:[{instanceIds:['oak-bench','elm-bench'],minimumMm:900}]};

function fixture(t,transform=x=>x){
  const env=openFixture(':memory:');
  t.after(()=>env.db.close());
  const view={actor:'owner',projectId:env.projectId,branch:'main',roomIds:[env.roomId],
    canEdit:true,live:true,accessVersion:'a1',decisionVersion:'d1'};
  const calls=[];
  const client=createWarmRoom(async(name,args)=>{
    calls.push(name);
    return transform(await env.call(name,args),name);
  },()=>({...view,revisionId:env.head()}));
  return {view,calls,client,env};
}

test('one verified selection, one context read for three turns including a checked save',async()=>{
  for(const key of Object.keys(inputCases)){
    for(const [mode,reads] of [['cold',3],['warm',1],['unversioned',6]])
      assert.deepEqual(await sequence(key,mode),{scenario:key,mode,reads,calls:reads+3});
  }
});

test('coalesce pending reads, isolate caller mutation and refresh on independent version changes',async t=>{
  const {client,calls,view,env}=fixture(t);
  const [a,b]=await Promise.all([client.open(),client.open(),client.warm()]);
  a.context.furniture.length=0;
  assert.equal(b.context.furniture.length,2);
  assert.equal((await client.open()).context.furniture.length,2);
  assert.equal(calls.length,1);
  const initial=env.head();
  for(const field of ['decisionVersion','accessVersion','actor']){
    const room=await client.open();
    view[field]+='2';
    await assert.rejects(room.apply(change),/Refresh/);
    await client.open();
  }
  assert.equal(calls.length,4);
  assert.equal(env.head(),initial);
});

test('ignore a late preload and reject ambiguous, wrong-scope or revoked sessions',async t=>{
  const {client,calls,view,env}=fixture(t);
  const late=client.warm();
  view.roomIds=[env.roomId,'elsewhere'];
  await assert.rejects(late,/one authorized/);
  await assert.rejects(client.open(),/one authorized/);
  assert.equal(calls.length,1);
  view.roomIds=[env.roomId];
  const room=await client.open();
  view.branch='other';
  await assert.rejects(room.apply(change),/Refresh/);
  view.canEdit=false;
  await assert.rejects(room.apply(change),/one authorized/);
  assert.equal(calls.length,2);
});

test('another writer invalidates an old command and open reads the new poses',async t=>{
  const {client,env,calls}=fixture(t);
  const old=await client.open();
  await env.call('apply_room_edit',{...change,branch:'main',roomId:env.roomId,baseRevisionId:env.head()});
  await assert.rejects(old.apply(change),/Refresh/);
  assert.equal((await client.open()).context.furniture[0].xMm,1100);
  assert.equal(calls.length,2);
});

test('missing freshness evidence rechecks facts at use and drift stops the write',async t=>{
  let changed=false;
  const {view,calls,client}=fixture(t,row=>changed?{...row,relatedDecisions:[{id:'d',summary:'Hold'}]}:row);
  delete view.decisionVersion;
  assert.equal(await client.warm(),false);
  const room=await client.open();
  changed=true;
  await assert.rejects(room.apply(change),/Refresh/);
  assert.deepEqual(calls,['get_room_edit_context','get_room_edit_context']);
});

test('do not retain incomplete or private inputs or a mismatched saved packet',async t=>{
  for(const patch of [{canEdit:false},{stale:true},{scope:'source_inputs'},{truncated:true},{incomplete:true},{roomId:'elsewhere'}]){
    const {client}=fixture(t,row=>({...row,...patch}));
    await assert.rejects(client.open(),/Incomplete|does not match/);
  }
  const {client,calls,env}=fixture(t,(row,name)=>name==='apply_room_edit'?
    {...row,context:{...row.context,branch:'other'}}:row);
  const saved=await (await client.open()).apply(change);
  assert.equal(saved.revisionId,env.head());
  assert.equal(saved.context,undefined);
  assert.equal((await client.open()).context.branch,'main');
  assert.equal(calls.length,3);
});

test('a late room read or preview cannot cross a change of user, room or permissions',async t=>{
  for(const [tool,patch] of [['get_room_edit_context',{actor:'other'}],
    ...[{actor:'other'},{roomIds:['other']},{canEdit:false},{decisionVersion:'d2'},{accessVersion:'a2'}]
      .map(p=>['evaluate_room_edit',p])]){
    const {client,view,env}=fixture(t,(row,name)=>{
      if(name===tool)Object.assign(view,patch);
      return row;
    });
    const initial=env.head();
    await assert.rejects(async()=> (await client.open()).evaluate(change),/Refresh|one authorized/);
    assert.equal(env.head(),initial);
  }
});

test('a save arriving after account switch stays private and recoverable by its original operation ID',async t=>{
  const {client,view,env,calls}=fixture(t,(row,name)=>{
    if(name==='apply_room_edit')view.actor='other';
    return row;
  });
  const session=await client.open();
  await assert.rejects(session.apply(change),/Refresh/);
  const committed=env.head();
  assert.notEqual(committed,session.context.revisionId);
  await client.open();
  assert.equal(calls.at(-1),'get_room_edit_context');
  view.actor='owner';
  const recovered=await env.call('get_operation_receipt',{operationId:change.operationId});
  assert.equal(recovered.saved,true);
  assert.equal(recovered.revisionId,committed);
  assert.equal(calls.filter(x=>x==='apply_room_edit').length,1);
});

test('matching save advances the head without a second read, unrelated advancement suppresses delivery',async t=>{
  for(const drift of [false,true]){
    const {client,env,calls}=fixture(t,async(row,name)=>{
      if(drift&&name==='apply_room_edit')await env.call('apply_room_edit',{...change,operationId:'later',
        roomId:env.roomId,branch:'main',baseRevisionId:row.revisionId});
      return row;
    });
    const pending=(await client.open()).apply(change);
    if(drift)await assert.rejects(pending,/Refresh/);
    else assert.equal((await pending).revisionId,env.head());
    assert.equal((await client.open()).context.revisionId,env.head());
    assert.equal(calls.length,drift?3:2);
  }
});

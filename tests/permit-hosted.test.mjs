import assert from 'node:assert/strict';
import test from 'node:test';
import {connectRpc, homeApp} from './fixtures/home-app.mjs';

const group = {jurisdiction:'us-wa-example-county',permitType:'residential-alteration',pathway:'standard'};
const caseId = 'alcove-permit';
const intake = {caseId,permit:group,expectedVersion:0,operationId:'accept',event:{
  kind:'intake_accepted',occurredOn:'2024-01-01',source:'agency',note:'Private inspector note',
}};
const report = (day,kind='approved') => ({caseId,expectedVersion:1,operationId:'update',
  event:{kind,occurredOn:'2024-01-'+String(day).padStart(2,'0'),source:'contractor'}});
const optIn = {enabled:true,expectedVersion:0,operationId:'opt-in'};
const optOut = {enabled:false,expectedVersion:1,operationId:'opt-out'};
const names = ['get_permit_history','record_permit_event','estimate_duration','get_work_history_sharing','set_work_history_sharing'];

async function call(rpc,projectId,name,args={},error) {
  const response=await rpc('tools/call',{name,arguments:{projectId,...args}});
  const {result}=await response.json();
  assert.equal(response.status,200,name);
  assert.equal(result.isError,Boolean(error),result.content[0].text);
  if (error) assert.equal(result.structuredContent.error.code,error);
  return result.structuredContent;
}

async function fixture(t) {
  const app=homeApp(t);
  const {directory,env,login,request,storage}=app;
  async function home(subject) {
    const cookie=await login(subject);
    const {id}= (await directory.changeHome(subject,'create',{name:'Courtyard',slug:subject,requestId:subject})).project;
    const rpc=await connectRpc(request,cookie);
    return {id,cookie,rpc,invoke:(...args)=>call(rpc,id,...args)};
  }
  async function deliver(id) {
    await storage(id).deleteAlarm();
    await env.PROJECTS.get(env.PROJECTS.idFromName(id)).alarm();
  }
  return {...app,home,deliver};
}

test('account and project MCP expose authenticated permit history with opt-in sharing',async t=>{
  const {home,request,storage}=await fixture(t);
  const {cookie,id,rpc,invoke}=await home('courtyard');
  const scoped=await connectRpc(request,cookie,'/api/projects/'+id+'/mcp','turnkey:read');
  for (const client of [rpc,scoped]) {
    const {tools}=(await (await client('tools/list',{})).json()).result;
    for (const name of names) {
      const tool=tools.find(t=>t.name===name);
      assert.ok(tool,name);
      assert.deepEqual(tool.securitySchemes[0].scopes, name.startsWith('get_') || name==='estimate_duration' ?
        ['turnkey:read'] : ['turnkey:read','turnkey:write']);
    }
    const doc=await call(client,id,'get_model_documentation',{topic:'work_history'});
    assert.match(doc.text,/first .*response|first corrections/);
  }
  assert.deepEqual(await invoke('get_work_history_sharing'),{enabled:false,version:0,canManage:true});
  assert.deepEqual(await call(scoped,id,'get_work_history_sharing'),{enabled:false,version:0,canManage:false});
  for (const [name,args] of [['record_permit_event',intake],['set_work_history_sharing',optIn]]) {
    const response=await scoped('tools/call',{name,arguments:{projectId:id,...args}});
    assert.equal(response.status,403);
  }
  await invoke('record_permit_event',intake);
  assert.equal((await call(scoped,id,'get_permit_history',{caseId})).events[0].note,intake.event.note);
  assert.equal(await storage(id).getAlarm(),null);
  assert.equal((await call(scoped,id,'estimate_duration',group)).status,'insufficient_data');
  await invoke('estimate_duration',{...group,jurisdiction:'private street'},'invalid_arguments');
  await invoke('set_work_history_sharing',{...optIn,subject:'another'},'invalid_arguments');
});

test('confirmed first responses reach other projects as aggregates and opt-out removes them immediately',async t=>{
  const {home,deliver,directoryStorage}=await fixture(t);
  const reader=await home('reader');
  const estimate=(elapsedDays=0)=>reader.invoke('estimate_duration',{...group,elapsedDays});
  const homes=[];
  for (const [index,slug] of ['alder','birch','cedar','dogwood','elm','fir'].entries()) {
    const h=await home(slug);
    homes.push(h);
    await h.invoke('record_permit_event',intake);
    await h.invoke('record_permit_event',report(6+index,index===5?'still_waiting':'corrections_requested'));
    await h.invoke('set_work_history_sharing',optIn);
    if (index===4) assert.equal((await estimate()).status,'insufficient_data');
    await deliver(h.id);
  }
  const stats=await estimate();
  assert.equal(stats.sampleCount,6);
  assert.equal(stats.completed,5);
  assert.equal(stats.pending,1);
  assert.deepEqual(stats.remainingDays,{p10:5,p50:7,p90:null});
  assert.deepEqual((await estimate(4)).remainingDays,{p10:1,p50:3,p90:null});
  assert.equal((await estimate(5)).status,'insufficient_data');
  assert.deepEqual(await reader.invoke('get_permit_history'),{cases:[]});
  await reader.invoke('record_permit_event',intake);
  await reader.invoke('record_permit_event',report(5,'still_waiting'));
  assert.deepEqual(await reader.invoke('estimate_duration',{caseId}),await estimate(4));
  const rows=[...directoryStorage.sql.exec('SELECT * FROM work_history')];
  assert.equal(rows.length,6);
  const payload=JSON.stringify(rows);
  for (const value of [caseId,'2024-01-01',intake.event.note,'alder',...homes.map(h=>h.id)]) assert.ok(!payload.includes(value));
  const h=homes[0];
  const {events}=await h.invoke('get_permit_history',{caseId});
  await h.invoke('record_permit_event',{...report(15),expectedVersion:2,operationId:'fix',
    event:{...report(15,'corrections_requested').event,corrects:events[1].id}});
  await deliver(h.id);
  assert.equal((await estimate()).remainingDays.p50,8);
  await h.invoke('set_work_history_sharing',optOut);
  assert.equal((await estimate()).status,'insufficient_data');
  await h.invoke('set_work_history_sharing',optIn);
  assert.deepEqual(await h.invoke('get_work_history_sharing'),{enabled:false,version:2,canManage:true});
  assert.equal((await estimate()).status,'insufficient_data');
});

test('outbox survives a restart and lost acknowledgement, then rejects a delayed publication after revocation',async t=>{
  const {home,storage,deliver,directory,directoryStorage,restart}=await fixture(t);
  const {id,invoke}=await home('fern');
  const count=()=>[...directoryStorage.sql.exec('SELECT * FROM work_history')].length;
  const send=directory.workHistory.bind(directory);
  let lost=true, delayed;
  t.mock.method(directory,'workHistory',(home,action,input)=>{
    if (action==='publish' && lost) {
      lost=false;
      send(home,action,input);
      throw Error('response lost');
    }
    if (action==='publish') delayed=input;
    return send(home,action,input);
  });
  await invoke('set_work_history_sharing',optIn);
  await invoke('record_permit_event',intake);
  assert.ok(await storage(id).getAlarm());
  await deliver(id);
  assert.equal(count(),1);
  assert.ok(await storage(id).getAlarm());
  restart(id);
  await deliver(id);
  assert.equal(await storage(id).getAlarm(),null);
  assert.equal(count(),1);
  await invoke('record_permit_event',report(10));
  await invoke('set_work_history_sharing',optOut);
  assert.equal(count(),0);
  await deliver(id);
  assert.deepEqual(await send(id,'publish',delayed),{accepted:false});
  assert.equal(count(),0);
});

test('a lost consent receipt heals on an alarm and archive cancels pending delivery before any projection leaves the project',async t=>{
  const {home,storage,deliver,directory,directoryStorage,restart}=await fixture(t);
  const {id,invoke}=await home('magnolia');
  const send=directory.workHistory.bind(directory);
  const published=[];
  let loseReceipt=true;
  t.mock.method(directory,'workHistory',(home,action,input)=>{
    if (action==='publish') published.push(input);
    const result=send(home,action,input);
    if (action==='configure' && loseReceipt) {
      loseReceipt=false;
      throw Error('reply lost');
    }
    return result;
  });
  await invoke('record_permit_event',intake);
  await invoke('set_work_history_sharing',optIn,'work_history_unavailable');
  assert.ok(await storage(id).getAlarm());
  restart(id);
  await deliver(id);
  assert.equal(published.length,1);
  await invoke('record_permit_event',report(6));
  assert.ok(await storage(id).getAlarm());
  await directory.changeHome('magnolia','archive_home',{projectId:id});
  await directory.changeHome('magnolia','restore_home',{projectId:id});
  await deliver(id);
  assert.equal(published.length,1);
  assert.equal([...directoryStorage.sql.exec('SELECT * FROM work_history')].length,0);
  assert.equal(await storage(id).getAlarm(),null);
  assert.deepEqual(await invoke('get_work_history_sharing'),{enabled:false,version:2,canManage:true});
});

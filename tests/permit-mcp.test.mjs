import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createProjectStore} from 'turnkey/project-store';
import {createProjectService} from 'turnkey/project-api';
import {handleProjectMcpRequest} from 'turnkey/project-mcp';

const projectId = 'cottage-review';
function fixture(t,workHistory) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const store = createProjectStore({
    projectId, sql:{exec:(q,...params) => db.prepare(q).all(...params)},
    now:() => '2028-01-12T16:00:00Z',
    transaction(fn) {
      db.exec('BEGIN');
      try { const result = fn(); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  });
  const room = {id:'book-room', name:'Book room', levelId:'garden-level', polygonMm:[[0,0],[2000,0],[2000,2000],[0,2000]]};
  const {revisionId} = store.initializeProject({actor:{id:'owner'}, operationId:'seed', state:{
    model:{schemaVersion:1, levels:[{id:room.levelId,name:'Garden level',elevationMm:0}], rooms:[room], walls:[], openings:[]},
    design:{schemaVersion:1,geometryRevision:'survey',instances:[]}, boards:{}, viewer:{},
  }});
  const service = createProjectService({store,workHistory,authorize(request,{action}) {
    const id = request.headers.get('Authorization');
    if (id === 'owner' || (id === 'member' && action === 'read')) return {actor:{id},subject:id};
  }});
  async function rpc(method, params, actor = 'owner', status = 200) {
    const request = new Request('https://fixture.example/mcp', {
      method:'POST', headers:{Authorization:actor,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
    });
    const response = await handleProjectMcpRequest(request,service);
    assert.equal(response.status,status);
    return (await response.json()).result;
  }
  async function call(name,args = {},error) {
    const result = await rpc('tools/call',{name,arguments:{projectId,...args}});
    const body = result.structuredContent;
    assert.deepEqual(JSON.parse(result.content[0].text),body);
    assert.equal(result.isError,Boolean(error),JSON.stringify(body));
    if (error) assert.equal(body.error.code,error);
    return body;
  }
  return {revisionId,rpc,call};
}

const permit = {jurisdiction:'us-or-example-city',permitType:'residential-alteration',pathway:'standard'};
const caseId = 'book-room-alteration';
const intake = {kind:'intake_accepted',occurredOn:'2028-01-01',source:'agency',note:'Confirmed at intake.'};
const begin = {caseId,expectedVersion:0,operationId:'intake',permit,event:intake};
const hostedTools = ['estimate_duration','get_work_history_sharing','set_work_history_sharing'];

async function checkDiscovery({rpc,call},topic,names) {
  const {instructions} = await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fixture',version:'1'}});
  assert.match(instructions,/record_permit_event/);
  assert.equal(instructions.includes('estimate_duration'),topic === 'work_history');
  const {tools} = await rpc('tools/list',{});
  const docs = await call('get_model_documentation');
  assert.ok(docs.topics.includes(topic));
  assert.deepEqual(docs.workflows.find(w => w.id === topic).tools,names);
  for (const name of names) {
    const tool = tools.find(tool => tool.name === name);
    assert.ok(tool);
    const doc = await call('get_model_documentation',{topic:'tool/'+name});
    assert.deepEqual(doc.inputSchema,tool.inputSchema);
    assert.deepEqual(doc.outputSchema,tool.outputSchema);
    assert.equal(tool.annotations.readOnlyHint,!['set_work_history_sharing','record_permit_event'].includes(name));
  }
  return {docs,tools,guide:(await call('get_model_documentation',{topic})).text};
}

test('MCP exposes private permit history locally and omits unavailable sharing and estimates', async t => {
  const local = fixture(t);
  const {docs,tools,guide} = await checkDiscovery(local,'permit_history',['get_permit_history','record_permit_event']);
  const {inputSchema} = tools.find(tool => tool.name === 'record_permit_event');
  assert.deepEqual(inputSchema.required,['projectId','caseId','expectedVersion','operationId','event']);
  assert.deepEqual(inputSchema.then.required,['permit']);
  assert.deepEqual(inputSchema.properties.permit.required,Object.keys(permit));
  assert.deepEqual(inputSchema.properties.event.required,['kind','occurredOn','source']);
  assert.deepEqual(inputSchema.properties.event.properties.source.enum,['owner','contractor','agency']);
  assert.ok(inputSchema.properties.event.properties.kind.enum.includes('still_waiting'));
  for (const term of ['intake_accepted','planned dates','operationId','corrects']) assert.ok(guide.includes(term));
  assert.match((await local.call('get_model_documentation',{topic:'permits'})).text,/permit_history/);
  assert.ok(!docs.topics.includes('work_history'));
  assert.ok(!docs.workflows.some(w => w.id === 'work_history'));
  await local.call('get_model_documentation',{topic:'work_history'},'unknown_topic');
  for (const name of hostedTools) {
    assert.ok(!tools.some(tool => tool.name === name));
    await local.call('get_model_documentation',{topic:'tool/'+name},'unknown_topic');
    await local.call(name,{},'unsupported_tool');
  }
});

test('MCP appends confirmed events, handles retries and corrections, and leaves the schedule unchanged', async t => {
  const {call,rpc,revisionId} = fixture(t);
  const taskId = 'permit-review';
  await call('save_renovation',{operationId:'schedule',expectedVersion:0,edits:[
    {id:taskId,kind:'permit',title:'Review alterations',start:'2028-01-01',days:10},
  ]});
  const original = await call('get_renovation');
  assert.deepEqual(await call('get_permit_history'),{cases:[]});
  const args = {...begin,permit:{...permit,taskId,revisionId}};
  const first = await call('record_permit_event',args);
  assert.equal(first.version,1);
  assert.equal(first.event.actorId,'owner');
  assert.deepEqual(await call('record_permit_event',args),first);
  await call('record_permit_event',{...args,operationId:'stale'},'stale_permit_version');
  const waiting = {caseId,expectedVersion:first.version,operationId:'waiting',
    event:{kind:'still_waiting',source:'contractor',occurredOn:'2028-01-04'}};
  const pending = await call('record_permit_event',waiting);
  assert.deepEqual(pending.firstResponse,{days:3,observed:false});
  const reply = {kind:'corrections_requested',source:'agency',occurredOn:'2028-01-10'};
  const answered = await call('record_permit_event',{caseId,expectedVersion:pending.version,operationId:'response',event:reply});
  assert.deepEqual(answered.firstResponse,{days:9,observed:true});
  const corrected = await call('record_permit_event',{caseId,expectedVersion:answered.version,operationId:'correct',
    event:{...reply,occurredOn:'2028-01-09',corrects:answered.event.id}});
  const summary = {caseId,version:4,permit:args.permit,status:reply.kind,firstResponse:{days:8,observed:true}};
  assert.deepEqual(await call('get_permit_history'),{cases:[summary]});
  const member = await rpc('tools/call',{name:'get_permit_history',arguments:{projectId,caseId}},'member');
  assert.deepEqual(member.structuredContent,{...summary,events:[
    first.event,pending.event,{...answered.event,supersededBy:corrected.event.id},corrected.event,
  ]});
  assert.deepEqual(await call('get_renovation'),original);
});

test('MCP rejects out-of-scope, unverified and invalid permit observations', async t => {
  const {rpc,call} = fixture(t);
  await rpc('tools/call',{name:'get_permit_history',arguments:{projectId}},'stranger',401);
  await rpc('tools/call',{name:'record_permit_event',arguments:{projectId,...begin}},'member',401);
  await call('get_permit_history',{projectId:'other'},'project_not_found');
  await call('record_permit_event',{...begin,event:{...intake,actorId:'other'}},'invalid_arguments');
  await call('record_permit_event',{...begin,event:{...intake,source:'estimate'}},'invalid_arguments');
  await call('record_permit_event',{...begin,event:{...intake,occurredOn:'2028-01-13'}},'invalid_permit');
  await call('record_permit_event',{...begin,permit:undefined},'invalid_permit');
  await call('record_permit_event',{...begin,permit:{...permit,jurisdiction:'Not a slug'}},'invalid_permit');
  assert.deepEqual(await call('get_permit_history'),{cases:[]});
});

test('MCP looks up a first-response estimate without a case or opt-in and keeps sharing separate', async t => {
  const inputs = [];
  const estimate = {activity:'first_response',status:'estimated',asOf:'2028-01-11',method:'kaplan_meier',
    elapsedDays:3,sampleCount:8,completed:6,pending:2,remainingDays:{p10:1,p50:4,p90:null}};
  const unavailable = {activity:'first_response',status:'insufficient_data',elapsedDays:0};
  const hosted = fixture(t,{
    async status(subject) {return {enabled:false,version:0,canManage:subject === 'owner'};},
    async configure(subject,input) {inputs.push([subject,input]);return {enabled:input.enabled,version:1};},
    async estimate(subject,input) {inputs.push([subject,input]);return input.elapsedDays ? estimate : unavailable;},
    async schedule() {},
  });
  const {rpc,call} = hosted;
  const {tools,guide} = await checkDiscovery(hosted,'work_history',hostedTools);
  const tool = tools.find(tool => tool.name === 'estimate_duration');
  assert.deepEqual(tool.inputSchema.required,['projectId']);
  assert.deepEqual(tool.inputSchema.oneOf,[
    {required:['caseId'],maxProperties:2},{required:Object.keys(permit),not:{required:['caseId']}},
  ]);
  assert.deepEqual(tool.inputSchema.properties.caseId,tools.find(t => t.name === 'get_permit_history').inputSchema.properties.caseId);
  assert.equal(tool.inputSchema.properties.elapsedDays.maximum,36500);
  assert.ok(tool.outputSchema.properties.remainingDays.properties.p90);
  for (const term of ['caseId','confirmed wait','elapsedDays','insufficient_data','owner','past and future','pending']) assert.ok(guide.includes(term));
  assert.deepEqual(await call('get_work_history_sharing'),{enabled:false,version:0,canManage:true});
  assert.deepEqual(await call('estimate_duration',permit),unavailable);
  const query = {...permit,elapsedDays:3};
  const member = await rpc('tools/call',{name:'estimate_duration',arguments:{projectId,...query}},'member');
  assert.deepEqual(member.structuredContent,estimate);
  await call('estimate_duration',{...permit,elapsedDays:36501},'invalid_arguments');
  await call('estimate_duration',{...permit,jurisdiction:'Example City'},'invalid_arguments');
  await call('estimate_duration',{...permit,permitType:'invalid--category'},'invalid_arguments');
  await call('estimate_duration',{...permit,pathway:'-private'},'invalid_arguments');
  await call('estimate_duration',{...permit,note:'private'},'invalid_arguments');
  await call('estimate_duration',{...permit,projectId:'other'},'project_not_found');
  const config = {enabled:true,expectedVersion:0,operationId:'contribute'};
  await rpc('tools/call',{name:'set_work_history_sharing',arguments:{projectId,...config}},'member',401);
  assert.deepEqual(await call('set_work_history_sharing',config),{enabled:true,version:1});
  assert.deepEqual(inputs,[['owner',permit],['member',query],['owner',config]]);
});

test('MCP uses only confirmed waiting days from an accepted case and keeps private fields local', async t => {
  const queries = [];
  const unavailable = {activity:'first_response',status:'insufficient_data',elapsedDays:0};
  const {rpc,call,revisionId} = fixture(t,{
    async estimate(subject,input) {
      queries.push([subject,input]);
      return {...unavailable,elapsedDays:input.elapsedDays};
    },
    async schedule() {},
  });
  await call('estimate_duration',{caseId},'not_found');
  await call('record_permit_event',{...begin,permit:{...permit,revisionId}});
  assert.deepEqual(await call('estimate_duration',{caseId}),unavailable);
  await call('record_permit_event',{caseId,expectedVersion:1,operationId:'waiting',
    event:{kind:'still_waiting',occurredOn:'2028-01-04',source:'agency',note:'Private evidence'}});
  const member = await rpc('tools/call',{name:'estimate_duration',arguments:{projectId,caseId}},'member');
  assert.deepEqual(member.structuredContent,{...unavailable,elapsedDays:3});
  assert.deepEqual(queries,[['owner',{...permit,elapsedDays:0}],['member',{...permit,elapsedDays:3}]]);
  for (const query of [{},{elapsedDays:2},{jurisdiction:permit.jurisdiction,permitType:permit.permitType},
    {caseId,...permit},{caseId,pathway:'expedited'},{caseId,elapsedDays:0}]) {
    await call('estimate_duration',query,'invalid_arguments');
  }
  await call('record_permit_event',{caseId,expectedVersion:2,operationId:'approved',
    event:{kind:'approved',occurredOn:'2028-01-09',source:'agency'}});
  await call('estimate_duration',{caseId},'permit_not_pending');
  await call('record_permit_event',{...begin,caseId:'other',operationId:'submit',event:{...intake,kind:'submitted'}});
  await call('estimate_duration',{caseId:'other'},'permit_not_pending');
  await call('record_permit_event',{caseId:'other',expectedVersion:1,operationId:'other-intake',event:intake});
  await call('record_permit_event',{caseId:'other',expectedVersion:2,operationId:'withdraw',
    event:{kind:'withdrawn',occurredOn:'2028-01-06',source:'owner'}});
  await call('estimate_duration',{caseId:'other'},'permit_not_pending');
  assert.equal(queries.length,2);
});

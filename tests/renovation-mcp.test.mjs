import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createProjectStore} from 'turnkey/project-store';
import {createProjectService, handleProjectRequest} from 'turnkey/project-api';
import {handleProjectMcpRequest} from 'turnkey/project-mcp';

const projectId = 'loft-retrofit';
function fixture(t) {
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
  const room = {id:'potting-bench', name:'Potting bench', levelId:'glass-loft', polygonMm:[[0,0],[2000,0],[2000,2000],[0,2000]]};
  const {revisionId} = store.initializeProject({actor:{id:'owner'}, operationId:'seed', state:{
    model:{schemaVersion:1, levels:[{id:room.levelId,name:'Glass loft',elevationMm:0}], rooms:[room], walls:[], openings:[]},
    design:{schemaVersion:1,geometryRevision:'survey',instances:[]}, boards:{}, viewer:{},
  }});
  const service = createProjectService({store,authorize(request,{action}) {
    const id = request.headers.get('Authorization');
    if (id === 'owner' || (id === 'member' && action === 'read')) return {actor:{id}};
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
    if (!error && ['preview_site_update','record_site_update'].includes(name)) {
      assert.ok(result.content[0].text.includes(body.impact?.summary),JSON.stringify(body));
    } else assert.deepEqual(JSON.parse(result.content[0].text),body);
    assert.equal(result.isError,Boolean(error),JSON.stringify(body));
    if (error) assert.equal(body.error.code,error);
    return body;
  }
  return {service,store,revisionId,rpc,call};
}

test('MCP discovers incremental renovation edits and keeps full plan replacement private to HTTP', async t => {
  const {rpc,call} = fixture(t);
  const {tools} = await rpc('tools/list',{});
  const get = tools.find(tool => tool.name === 'get_renovation');
  const save = tools.find(tool => tool.name === 'save_renovation');
  assert.equal(get.annotations.readOnlyHint,true);
  assert.deepEqual(save.annotations,{readOnlyHint:false,destructiveHint:true,idempotentHint:true,openWorldHint:false});
  assert.deepEqual(save.inputSchema.required,['projectId','expectedVersion','operationId']);
  assert.deepEqual(save.inputSchema.anyOf,[{required:['edits']},{required:['targetFinish']}]);
  assert.ok(save.inputSchema.properties.targetFinish);
  assert.ok(save.inputSchema.properties.edits.items.properties.uncertainty);
  assert.ok(!tools.some(tool => tool.name === 'replace_renovation'));
  const docs = await call('get_model_documentation');
  assert.ok(docs.topics.includes('renovation'));
  const siteTools = ['preview_site_update','record_site_update'];
  const show = tools.find(tool => tool.name === 'show_finish_ranges');
  assert.equal(show.annotations.readOnlyHint,true);
  assert.deepEqual(show.inputSchema.required,['projectId']);
  assert.ok(show.outputSchema.properties.schedule.properties.finishRange.properties.p50);
  assert.deepEqual((await call('get_model_documentation',{topic:'tool/'+show.name})).outputSchema,show.outputSchema);
  const app=await rpc('resources/read',{uri:show._meta.ui.resourceUri},'member');
  assert.ok(app.contents[0].text.includes('Finish ranges'));
  assert.deepEqual(docs.workflows.find(w => w.id === 'plan_renovation').tools,[get.name,save.name,...siteTools,show.name]);
  for (const name of siteTools) {
    const tool = tools.find(tool => tool.name === name);
    const doc = await call('get_model_documentation',{topic:'tool/'+name});
    assert.deepEqual(doc.inputSchema,tool.inputSchema);
    assert.deepEqual(doc.outputSchema,tool.outputSchema);
    assert.equal(tool.annotations.readOnlyHint,name === 'preview_site_update');
    assert.equal(tool.outputSchema.properties.impact.type,'object');
    assert.ok(tool.outputSchema.properties.impact.properties.afterRange.properties.distribution);
    assert.equal(show._meta.ui.resourceUri,tool._meta.ui.resourceUri);
  }
  const guide = (await call('get_model_documentation',{topic:'renovation'})).text;
  for (const term of ['blockedBy','activeDays','openings','uncertainty','targetFinish','p90','onTime',show.name,...siteTools])
    assert.ok(guide.includes(term));
  assert.deepEqual((await call('get_model_documentation',{topic:'tool/save_renovation'})).inputSchema,save.inputSchema);
  await call('get_model_documentation',{topic:'tool/replace_renovation'},'unknown_topic');
  await call('replace_renovation',{expectedVersion:0,tasks:[],operationId:'replace'},'unsupported_tool');
  await call('get_renovation',{projectId:'other'},'project_not_found');
  const member = await rpc('tools/call',{name:get.name,arguments:{projectId}},'member');
  assert.equal(member.structuredContent.canEdit,false);
  await rpc('tools/call',{name:save.name,arguments:{projectId}},'member',401);
  await rpc('tools/call',{name:get.name,arguments:{projectId}},'stranger',401);
});

test('MCP forecasts dependencies and checks off tasks without changing the design or other tasks', async t => {
  const {service,store,revisionId,call} = fixture(t);
  const plan = await call('get_renovation');
  assert.equal(plan.canEdit,true);
  assert.equal(plan.version,0);
  assert.deepEqual(plan.schedule.tasks,[]);
  const start = '2028-01-12';
  const seed = {expectedVersion:0,operationId:'plan',edits:[
    {id:'permit',title:'Review permit',kind:'permit',start,days:3},
    {id:'panels',title:'Order panels',kind:'material',start,days:7,due:'2028-01-16'},
    {id:'fit',title:'Fit panels',kind:'work',owner:'Glazier',start,days:2,dependsOn:['permit','panels']},
  ]};
  const first = await call('save_renovation',seed);
  const [,material,work] = first.schedule.tasks;
  assert.equal(material.lateDays,2);
  assert.equal(material.orderBy,'2028-01-10');
  assert.equal(material.critical,true);
  assert.deepEqual(work.blockedBy,['permit','panels']);
  assert.equal(work.scheduledStart,'2028-01-19');
  assert.equal(first.schedule.finish,'2028-01-20');
  const complete = {operationId:'delivered',expectedVersion:first.version,edits:[{id:'panels',done:true}]};
  const second = await call('save_renovation',complete);
  assert.equal(second.schedule.tasks[1].completedOn,start);
  assert.equal(second.schedule.tasks[2].owner,'Glazier');
  assert.deepEqual(second.schedule.tasks[2].blockedBy,['permit']);
  assert.equal(second.schedule.finish,'2028-01-16');
  assert.deepEqual(await call('save_renovation',seed),first);
  await call('save_renovation',{...complete,operationId:'stale'},'stale_renovation_version');
  for (const [edit,code] of [
    [{id:'fit',actor:'owner'},'invalid_arguments'],
    [{id:'fit',done:'yes'},'invalid_arguments'],
    [{id:'fit',remove:true,title:'other'},'invalid_renovation'],
    [{id:'permit',dependsOn:['fit']},'invalid_renovation'],
    [{id:'permit',remove:true},'invalid_renovation'],
  ]) await call('save_renovation',{operationId:'bad',expectedVersion:2,edits:[edit]},code);
  assert.deepEqual(await call('get_renovation'),second);
  const revised = await call('save_renovation',{operationId:'revise',expectedVersion:2,edits:[
    {id:'permit',remove:true},{id:'fit',dependsOn:['panels']},{id:'panels',done:false,due:null},
  ]});
  const request = new Request('https://fixture.example/api/projects/'+projectId+'/renovation',{headers:{Authorization:'owner'}});
  const browser = await (await handleProjectRequest(request,service)).json();
  assert.deepEqual(browser.schedule,revised.schedule);
  assert.deepEqual(browser.tasks[0],{id:'panels',title:'Order panels',kind:'material',start,days:7,done:false});
  assert.equal(store.listBranches()[0].headRevisionId,revisionId);
});

test('a report previews, records and explains the new finish and labor estimate in the conversation', async t => {
  const {call,store,service,revisionId,rpc} = fixture(t);
  const start = '2028-01-09';
  const labor = {crewId:'panes',trade:'glazing',unit:'sq ft',quantity:300};
  const plan = await call('save_renovation',{operationId:'glazing',expectedVersion:0,edits:[
    {id:'south',title:'South windows',kind:'work',start,days:6,labor},
    {id:'north',title:'North windows',kind:'work',start,days:7,labor:{...labor,quantity:350},dependsOn:['south']},
    {id:'inspection',title:'Inspection',kind:'permit',start,days:1,dependsOn:['north'],
      openings:['2028-01-18','2028-01-22'],bookedOn:'2028-01-22'},
  ]});
  const update = {taskId:'south',completedOn:'2028-01-12',activeDays:4,note:'Installer confirmed four active days.'};
  const args = {expectedVersion:1,update};
  assert.equal(plan.schedule.finish,'2028-01-22');
  const preview = await call('preview_site_update',args);
  assert.equal(preview.preview,true);
  assert.equal(preview.version,1);
  assert.deepEqual(await call('get_renovation'),plan);
  const report = {...args,operationId:'report'};
  await call('record_site_update',{...report,actor:'member'},'invalid_arguments');
  await call('record_site_update',{...report,update:{...update,activeDays:0}},'invalid_arguments');
  await call('record_site_update',{...report,update:{...update,taskId:'inspection'}},'invalid_renovation');
  const saved = await call('record_site_update',report);
  assert.deepEqual(saved,{...preview,preview:false,version:2,actorId:'owner',recordedAt:'2028-01-12T16:00:00Z'});
  assert.equal(saved.impact.deltaDays,-4);
  assert.equal(saved.impact.afterFinish,'2028-01-18');
  const north = saved.impact.changes.find(row => row.id === 'north');
  assert.equal(north.beforeDays,7);
  assert.equal(north.afterDays,5);
  assert.equal(north.pace.totalQuantity,300);
  assert.equal(north.pace.activeDays,4);
  const chart = await rpc('tools/call',{name:'show_finish_ranges',arguments:{projectId}},'member');
  assert.deepEqual(chart.structuredContent.schedule.tasks[1].pace,north.pace);
  assert.ok(!JSON.stringify(chart).includes(update.note));
  assert.deepEqual(await call('get_operation_receipt',{operationId:report.operationId}),saved);
  await call('preview_site_update',args,'stale_renovation_version');
  await call('record_site_update',{...report,operationId:'duplicate',expectedVersion:2},'invalid_renovation');
  const current = await call('get_renovation');
  assert.deepEqual(current.latestUpdate,saved);
  assert.equal(current.schedule.tasks[1].estimatedDays,5);
  assert.equal(current.schedule.tasks[1].days,7);
  assert.equal(current.schedule.tasks[2].bookedOn,'2028-01-22');
  const request = new Request('https://fixture.example/api/projects/'+projectId+'/renovation',{headers:{Authorization:'member'}});
  const browser = await (await handleProjectRequest(request,service)).json();
  assert.equal(browser.canEdit,false);
  assert.deepEqual(browser.latestUpdate,saved);
  assert.deepEqual(browser.schedule,current.schedule);
  assert.equal(store.listBranches()[0].headRevisionId,revisionId);
});

test('members can open finish ranges in chat and see revised odds without a point estimate change', async t => {
  const {call,rpc} = fixture(t);
  const start = '2028-01-12', expectedDelivery = '2028-01-16', targetFinish = '2028-01-19';
  const plan = await call('save_renovation',{operationId:'schedule',expectedVersion:0,targetFinish,edits:[
    {id:'panes',title:'Panes',kind:'material',days:5,start,expectedDelivery,due:expectedDelivery,
      uncertainty:{earlyDays:1,lateDays:3},notes:'Supplier reference'},
    {id:'fit',title:'Glazing',kind:'work',days:2,start,dependsOn:['panes']},
  ]});
  assert.equal(plan.schedule.targetFinish,targetFinish);
  assert.equal(plan.schedule.finishRange.onTime,0.8);
  assert.equal(plan.schedule.tasks[0].finishRange.onTime,0.8);
  const uncertainty = {earlyDays:1,lateDays:1};
  const update = {taskId:'panes',expectedDelivery,uncertainty};
  const args = {expectedVersion:1,update};
  await call('preview_site_update',{...args,update:{taskId:'panes',completedOn:start,uncertainty}},'invalid_renovation');
  const preview = await call('preview_site_update',args);
  assert.equal(preview.impact.deltaDays,0);
  assert.match(preview.impact.summary,/P10–P90.*80%.*100%/);
  assert.match(preview.impact.summary,/narrowed by 2 days/);
  assert.deepEqual(preview.impact.beforeRange,plan.schedule.finishRange);
  assert.equal(preview.impact.afterRange.p90,targetFinish);
  const [material,fit] = preview.impact.changes;
  assert.equal(material.due,expectedDelivery);
  assert.deepEqual(material.afterUncertainty,uncertainty);
  assert.deepEqual(fit.prerequisites,['Panes']);
  assert.equal(fit.beforeRange.p90,'2028-01-21');
  assert.equal(fit.afterRange.p90,targetFinish);
  assert.equal(fit.actual,false);
  const saved = await call('record_site_update',{...args,operationId:'window'});
  assert.deepEqual(saved.impact,preview.impact);
  const result = await rpc('tools/call',{name:'show_finish_ranges',arguments:{projectId}},'member');
  const {version,schedule,previous} = result.structuredContent;
  assert.equal(version,2);
  assert.equal(schedule.targetFinish,targetFinish);
  assert.deepEqual(schedule.finishRange,saved.impact.afterRange);
  assert.equal(schedule.tasks[0].notes,undefined);
  assert.equal(schedule.tasks[1].finishRange.source,'dependencies');
  assert.equal(previous.beforeRange.onTime,0.8);
  const cleared = await call('save_renovation',{operationId:'untarget',expectedVersion:2,targetFinish:null});
  assert.equal(cleared.schedule.finishRange.onTime,undefined);
  assert.equal(cleared.schedule.targetFinish,undefined);
  const current = await call('save_renovation',{operationId:'reset',expectedVersion:3,edits:[{id:'panes',uncertainty:null}]});
  assert.equal(current.schedule.finishRange,undefined);
});

test('a new supplier estimate moves dependent work without confirming receipt or changing quoted lead time', async t=>{
  const {call}=fixture(t);
  const start='2028-01-12';
  await call('save_renovation',{operationId:'material',expectedVersion:0,edits:[
    {id:'glass',kind:'material',title:'Glass',days:5,start},
    {id:'install',kind:'work',title:'Fit',days:2,start,dependsOn:['glass']},
  ]});
  const args={expectedVersion:1,update:{taskId:'glass',expectedDelivery:'2028-01-19'}};
  await call('preview_site_update',{...args,update:{...args.update,completedOn:start}},'invalid_renovation');
  const preview=await call('preview_site_update',args);
  assert.equal(preview.impact.deltaDays,3);
  const saved=await call('record_site_update',{...args,operationId:'shipping'});
  assert.deepEqual(saved.impact,preview.impact);
  const plan=await call('get_renovation');
  assert.equal(plan.schedule.tasks[0].days,5);
  assert.deepEqual(plan.schedule.tasks[1].blockedBy,['glass']);
  const delivered=await call('record_site_update',{expectedVersion:2,operationId:'arrival',update:{taskId:'glass',completedOn:start}});
  assert.equal(delivered.impact.deltaDays,-7);
});

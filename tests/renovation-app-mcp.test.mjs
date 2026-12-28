import assert from 'node:assert/strict';
import test from 'node:test';
import {connectRpc, homeApp} from './fixtures/home-app.mjs';
import {pngBase64, setupArguments} from './fixtures/native-home.mjs';

const version = '2026-07-28';
function modern(rpc,method,params={},name=params.uri) {
  const _meta = {'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{}};
  return rpc(method,{...params,_meta},undefined,{
    'MCP-Protocol-Version':version,'Mcp-Method':method,...(name && {'Mcp-Name':name}),
  });
}

async function result(request) {
  const response = await request;
  assert.equal(response.status,200);
  const rpc = await response.json();
  assert.equal(rpc.error,undefined);
  assert.ok(!rpc.result.isError, rpc.result.content?.[0].text);
  return rpc.result;
}

async function fixture(t) {
  const {directory,request,login,settle} = homeApp(t);
  const cookie = await login('tess');
  const {id:projectId} = (await directory.changeHome('tess','create',{name:'Glass wing',slug:'glass-wing',requestId:'wing'})).project;
  const editor = await connectRpc(request,cookie);
  const call = (name,args) => result(editor('tools/call',{name,arguments:{projectId,...args}}));
  const image = await call('upload_floor_plan',{pngBase64});
  await call('initialize_project',setupArguments(image.structuredContent.id,{roomId:'glasshouse',levelId:'terrace'}));
  await settle();
  const account = await connectRpc(request,cookie,'/mcp','turnkey:read');
  const project = await connectRpc(request,cookie,'/api/projects/'+projectId+'/mcp','turnkey:read');
  return {account,project,projectId,call};
}

// https://developers.openai.com/plugins/reference#tool-descriptor-parameters
// https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http#standard-request-headers
test('both OAuth endpoints authenticate and link site updates to an isolated MCP App', async t => {
  const {account,project,projectId} = await fixture(t);
  for (const rpc of [account,project]) {
    const legacy = await result(rpc('initialize',{protocolVersion:'2025-06-18',clientInfo:{name:'chat',version:'1'},capabilities:{}}));
    assert.deepEqual(legacy.capabilities.resources,{});
    assert.match(legacy.instructions,/preview_site_update.*record_site_update/);
    assert.deepEqual((await result(modern(rpc,'server/discover'))).capabilities.resources,{});
    const {resources:[{uri,mimeType}]} = await result(rpc('resources/list'));
    assert.equal(mimeType,'text/html;profile=mcp-app');
    assert.match(uri,/^ui:\/\//);
    assert.deepEqual((await result(rpc('resources/templates/list'))).resourceTemplates,[]);
    const {tools} = await result(rpc('tools/list'));
    const apps = tools.filter(tool=>tool._meta?.ui?.resourceUri===uri);
    assert.deepEqual(apps.map(tool=>tool.name).sort(),['preview_site_update','record_site_update','show_finish_ranges']);
    for (const tool of apps) {
      assert.equal(tool._meta.ui.resourceUri,uri);
      assert.equal(tool._meta['openai/outputTemplate'],uri);
      assert.deepEqual(tool._meta.securitySchemes,tool.securitySchemes);
      const scopes = tool.name!=='record_site_update' ? ['turnkey:read'] : ['turnkey:read','turnkey:write'];
      assert.deepEqual(tool.securitySchemes,[{type:'oauth2',scopes}]);
      assert.equal(tool.outputSchema.properties[tool.name==='show_finish_ranges'?'schedule':'impact'].type,'object');
    }
    const {contents:[app]} = await result(modern(rpc,'resources/read',{uri}));
    assert.equal(app.uri,uri);
    assert.equal(app.mimeType,mimeType);
    assert.deepEqual(app._meta.ui.csp,{connectDomains:[],resourceDomains:[]});
    assert.match(app.text,/ui\/notifications\/tool-result/);
    assert.ok(!app.text.includes(projectId));
    assert.deepEqual((await result(rpc('resources/read',{uri}))).contents,[app]);
    const mismatch = await modern(rpc,'resources/read',{uri},uri+'-other');
    assert.equal(mismatch.status,400);
    assert.equal((await mismatch.json()).error.code,-32020);
    const unknown = {uri:uri+'?projectId='+projectId};
    assert.equal((await (await rpc('resources/read',unknown)).json()).error.code,-32002);
    assert.equal((await (await modern(rpc,'resources/read',unknown)).json()).error.code,-32602);
    await rpc.revoke();
    assert.equal((await rpc('resources/read',{uri})).status,401);
  }
});

test('account forwards a plain language report and the same structured comparison as the project', async t => {
  const {account,project,projectId,call} = await fixture(t);
  const start = (await call('get_renovation')).structuredContent.schedule.today;
  const {structuredContent:plan} = await call('save_renovation',{operationId:'setup',expectedVersion:0,edits:[
    {id:'roof',title:'Roof panels',start,days:5,kind:'material'},
    {id:'fit',title:'Glazing',start,days:2,kind:'work',dependsOn:['roof']},
    ...Array.from({length:10},(_,n)=>({id:'row-'+n,title:'Planting row '+(n+1),start,days:1,kind:'work',
      dependsOn:[n ? 'row-'+(n-1) : 'fit']})),
  ]});
  const args = {projectId,expectedVersion:plan.version,update:{taskId:'roof',completedOn:start}};
  const preview = {name:'preview_site_update',arguments:args};
  const recorded = {name:'record_site_update',arguments:{...args,operationId:'delivered'}};
  const before = await result(modern(account,'tools/call',preview,preview.name));
  assert.deepEqual(before.structuredContent,(await result(project('tools/call',preview))).structuredContent);
  assert.match(before.content[0].text,/Preview only/);
  assert.match(before.content[0].text,/4 days earlier/);
  assert.match(before.content[0].text,/Glazing .*Roof panels/);
  assert.match(before.content[0].text,/Planting row 10/);
  assert.match(before.content[0].text,/Plus 2 more tasks/);
  assert.equal(before.structuredContent.impact.changes.length,12);
  assert.equal((await account('tools/call',recorded)).status,403);
  const after = await call(recorded.name,recorded.arguments);
  assert.match(after.content[0].text,/Recorded/);
  assert.deepEqual(after.structuredContent.impact,before.structuredContent.impact);
  const read = await result(project('tools/call',{name:'get_renovation',arguments:{projectId}}));
  assert.deepEqual(read.structuredContent.latestUpdate,after.structuredContent);
});

test('read-only clients can request the current range chart without logging a site report', async t=>{
  const {account,project,projectId,call}=await fixture(t);
  const args={name:'show_finish_ranges',arguments:{projectId}};
  const empty=await result(account('tools/call',args));
  assert.match(empty.content[0].text,/no tasks/);
  const start=empty.structuredContent.schedule.today;
  await call('save_renovation',{operationId:'tasks',expectedVersion:0,targetFinish:start,edits:[
    {id:'panes',title:'Fit glass',start,days:2,kind:'work',notes:'Call supplier',
      uncertainty:{earlyDays:1,lateDays:2}},
  ]});
  const current=await result(account('tools/call',args));
  assert.deepEqual(current.structuredContent,(await result(modern(project,'tools/call',args,args.name))).structuredContent);
  assert.match(current.content[0].text,/P10–P90/);
  assert.equal(current.structuredContent.schedule.finishRange.onTime,0.2);
  assert.equal(current.structuredContent.version,1);
  assert.ok(!JSON.stringify(current).includes('Call supplier'));
});

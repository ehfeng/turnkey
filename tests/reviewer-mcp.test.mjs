import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash,randomBytes} from 'node:crypto';
import {connectRpc,homeApp,origin} from './fixtures/home-app.mjs';
import {verifyMapleHouse} from './fixtures/maple-house.mjs';
import {pngBase64} from '../server/maple-house.mjs';

async function signIn({env,request}) {
  const password = randomBytes(32).toString('base64url');
  env.REVIEWER_PASSWORD_SHA256 = createHash('sha256').update(password).digest('hex');
  const response = await request('/auth/reviewer',{method:'POST',headers:{Origin:origin},
    body:new URLSearchParams({username:'reviewer',password})});
  assert.equal(response.status,303);
  assert.equal(response.headers.get('Location'),'/auth/reviewer/home');
  return response.headers.get('Set-Cookie').split(';')[0];
}

test('reviewer OAuth exposes one sample, including the five read workflows, with no access to account operations or public designs', async t => {
  const app = homeApp(t);
  const {request,env,login} = app;
  const owner = await connectRpc(request,await login('owner'));
  const call = async (rpc,name,args={}) => {
    const res = await rpc('tools/call',{name,arguments:args});
    assert.equal(res.status,200,name);
    return (await res.json()).result.structuredContent;
  };
  const other = await call(owner,'create_home',{name:'Spruce',slug:'spruce',requestId:'first'});
  assert.ok(other.projectId);
  env.DESIGN_REQUEST_PROJECTS = [other.projectId];
  env.MCP_EVENT_WEBHOOK_ORIGINS = ['https://example.test'];
  const cookie = await signIn(app);
  const rpc = await connectRpc(request,cookie);
  const {catalog,projectId,head} = await verifyMapleHouse(rpc,origin,'review-maple-house',{reviewer:true});
  const usage = [];
  t.mock.method(console, 'info', entry => {
    if (entry?.event === 'mcp_tool_call') usage.push(entry);
  });
  const docs = await call(rpc,'get_model_documentation',{projectId,revisionId:head});
  assert.deepEqual(usage.map(({tool, reviewer}) => ({tool, reviewer})),
    [{tool:'get_model_documentation', reviewer:true}]);
  assert.ok(docs.tools.some(tool=>tool.name==='measure_geometry'));
  assert.deepEqual(docs.accountTools.map(tool=>tool.name),['list_homes']);
  assert.equal(docs.capabilities?.designRequests,undefined);
  for (const name of ['create_home','archive_home','delete_home','update_home','get_public_design','publish_design']) {
    assert.ok(!catalog.has(name),name);
    assert.ok((await call(rpc,name,{projectId:other.projectId})).error,name);
  }
  assert.equal((await rpc('events/list')).status,200);
  assert.equal((await (await rpc('events/list')).json()).error.code,-32601);
  for (const name of ['list_branches','get_model_documentation'])
    assert.equal((await call(rpc,name,{projectId:other.projectId})).error.code,'project_not_found');
  assert.equal((await call(owner,'list_branches',{projectId})).error.code,'project_not_found');
  const denied = await rpc('tools/call',{name:'upload_project_image',arguments:{projectId,imageBase64:pngBase64}},
    '/mcp',{'X-Turnkey-Editor':'owner'});
  assert.equal(denied.status,403);
  assert.equal(denied.headers.has('WWW-Authenticate'),false);
  assert.deepEqual((await call(owner,'list_homes')).homes,[other]);
  assert.equal((await request('/api/homes',{method:'POST',headers:{Cookie:cookie,Origin:origin},body:'{}'})).status,403);
  assert.equal((await request('/api/projects/'+projectId+'/branches',{headers:{Cookie:cookie}})).status,404);
  await app.settle();
});

test('the sample page uses the private session and live measurements, fails closed on older directories and never follows a query ID',async t=>{
  const app = homeApp(t);
  const {request,directory} = app;
  const page = '/auth/reviewer/home';
  const cookie = await signIn(app);
  const options = {headers:{Cookie:cookie}};
  assert.equal((await request(page)).headers.get('Location'),'/auth/reviewer');
  const result = await request(page+'?projectId=original',options);
  assert.equal(result.status,200);
  assert.match(result.headers.get('Cache-Control'),/no-store/);
  assert.match(result.headers.get('Content-Security-Policy'),/frame-ancestors 'none'/);
  const html = await result.text();
  assert.match(html,/Maple House/);
  assert.match(html,/12 m²/);
  assert.match(html,/6 m²/);
  assert.match(html,/18 m²/);
  assert.ok(!html.includes('original') && !html.includes(cookie));
  assert.equal((await request(page,{method:'POST',...options})).status,403);
  assert.equal((await request(page,{method:'POST',headers:{...options.headers,Origin:origin}})).status,405);
  assert.equal(await (await request(page,{method:'HEAD',...options})).text(),'');
  const rpc = await connectRpc(request,cookie);
  const authorize = directory.authorizeAccount.bind(directory);
  directory.authorizeAccount = async (...args)=>({...await authorize(...args),canWrite:true});
  assert.equal((await rpc('tools/list')).status,403);
  directory.reviewerSession = async ()=>({subject:'owner',reviewer:true,project:{id:'original'}});
  assert.equal((await request(page,options)).status,403);
  directory.reviewerSession = undefined;
  assert.equal((await request(page,options)).status,503);
  await app.settle();
});

test('directory reviewers can edit alternatives only in their own 24-hour Maple House copy',async t=>{
  const app = homeApp(t);
  const {env,request,directory} = app;
  env.SOURCE_PROJECT_ID = 'original';
  env.BROWSER = {};
  const callback = env.MCP_CHATGPT_CALLBACK = 'https://chatgpt.com/connector/oauth/Review_a-12Z';
  const cookie = await signIn(app);
  const connect = (scope='turnkey:read turnkey:write') => connectRpc(request,cookie,'/mcp',scope,callback);
  const seed = await connect('turnkey:read');
  const first = await connect(), second = await connect();
  const init = await first('initialize',{clientInfo:{name:'review',version:'1'},protocolVersion:'2025-06-18',capabilities:{}});
  const {instructions} = (await init.json()).result;
  assert.match(instructions,/cannot place orders, process payments or arrange delivery/);
  assert.match(instructions,/Do not request payment details or shipping addresses/);
  assert.match(instructions,/list_homes/);
  assert.doesNotMatch(instructions,/create_home|delete_home/);
  const check = rpc => verifyMapleHouse(rpc,origin,'review-maple-house',{reviewer:true});
  const original = await check(seed);
  const {projectId,head,catalog} = await check(first);
  const other = await check(second);
  assert.match(projectId,/^turnkey-reviewer-copy-/);
  assert.equal(new Set([original.projectId,projectId,other.projectId]).size,3);
  assert.deepEqual([...catalog].filter(([,a])=>!a.readOnlyHint).map(([name])=>name).sort(),
    ['apply_project_edits','create_branch']);
  for (const name of ['delete_home','upload_project_image','publish_design','render_view','create_home','get_public_design'])
    assert.equal(catalog.has(name),false);
  const call = async (rpc,name,args={}) => {
    const res = await rpc('tools/call',{name,arguments:{projectId,...args}});
    assert.equal(res.status,200,name);
    return (await res.json()).result.structuredContent;
  };
  const create = {name:'window-option',fromRevisionId:head,operationId:'branch-1'};
  for (const id of [original.projectId,other.projectId,'original']) {
    const denied = await call(first,'create_branch',{...create,projectId:id});
    assert.equal(denied.error.code,'project_not_found');
  }
  assert.equal((await call(second,'list_branches')).error.code,'project_not_found');
  assert.equal((await call(seed,'list_branches')).error.code,'project_not_found');
  const docs = await call(first,'get_model_documentation',{revisionId:head});
  assert.deepEqual(docs.accountTools.map(row=>row.name),['list_homes']);
  assert.deepEqual(new Set(docs.tools.map(row=>row.name)),new Set([...catalog.keys()].filter(name=>name!=='list_homes')));
  const edit = {branch:create.name,baseRevisionId:head,operationId:'edit-1',message:'Raise study window',
    edits:[{type:'edit_opening',id:'maple-window',sillMm:900}]};
  assert.equal((await first('tools/call',{name:'apply_project_edits',arguments:{projectId,...edit,branch:'main'}})).status,403);
  assert.equal((await call(first,'create_branch',create)).error,undefined);
  const change = await call(first,'apply_project_edits',edit);
  assert.ok(change.revisionId && change.revisionId!==head);
  const comparison = await call(first,'compare_revisions',{from:head,to:change.revisionId,roomId:'maple-study'});
  assert.equal(comparison.comparison.labelB,edit.message);
  assert.ok(!comparison.viewerUrl,'disposable copies have no browser route');
  app.restart(projectId);
  const branches = async () => (await call(first,'list_branches',{includeAccess:true})).branches;
  const edited = (await branches()).find(row=>row.name===create.name);
  assert.equal(edited.canEdit,true);
  assert.equal(edited.headRevisionId,change.revisionId);
  assert.equal((await check(first)).head,head);
  assert.equal((await check(second)).head,other.head);
  assert.equal((await check(seed)).head,original.head);
  assert.equal((await request('/api/projects/'+projectId+'/branches',{headers:{Cookie:cookie}})).status,404);
  assert.equal(directory.projectById(projectId),null);
  const storage = app.storage(projectId);
  const alarm = await storage.getAlarm();
  const project = id => env.PROJECTS.get(env.PROJECTS.idFromName(id));
  const actorId = storage.sql.exec('SELECT subject FROM reviewer_copy')[0].subject;
  const forward = (id,subject=actorId) => project(id).reviewerCopyMcp(
    new Request(origin+'/api/projects/'+projectId+'/mcp',{method:'POST'}),{projectId,actorId:subject});
  assert.equal((await forward(original.projectId)).status,404);
  assert.equal((await forward(other.projectId)).status,404);
  assert.equal((await forward(projectId,'owner')).status,404);
  assert.equal((await forward(projectId,'turnkey:reviewer:different')).status,404);
  assert.throws(()=>project(projectId).provisionProject({id:projectId,slug:'other'}),/Invalid project registration/);
  assert.ok(alarm>Date.now()+23*3600000 && alarm<=Date.now()+24*3600000);
  const coordinator = env.PROJECTS.get(env.PROJECTS.idFromName(projectId));
  await coordinator.alarm();
  assert.equal((await branches()).length,2);
  // A delayed alarm cannot extend access. A fresh copy replaces prior edits.
  storage.sql.exec('UPDATE reviewer_copy SET expires=0');
  const reset = await branches();
  assert.deepEqual(reset.map(row=>row.name),['main']);
  assert.notEqual(reset[0].headRevisionId,head);
  // When idle, the alarm clears the private SQLite store on its own.
  storage.sql.exec('UPDATE reviewer_copy SET expires=0');
  app.restart(projectId);
  await env.PROJECTS.get(env.PROJECTS.idFromName(projectId)).alarm();
  assert.deepEqual(storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name IN ('reviewer_copy','project_revisions')"),[]);
  await first.revoke();
  assert.equal((await first('tools/list')).status,401);
  assert.equal((await check(second)).head,other.head);
  await app.settle();
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {connectRpc,homeApp,origin} from './fixtures/home-app.mjs';
import {pngBase64,setupArguments} from './fixtures/native-home.mjs';

const ownerTools = ['update_home','archive_home','restore_home','prepare_delete_home','delete_home'];
const catalog = async rpc => (await (await rpc('tools/list')).json()).result.tools;
const invoke = (rpc,name,args) => rpc('tools/call',{name,arguments:args});
async function call(rpc,name,args={}) {
  const response = await invoke(rpc,name,args);
  assert.equal(response.status,200,name);
  return (await response.json()).result.structuredContent;
}
const tokenArgs = ({projectId,confirmationToken}) => ({projectId,confirmationToken});
function decide(request, cookie, prepared, {decision='approve',confirmationText='DELETE /'+prepared.slug} = {}) {
  return request(prepared.approvalUrl, {method:'POST',headers:{Origin:origin,Cookie:cookie},
    body:new URLSearchParams({decision,confirmationText})});
}

async function fixture(t) {
  const app = homeApp(t);
  const cookie = await app.login('jo');
  const rpc = await connectRpc(app.request,cookie);
  const home = await call(rpc,'create_home',{name:'Aspen',slug:'aspen',requestId:'initial'});
  assert.ok(home.projectId);
  return {...app,rpc,cookie,home,projectId:home.projectId};
}

test('account tools follow directory upgrades and never enter the project catalog',async t=>{
  const {rpc,projectId,directory,request,cookie,env} = await fixture(t);
  env.ALLOW_CREATION = false;
  const tools = await catalog(rpc);
  const scoped = await connectRpc(request,cookie,'/api/projects/'+projectId+'/mcp');
  const scopedTools = await catalog(scoped);
  for (const name of ownerTools) {
    const tool = tools.find(t=>t.name===name);
    assert.ok(tool);
    assert.deepEqual(tool.securitySchemes[0].scopes,['turnkey:read','turnkey:write']);
    assert.ok(tool.inputSchema.required.includes('projectId'));
    assert.ok(!scopedTools.some(t=>t.name===name));
    assert.equal((await call(scoped,name,{projectId})).error.code,'unsupported_tool');
    const schema = await call(rpc,'get_model_documentation',{projectId,topic:'tool/'+name});
    assert.deepEqual(schema.inputSchema,tool.inputSchema);
  }
  assert.equal(tools.find(t=>t.name==='delete_home').annotations.destructiveHint,true);
  const auth = directory.authorizeAccount.bind(directory);
  t.mock.method(directory,'authorizeAccount',async (...args)=>({...await auth(...args),supportsHomeManagement:undefined}));
  assert.ok(!(await catalog(rpc)).some(tool=>ownerTools.includes(tool.name)));
  for (const name of ownerTools) assert.equal((await call(rpc,name,{projectId})).error.code,'unsupported_tool');
  assert.equal((await call(rpc,'list_homes',{includeArchived:true})).error.code,'invalid_arguments');
});

test('all five operations require both write scope and current directory ownership',async t=>{
  const {rpc,directory,request,cookie,login} = await fixture(t);
  const projectId = 'imported';
  directory.registerHome({id:projectId,name:'Cedar',slug:'cedar',
    members:[{subject:'jo',role:'owner'},{subject:'ray',role:'editor'}]});
  const editor = await connectRpc(request,await login('ray'));
  const reader = await connectRpc(request,cookie,'/mcp','turnkey:read');
  const outsider = await connectRpc(request,await login('pat'));
  for (const name of ownerTools) {
    const args = {projectId,...(name==='update_home' && {name:'Other'}),
      ...(name==='delete_home' && {confirmationToken:'unknown'})};
    const denied = await invoke(reader,name,args);
    assert.equal(denied.status,403);
    assert.match(denied.headers.get('WWW-Authenticate'),/insufficient_scope/);
    const forbidden = await invoke(editor,name,args);
    assert.equal(forbidden.status,403);
    assert.equal((await forbidden.json()).error.data.code,'owner_required');
    assert.equal((await call(outsider,name,args)).error.code,'unavailable');
    assert.equal((await call(rpc,name,{...args,subject:'ray'})).error.code,'invalid_arguments');
  }
  assert.equal((await call(rpc,'prepare_delete_home',{projectId})).error.code,'unsupported_home');
  assert.equal(directory.projectById(projectId).name,'Cedar');
  await call(rpc,'archive_home',{projectId});
  assert.deepEqual((await call(editor,'list_homes',{includeArchived:true})).homes,[]);
  assert.equal((await invoke(editor,'restore_home',{projectId})).status,403);
  await call(rpc,'restore_home',{projectId});
  assert.equal((await call(editor,'list_homes',{includeArchived:true})).homes[0].role,'editor');
  directory.revoke('jo',projectId);
  assert.equal((await call(rpc,'archive_home',{projectId})).error.code,'unavailable');
});

test('renaming, archiving and restoring preserve the home ID, links and revision history',async t=>{
  const {rpc,request,cookie,projectId,settle} = await fixture(t);
  const scoped = await connectRpc(request,cookie,'/api/projects/'+projectId+'/mcp');
  const image = await call(rpc,'upload_project_image',{projectId,imageBase64:pngBase64});
  const args = {projectId,...setupArguments(image.id,{roomId:'den',levelId:'terrace'})};
  const {revisionId} = await call(rpc,'initialize_project',args);
  await settle();
  const visit = path => request(path,{headers:{Cookie:cookie}});
  for (const fields of [{},{name:' '},{owner:'new'},{projectId:''}])
    assert.equal((await call(rpc,'update_home',{projectId,...fields})).error.code,'invalid_arguments');
  assert.equal((await call(rpc,'update_home',{projectId,slug:'mcp'})).error.code,'invalid_slug');
  const renamed = await call(rpc,'update_home',{projectId,name:'Birch',slug:'birch'});
  assert.deepEqual(renamed,{projectId,name:'Birch',slug:'birch',url:origin+'/birch'});
  assert.equal((await call(rpc,'initialize_project',args)).viewerUrl,origin+'/birch?revision='+revisionId);
  assert.equal((await visit('/aspen')).status,404);
  assert.equal((await visit('/birch')).status,200);
  assert.equal((await call(rpc,'archive_home',{projectId})).projectId,projectId);
  assert.deepEqual((await call(rpc,'list_homes')).homes,[]);
  assert.deepEqual((await call(rpc,'list_homes',{includeArchived:true})).homes,
    [{...renamed,role:'owner',managed:true,status:'archived'}]);
  assert.equal((await call(rpc,'list_branches',{projectId})).error.code,'project_not_found');
  assert.equal((await scoped('tools/list')).status,404);
  assert.equal((await visit('/birch')).status,404);
  assert.ok((await catalog(rpc)).some(tool=>tool.name==='restore_home'));
  assert.deepEqual(await call(rpc,'restore_home',{projectId}),renamed);
  assert.equal((await call(scoped,'list_branches',{projectId})).branches[0].headRevisionId,revisionId);
  assert.equal((await visit('/birch')).status,200);
});

test('permanent deletion requires a fresh, exact owner confirmation and removes just the selected home',async t=>{
  const {rpc,request,cookie,projectId,directory,env} = await fixture(t);
  const other = await call(rpc,'create_home',{name:'Bay',slug:'bay',requestId:'next'});
  const scoped = await connectRpc(request,cookie,'/api/projects/'+projectId+'/mcp');
  directory.bindReview('old-review',projectId,{revision:'one'},'members');
  await call(rpc,'upload_project_image',{projectId,imageBase64:pngBase64});
  const assets = () => env.PROJECT_ASSETS.list({prefix:'uploads/'+projectId+'/'});
  assert.ok((await assets()).objects.length);
  const prepared = await call(rpc,'prepare_delete_home',{projectId});
  assert.equal(prepared.url,origin+'/aspen');
  assert.match(prepared.warning,/cannot be undone/);
  assert.equal(new URL(prepared.approvalUrl).origin,origin);
  assert.ok(!prepared.approvalUrl.includes(prepared.confirmationToken));
  assert.equal(prepared.confirmationText,undefined);
  assert.ok(Date.parse(prepared.expiresAt)>Date.now());
  const args = tokenArgs(prepared);
  assert.equal((await call(rpc,'delete_home',args)).error.code,'confirmation_required');
  assert.equal((await call(rpc,'delete_home',{...args,confirmationText:'DELETE /aspen'})).error.code,'invalid_arguments');
  assert.equal((await decide(request,cookie,prepared)).status,200);
  assert.equal((await decide(request,cookie,prepared)).status,404);
  assert.equal((await call(rpc,'delete_home',{projectId})).error.code,'invalid_arguments');
  for (const patch of [{confirmationToken:'wrong'},{projectId:other.projectId}])
    assert.equal((await call(rpc,'delete_home',{...args,...patch})).error.code,'confirmation_required');
  assert.ok(directory.projectById(projectId));
  await call(rpc,'archive_home',{projectId});
  assert.equal((await call(rpc,'delete_home',args)).error.code,'confirmation_required');
  const replacement = await call(rpc,'prepare_delete_home',{projectId});
  assert.equal((await decide(request,cookie,replacement)).status,200);
  const fresh = tokenArgs(replacement);
  assert.deepEqual(await call(rpc,'delete_home',fresh),{projectId,deleted:true});
  assert.equal((await assets()).objects.length,0);
  assert.equal((await scoped('tools/list')).status,404);
  assert.equal(directory.projectById(projectId),null);
  assert.equal(directory.membership('jo',projectId),null);
  assert.deepEqual(directory.review('old-review'),{projectId:null});
  assert.equal((await call(rpc,'delete_home',fresh)).error.code,'unavailable');
  assert.equal((await call(rpc,'restore_home',{projectId})).error.code,'unavailable');
  assert.deepEqual((await call(rpc,'list_homes')).homes,[other]);
  assert.deepEqual((await call(rpc,'list_branches',{projectId:other.projectId})).branches,[]);
});

test('unavailable coordinator or incomplete purge cannot produce a false success',async t=>{
  const {rpc,request,cookie,projectId,directory,env} = await fixture(t);
  const coordinator = env.PROJECTS.get(env.PROJECTS.idFromName(projectId));
  const check = t.mock.method(coordinator,'homeDeletionSupported',()=>false);
  assert.equal((await call(rpc,'prepare_delete_home',{projectId})).error.code,'unsupported_home');
  assert.ok(directory.projectById(projectId));
  check.mock.restore();
  const prepared = await call(rpc,'prepare_delete_home',{projectId});
  assert.equal((await decide(request,cookie,prepared)).status,200);
  const args = tokenArgs(prepared);
  const purge = t.mock.method(coordinator,'purgeHome',()=>({projectId:'wrong',deleted:true}));
  assert.equal((await call(rpc,'delete_home',args)).error.code,'purge_failed');
  assert.equal(directory.projectById(projectId),null);
  assert.equal((await call(rpc,'list_homes',{includeArchived:true})).homes[0].status,'deleting');
  assert.equal((await call(rpc,'restore_home',{projectId})).error.code,'deletion_pending');
  purge.mock.restore();
  assert.deepEqual(await call(rpc,'delete_home',args),{projectId,deleted:true});
});

test('only a signed-in owner can confirm through the same-origin form, and cancellation invalidates the token',async t=>{
  const {rpc,request,cookie,projectId,login} = await fixture(t);
  await call(rpc,'update_home',{projectId,name:'Aspen <script>alert(1)</script>'});
  const prepared = await call(rpc,'prepare_delete_home',{projectId});
  const link = prepared.approvalUrl;
  const visit = (url,token) => request(url,{headers:{Cookie:token}});
  const redirect = await request(link);
  assert.equal(redirect.status,303);
  assert.equal(new URL(redirect.headers.get('Location'),origin).searchParams.get('returnTo'),link.slice(origin.length));
  const other = await login('ray');
  assert.equal((await visit(link,other)).status,404);
  assert.equal((await decide(request,other,prepared)).status,404);
  const page = await visit(link,cookie);
  assert.match(page.headers.get('Content-Security-Policy'),/frame-ancestors 'none'/);
  assert.equal(page.headers.get('Cache-Control'),'no-store');
  const html = await page.text();
  assert.match(html,/Aspen &lt;script&gt;/);
  assert.ok(!html.includes(prepared.confirmationToken));
  assert.match(html,/DELETE \/aspen/);
  const body = new URLSearchParams({decision:'approve',confirmationText:'DELETE /aspen'});
  for (const headers of [{Origin:'https://elsewhere.example',Cookie:cookie},{Origin:origin},{Cookie:cookie}])
    assert.equal((await request(link,{method:'POST',body,headers})).status,403);
  assert.equal((await visit(link+'&projectId='+projectId,cookie)).status,404);
  assert.equal((await visit(link+'&requestId=x',cookie)).status,404);
  assert.equal((await decide(request,cookie,prepared,{confirmationText:'DELETE /other'})).status,400);
  assert.equal((await call(rpc,'delete_home',tokenArgs(prepared))).error.code,'confirmation_required');
  assert.equal((await decide(request,cookie,prepared,{decision:'cancel'})).status,200);
  assert.equal((await decide(request,cookie,prepared)).status,404);
  assert.equal((await call(rpc,'delete_home',tokenArgs(prepared))).error.code,'confirmation_required');
});

test('a pre-upgrade account grant keeps the original tools and must reconnect to manage homes',async t=>{
  const {rpc,projectId,directory} = await fixture(t);
  const auth = directory.authorizeAccount.bind(directory);
  t.mock.method(directory,'authorizeAccount',async (...args)=>({...await auth(...args),canManageHomes:undefined}));
  assert.equal((await call(rpc,'list_homes')).homes[0].projectId,projectId);
  assert.deepEqual((await call(rpc,'list_branches',{projectId})).branches,[]);
  for (const name of ['create_home',...ownerTools]) {
    const args = name === 'create_home' ? {name:'Pine',slug:'pine',requestId:'second'} :
      {projectId,...(name==='update_home' && {name:'Birch'}),...(name==='delete_home' && {confirmationToken:'test'})};
    const denied = await invoke(rpc,name,args);
    assert.equal(denied.status,403);
    assert.equal((await denied.json()).error.data.code,'reauthorization_required');
  }
});

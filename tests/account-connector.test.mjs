import assert from 'node:assert/strict';
import test from 'node:test';
import {connectRpc, homeApp, origin} from './fixtures/home-app.mjs';
import {pngBase64} from './fixtures/native-home.mjs';

const call = async (rpc, name, args = {}) => {
  const response = await rpc('tools/call', {name, arguments:args});
  assert.equal(response.status, 200);
  const {id, result} = await response.json();
  assert.equal(id, 1);
  return result.structuredContent;
};

test('one account grant lists, opens and edits only the selected member homes as membership changes', async t => {
  const {directory, request, login, settle} = homeApp(t);
  const cookie = await login('ivy');
  const grant = await connectRpc(request, cookie);
  assert.deepEqual(await call(grant, 'list_homes'), {homes:[]});
  const create = async (subject, slug) => (await directory.changeHome(subject, 'create',
    {name:'Cabin', slug, requestId:slug})).project;
  const pine = await create('ivy', 'pine'), oak = await create('ivy', 'oak'), ash = await create('lee', 'ash');
  const reader = await connectRpc(request, cookie, '/mcp', 'turnkey:read');
  const other = await connectRpc(request, await login('lee'));
  const ids = async rpc => (await call(rpc, 'list_homes')).homes.map(h => h.projectId);
  assert.deepEqual(await ids(grant), [pine.id, oak.id]);
  assert.deepEqual(await ids(other), [ash.id]);
  const {tools} = (await (await grant('tools/list')).json()).result;
  assert.ok(tools.some(t => t.name === 'initialize_project'));
  assert.ok(!JSON.stringify(tools).includes(pine.id));
  assert.equal((await call(grant, 'list_branches', {projectId:ash.id})).error.code, 'project_not_found');
  assert.equal((await call(grant, 'list_branches')).error.code, 'invalid_arguments');
  const scoped = await connectRpc(request, cookie, '/api/projects/'+pine.id+'/mcp');
  assert.equal((await scoped('tools/list', {}, '/mcp')).status, 401);
  assert.equal((await grant('tools/list', {}, '/api/projects/'+oak.id+'/mcp')).status, 401);
  assert.equal((await grant('tools/list', {}, '/mcp', {Origin:'https://unrelated.example'})).status, 403);
  const denied = await reader('tools/call', {name:'upload_project_image', arguments:{projectId:pine.id,imageBase64:pngBase64}});
  assert.equal(denied.status, 403);
  assert.match(denied.headers.get('WWW-Authenticate'), /oauth-protected-resource\/mcp".*insufficient_scope/);
  assert.equal((await call(reader, 'list_branches', {projectId:pine.id, includeAccess:true})).canEditDefault, false);
  assert.equal((await call(grant, 'list_branches', {projectId:pine.id, includeAccess:true})).canEditDefault, true);
  const image = await call(grant, 'upload_project_image', {projectId:pine.id, imageBase64:pngBase64});
  const setup = await call(grant, 'get_model_documentation', {projectId:pine.id,topic:'setup'});
  assert.match(setup.text,/upload_project_image/);
  assert.doesNotMatch(setup.text,/upload_floor_plan/);
  const {tool,arguments:args} = setup.example;
  assert.equal(args.projectId,pine.id);
  args.floorPlan.assetId = image.id;
  const accepted = await call(grant, tool, args);
  await settle();
  assert.equal(accepted.viewerUrl, origin+'/pine?revision='+accepted.revisionId);
  assert.equal((await call(grant, 'list_branches', {projectId:pine.id})).branches[0].headRevisionId, accepted.revisionId);
  assert.deepEqual((await call(grant, 'list_branches', {projectId:oak.id})).branches, []);
  directory.revoke('ivy', pine.id);
  assert.deepEqual(await ids(grant), [oak.id]);
  assert.equal((await call(grant, 'list_branches', {projectId:pine.id})).error.code, 'project_not_found');
  assert.equal((await call(grant, 'list_branches', {projectId:oak.id, includeAccess:true})).canEditDefault, true);
});

test('an original source coordinator receives only the verified account actor and scopes over private RPC', async t => {
  const {directory, request, env, login} = homeApp(t);
  const cookie = await login('alex');
  directory.registerHome({id:'original', name:'Garden', slug:'garden', publicBranches:[],
    members:[{subject:'alex', role:'editor'}]});
  const home = (await directory.changeHome('alex','create',{name:'Bay',slug:'bay',requestId:'bay'})).project;
  const native = env.PROJECTS;
  env.ORIGINAL_CONNECTOR = 'legacy';
  env.HOME_PROJECTS = native;
  const forwarded = [];
  const legacy = {async productionMcp(req, grant) {
    const rpc = await req.json();
    forwarded.push({url:req.url, cookie:req.headers.get('Cookie'), auth:req.headers.get('Authorization'), grant});
    const result = rpc.method === 'tools/list'
      ? {tools:[{name:'inspect_source', inputSchema:{type:'object',properties:{projectId:{const:'original'}}}}]}
      : {structuredContent:{selected:rpc.params.arguments.projectId}};
    return Response.json({jsonrpc:'2.0', id:rpc.id, result});
  }};
  const original = native.get(native.idFromName('original'));
  original.productionMcp = legacy.productionMcp;
  const agent = await connectRpc(request, cookie);
  const tools = (await (await agent('tools/list', {}, '/mcp', {Cookie:cookie})).json()).result.tools;
  assert.ok(tools.some(tool => tool.name === 'upload_project_image'));
  assert.ok(tools.some(tool => tool.name === 'inspect_source'));
  assert.deepEqual(await call(agent,'inspect_source',{projectId:'original'}),{selected:'original'});
  assert.equal((await call(agent,'list_branches',{projectId:home.id})).projectId, home.id);
  assert.deepEqual(forwarded, Array(2).fill({url:origin+'/api/mcp', cookie:null, auth:null,
    grant:{actorId:'alex', canWrite:true}}));
  directory.revoke('alex','original');
  assert.equal((await call(agent,'inspect_source',{projectId:'original'})).error.code, 'project_not_found');
  assert.equal(forwarded.length, 2);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {fetchProject} from '../hosted/worker.mjs';
import {connectRpc, homeApp, origin} from './fixtures/home-app.mjs';
import {pngBase64, setupArguments} from './fixtures/native-home.mjs';

const call = async (rpc, name, args = {}) => {
  const response = await rpc('tools/call', {name, arguments:args});
  assert.equal(response.status, 200);
  const {id, result} = await response.json();
  assert.equal(id, 1);
  return result.structuredContent;
};

const catalog = async rpc => (await (await rpc('tools/list')).json()).result.tools;

test('a new account can discover and create a home before selecting a project', async t => {
  const {directory, request, login, env} = homeApp(t);
  const rpc = await connectRpc(request, await login('kai'));
  assert.deepEqual(await call(rpc, 'list_homes'), {homes:[]});
  const init = await rpc('initialize', {clientInfo:{name:'test',version:'1'},protocolVersion:'2025-06-18',capabilities:{}});
  assert.match((await init.json()).result.instructions, /create_home/);
  const create = (await catalog(rpc)).find(tool => tool.name === 'create_home');
  assert.ok(create);
  assert.deepEqual(create.inputSchema.required.toSorted(), ['name','requestId','slug']);
  assert.equal(create.inputSchema.properties.projectId, undefined);
  assert.ok(create.inputSchema.properties.region.enum.includes('apac-ne'));
  assert.match(create.inputSchema.properties.region.description, /apac-ne = Northeast Asia-Pacific/);
  assert.match(create.inputSchema.properties.region.description,/saved sign-in region.*Western North America \(wnam\)/);
  assert.equal(create.annotations.readOnlyHint, false);
  assert.equal(create.annotations.idempotentHint, true);
  assert.deepEqual(create.securitySchemes[0].scopes, ['turnkey:read','turnkey:write']);

  const get = t.mock.method(env.PROJECTS, 'get');
  const args = {name:'Birch House', slug:'birch', requestId:'first', region:'apac-ne'};
  const home = await call(rpc, 'create_home', args);
  assert.ok(home.projectId);
  const {id:projectId} = directory.projectBySlug('birch');
  // https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint
  const first = get.mock.calls.find(call => call.arguments[0].name === projectId);
  assert.deepEqual(first.arguments[1], {locationHint:'apac-ne'});
  assert.deepEqual(home, {projectId, name:args.name, slug:args.slug, url:origin+'/birch'});
  assert.deepEqual(directory.membership('kai', projectId), {subject:'kai', role:'owner'});
  assert.deepEqual(await call(rpc, 'create_home', args), home);
  assert.equal((await call(rpc, 'create_home', {...args, slug:'birch-2'})).error.code, 'request_conflict');
  assert.equal((await call(rpc, 'create_home', {...args, region:'wnam'})).error.code, 'request_conflict');
  assert.deepEqual(await call(rpc, 'list_homes'), {homes:[home]});
  assert.ok((await catalog(rpc)).some(tool => tool.name === 'initialize_project'));
  const schema = await call(rpc, 'get_model_documentation', {projectId,topic:'tool/create_home'});
  assert.deepEqual(schema.inputSchema, create.inputSchema);
  const setup = await call(rpc, 'get_model_documentation', {projectId,topic:'setup'});
  assert.match(create.description,/saved sign-in region.*Western North America/);
  assert.equal(setup.accountTools.find(tool=>tool.name==='create_home').description, create.description);
  assert.deepEqual(setup.accountTools.map(tool => tool.name), ['list_homes','create_home',
    'update_home','archive_home','restore_home','prepare_delete_home','delete_home',
    'list_home_members','invite_home_member','update_home_member','remove_home_member','cancel_home_invitation',
    'create_view_link','list_home_sharing','revoke_public_view']);
  assert.equal(setup.example.arguments.projectId, projectId);
});

test('MCP ignores the assistant network and omits region support for an older directory', async t => {
  const {directory, login, env} = homeApp(t);
  const request = (path, init) => fetchProject(Object.assign(new Request(new URL(path,origin),init), {cf:{continent:'OC'}}), env);
  const rpc = await connectRpc(request, await login('ray'));
  const get = t.mock.method(env.PROJECTS, 'get');
  async function create(slug) {
    const {projectId} = await call(rpc, 'create_home', {name:'Cedar', slug, requestId:slug});
    const first = get.mock.calls.find(call => call.arguments[0].name === projectId);
    assert.equal(first.arguments[1]?.locationHint, 'wnam');
  }
  await create('cedar');
  const authorize = directory.authorizeAccount.bind(directory);
  t.mock.method(directory, 'authorizeAccount', async (...params) => {
    const grant = await authorize(...params);
    delete grant.supportsHomeRegion;
    return grant;
  });
  const tool = (await catalog(rpc)).find(tool => tool.name === 'create_home');
  assert.equal(tool.inputSchema.properties.region, undefined);
  const args = {name:'Cedar', slug:'cedar-2', requestId:'cedar-2', region:'weur'};
  assert.equal((await call(rpc, 'create_home', args)).error.code, 'invalid_arguments');
  await create('cedar-2');
});

test('creating a separate home leaves the existing model and browser selection alone', async t => {
  const {directory, request, login, settle} = homeApp(t);
  const cookie = await login('ren');
  const {project} = await directory.changeHome('ren', 'create', {name:'Spring',slug:'spring',requestId:'first'});
  const rpc = await connectRpc(request, cookie);
  const projectId = project.id;
  const asset = await call(rpc, 'upload_project_image', {projectId,imageBase64:pngBase64});
  const setup = setupArguments(asset.id, {roomId:'solarium',levelId:'mezzanine'});
  const initial = await call(rpc, 'initialize_project', {projectId,...setup});
  await settle();
  assert.ok(initial.revisionId);

  const args = {name:'Brook',slug:'brook',requestId:'second'};
  const home = await call(rpc, 'create_home', args);
  assert.ok(home.projectId);
  assert.notEqual(home.projectId, projectId);
  assert.deepEqual((await call(rpc, 'list_homes')).homes.map(h => h.projectId), [projectId,home.projectId]);
  assert.deepEqual((await call(rpc, 'list_branches', {projectId:home.projectId})).branches, []);
  assert.equal((await call(rpc, 'list_branches', {projectId})).branches[0].headRevisionId, initial.revisionId);
  assert.equal((await request('/', {headers:{Cookie:cookie}})).headers.get('Location'), '/spring');
  const other = await connectRpc(request, await login('lin'));
  const conflict = await call(other, 'create_home', args);
  assert.equal(conflict.error.code, 'slug_unavailable');
  assert.equal(conflict.error.details.suggestion, 'brook-2');
  assert.deepEqual(await call(other, 'list_homes'), {homes:[]});
});

test('home creation requires account write access, valid inputs and an enabled host', async t => {
  const {directory, request, login, env} = homeApp(t);
  const cookie = await login('jo');
  const rpc = await connectRpc(request, cookie);
  const reader = await connectRpc(request, cookie, '/mcp', 'turnkey:read');
  const args = {name:'Elm',slug:'elm',requestId:'new'};
  const denied = await reader('tools/call', {name:'create_home', arguments:args});
  assert.equal(denied.status, 403);
  assert.match(denied.headers.get('WWW-Authenticate'), /oauth-protected-resource\/mcp".*insufficient_scope/);
  for (const invalid of [{projectId:'original'}, {subject:'lin'}, {requestId:undefined}, {name:'  '},
    {region:'San Francisco'}, {region:null}, {region:['wnam']}, {automaticRegion:'weur'}, {address:'Maple Street'}]) {
    assert.equal((await call(rpc, 'create_home', {...args,...invalid})).error.code, 'invalid_arguments');
  }
  const checkUnavailable = async () => {
    assert.ok(!(await catalog(rpc)).some(tool => tool.name === 'create_home'));
    assert.equal((await call(rpc, 'create_home', args)).error.code, 'unsupported_tool');
    assert.equal(directory.projectBySlug('elm'), null);
  };
  env.ALLOW_CREATION = false;
  await checkUnavailable();

  // A newly deployed app can still reach an older directory during a rolling upgrade.
  env.ALLOW_CREATION = true;
  const authorize = directory.authorizeAccount.bind(directory);
  t.mock.method(directory, 'authorizeAccount', async (...params) => {
    const grant = await authorize(...params);
    delete grant.supportsHomeCreation;
    return grant;
  });
  await checkUnavailable();
});

test('account MCP reads current roles in a bounded number of queries, including archived owners', async t => {
  const {directory, directoryStorage, request, login} = homeApp(t);
  const rpc = await connectRpc(request, await login('lee'));
  const {projectId} = await call(rpc, 'create_home', {name:'Spruce', slug:'spruce', requestId:'start'});
  const roles = ['editor','reviewer','contributor','owner'];
  for (const role of roles) directory.registerHome({id:role, name:role, slug:'house-'+role, members:[{subject:'lee',role}]});
  await call(rpc, 'archive_home', {projectId:'owner'});
  const exec = t.mock.method(directoryStorage.sql, 'exec');
  const queries = () => exec.mock.calls.filter(({arguments:[sql]}) => /\bhome_members\b/.test(sql)).length;
  const {homes} = await call(rpc, 'list_homes');
  assert.deepEqual(homes.map(h => h.projectId), [projectId,'editor','reviewer','contributor']);
  assert.ok(homes.every(home => !Object.hasOwn(home,'role')));
  assert.equal(queries(), 1);
  exec.mock.resetCalls();
  assert.deepEqual((await call(rpc, 'list_branches', {projectId})).branches, []);
  assert.equal(queries(), 1);
  directory.revoke('lee','contributor');
  exec.mock.resetCalls();
  const result = await call(rpc, 'list_homes', {includeArchived:true});
  assert.deepEqual(result.homes.map(({role,status}) => [role,status]), [
    ['owner','active'],['editor','active'],['reviewer','active'],['owner','archived'],
  ]);
  assert.ok(queries() <= 3);
});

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
  assert.ok(!(await catalog(scoped)).some(tool => tool.name === 'create_home'));
  const claim = {name:'Cherry',slug:'cherry',requestId:'cherry'};
  assert.equal((await call(scoped, 'create_home', claim)).error.code, 'unsupported_tool');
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
  assert.equal((await agent('tools/list', {}, '/mcp', {Cookie:cookie})).status,403);
  assert.equal(forwarded.length,0);
  const tools = (await (await agent('tools/list', {}, '/mcp', {Cookie:cookie,Origin:origin})).json()).result.tools;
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

const firstProjectTools = ['get_model_documentation','upload_project_image','initialize_project','render_room',
  'list_branches','get_project_revision','apply_project_edits','query_geometry','evaluate_project_edits',
  'get_room_context','find_model_objects','measure_geometry','create_branch','compare_revisions',
  'prepare_merge','get_merge_plan','resolve_merge_conflicts','list_proposals','get_proposal','comment_proposal',
  'accept_proposal','decline_proposal','list_decisions','get_decision'];

test('the first account catalog supports an agent-authored room, preview and shared edits without a refresh', async t => {
  const {request,login,settle,directory,restart} = homeApp(t, sub => ({sub,email:sub+'@example.com',email_verified:true}));
  const cookie = await login('mika');
  const owner = await connectRpc(request,cookie);
  assert.deepEqual(await call(owner,'list_homes'),{homes:[]});
  // The client discovers tools exactly once, while the account has no homes.
  const tools = new Map((await catalog(owner)).map(tool => [tool.name,tool]));
  for (const name of firstProjectTools) {
    assert.ok(tools.get(name)?.inputSchema.required.includes('projectId'),name);
    assert.equal(tools.get(name).annotations.readOnlyHint,!['upload_project_image','initialize_project','apply_project_edits',
      'create_branch','prepare_merge','resolve_merge_conflicts','comment_proposal','accept_proposal','decline_proposal'].includes(name));
  }
  assert.equal(tools.get('create_home').inputSchema.properties.room,undefined);
  const initialize = tools.get('initialize_project').inputSchema;
  assert.ok(initialize.required.includes('state'));
  assert.ok(initialize.properties.floorPlan && !initialize.required.includes('floorPlan'));
  const args = {name:'Pine Studio',slug:'pine-studio',requestId:'studio'};
  const home = await call(owner,'create_home',args);
  const {projectId} = home;
  assert.ok(projectId);
  assert.deepEqual((await call(owner,'list_branches',{projectId})).branches,[]);
  const docs = await call(owner,'get_model_documentation',{projectId,topic:'tool/initialize_project'});
  assert.deepEqual(docs.inputSchema,initialize);

  const polygonMm = [[0,0],[5000,0],[5000,2500],[3100,2500],[3100,4100],[0,4100]];
  const room = {id:'atelier',name:'Atelier',levelId:'loft',polygonMm};
  const walls = polygonMm.map((startMm,i) => ({
    id:'studio-wall-'+i,roomIds:[room.id],startMm,endMm:polygonMm[(i+1)%polygonMm.length],heightMm:2750,thicknessMm:110,
  }));
  const setup = {projectId,branch:'main',operationId:'survey',state:{
    model:{schemaVersion:1,levels:[{id:room.levelId,name:'Loft',elevationMm:0}],rooms:[room],walls,openings:[]},
    design:{schemaVersion:1,geometryRevision:'studio-1',instances:[]},
  }};
  const reader = await connectRpc(request,cookie,'/mcp','turnkey:read');
  assert.equal((await reader('tools/call',{name:'initialize_project',arguments:setup})).status,403);
  const initial = await call(owner,'initialize_project',setup);
  const {revisionId,viewerUrl} = initial;
  assert.ok(revisionId,JSON.stringify(initial));
  assert.equal(viewerUrl,origin+'/pine-studio?revision='+revisionId);
  const camera = {projectId,revisionId,roomId:room.id,cameraPreset:'isometric'};
  const rendered = await owner('tools/call',{name:'render_room',arguments:camera});
  const {result} = await rendered.json();
  assert.equal(result.isError,false);
  assert.equal(result.structuredContent.revisionId,revisionId);
  assert.equal(result.structuredContent.view,'isometric-schematic');
  const image = result.content.find(block => block.type === 'image');
  assert.equal(image.mimeType,'image/png');
  assert.equal(Buffer.from(image.data,'base64').subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  await settle();
  const page = await request(viewerUrl,{headers:{Cookie:cookie}});
  assert.equal(page.headers.get('X-Turnkey-Model'),'ready');
  const output = (await page.text()).match(/data-output="([^"]+)"/)[1]+'scene.json';
  const scene = await (await request(output,{headers:{Cookie:cookie}})).json();
  assert.deepEqual(scene.model.rooms[0].polygonMm,polygonMm);
  assert.ok(scene.model.walls.length === 6 && scene.model.walls.every(wall => wall.heightMm === 2750));
  const otherCookie = await login('other');
  const other = await connectRpc(request,otherCookie);
  assert.equal((await request(output,{headers:{Cookie:otherCookie}})).status,403);
  assert.equal((await call(other,'render_room',camera)).error.code,'project_not_found');
  assert.equal((await call(other,'get_project_revision',{projectId,revisionId})).error.code,'project_not_found');

  // Both agents started from the same survey. Saving one must preserve the other's independent change.
  await call(owner,'invite_home_member',{projectId,email:'jo@example.com',role:'admin'});
  const peer = await connectRpc(request,await login('jo'));
  const base = {projectId,branch:'main',baseRevisionId:revisionId};
  assert.equal((await call(peer,'get_project_revision',{projectId,revisionId})).id,revisionId);
  const door = {...base,operationId:'door',edits:[{type:'add_door',id:'entry',wallId:walls[0].id,
    offsetMm:400,widthMm:900,heightMm:2100,sillMm:0}]};
  const window = {...base,operationId:'window',edits:[{type:'add_window',id:'light',wallId:walls[1].id,
    offsetMm:300,widthMm:1000,heightMm:1100,sillMm:820}]};
  const first = await call(owner,'apply_project_edits',door);
  const second = await call(peer,'apply_project_edits',window);
  assert.ok(first.revisionId && second.revisionId,JSON.stringify({first,second}));
  const updated = await call(owner,'get_project_revision',{projectId,revisionId:second.revisionId});
  assert.equal(updated.actor.id,'jo');
  assert.deepEqual(updated.parentRevisionIds,[first.revisionId]);
  assert.deepEqual(updated.state.model.openings.map(item => item.id).sort(),['entry','light']);
  await settle();
  restart(projectId);
  assert.deepEqual(await call(owner,'create_home',args),home);
  assert.deepEqual(await call(owner,'initialize_project',setup),initial);
  assert.deepEqual(await call(owner,'apply_project_edits',door),first);
  assert.equal(directory.homes('mika').length,1);
  assert.equal((await call(peer,'list_branches',{projectId})).branches[0].headRevisionId,second.revisionId);
  assert.deepEqual((await call(owner,'get_project_revision',{projectId,revisionId})).state.model.openings,[]);
});

test('an empty account discovers setup tools only on a creation-enabled host with a current directory', async t => {
  const {directory,request,login,env} = homeApp(t);
  const rpc = await connectRpc(request,await login('quinn'));
  const list = async () => (await catalog(rpc)).map(tool => tool.name);
  env.ALLOW_CREATION = false;
  let names = await list();
  assert.ok(!names.includes('create_home'));
  assert.ok(firstProjectTools.every(name => !names.includes(name)));
  env.ALLOW_CREATION = true;
  const authorize = directory.authorizeAccount.bind(directory);
  const old = t.mock.method(directory,'authorizeAccount',async (...input) =>
    ({...await authorize(...input),supportsAgentSetup:undefined}));
  names = await list();
  assert.ok(names.includes('create_home'));
  assert.ok(firstProjectTools.every(name => !names.includes(name)));
  old.mock.restore();
  names = await list();
  assert.ok(firstProjectTools.every(name => names.includes(name)));
  const invalid = await call(rpc,'create_home',{name:'Den',slug:'den',requestId:'den1',room:{width:12,depth:15,unit:'ft'}});
  assert.equal(invalid.error.code,'invalid_arguments');
  assert.deepEqual(directory.homes('quinn'),[]);
});

test('the initial catalog matches the native coordinator and its model-only example is runnable',async t=>{
  const {request,login,settle}=homeApp(t);
  const rpc=await connectRpc(request,await login('indigo'));
  const initial=await catalog(rpc);
  const {projectId}=await call(rpc,'create_home',{name:'Hawthorn',slug:'hawthorn',requestId:'start'});
  const {modelExample}=await call(rpc,'get_model_documentation',{projectId,topic:'setup'});
  assert.equal(modelExample.arguments.floorPlan,undefined);
  assert.equal(modelExample.arguments.projectId,projectId);
  const {revisionId}=await call(rpc,modelExample.tool,modelExample.arguments);
  assert.ok(revisionId);
  await settle();
  // The order of the store's edit handlers has no effect on JSON Schema oneOf.
  function ordered(tool) {
    if (['apply_project_edits','evaluate_project_edits'].includes(tool.name)) tool.inputSchema.properties.edits.items.oneOf.sort(
      (a,b)=>a.properties.type.const.localeCompare(b.properties.type.const));
    return tool;
  }
  const live=new Map((await catalog(rpc)).map(tool=>[tool.name,ordered(tool)]));
  for (const tool of initial) assert.deepEqual(ordered(tool),live.get(tool.name),tool.name);
});

test('one tools/list covers unsaved geometry, clearance checks and a guarded shared revision',async t=>{
  const {request,login,settle}=homeApp(t);
  const cookie=await login('isla');
  const owner=await connectRpc(request,cookie);
  const listed=new Map((await catalog(owner)).map(tool=>[tool.name,tool]));
  const {projectId}=await call(owner,'create_home',{name:'Loft',slug:'loft',requestId:'loft'});
  const invoke=(name,args)=>call(owner,name,{projectId,...args});
  for (const name of ['query_geometry','evaluate_project_edits']) {
    const tool=listed.get(name);
    assert.deepEqual(tool.securitySchemes[0].scopes,['turnkey:read']);
    assert.deepEqual((await invoke('get_model_documentation',{topic:'tool/'+name})).inputSchema,tool.inputSchema);
  }
  const editsSchema=listed.get('evaluate_project_edits').inputSchema.properties.edits;
  assert.deepEqual(editsSchema,listed.get('apply_project_edits').inputSchema.properties.edits);
  assert.ok(editsSchema.items.oneOf.some(entry=>entry.properties.type.const==='set_constraint'));
  const spatial=await invoke('get_model_documentation',{topic:'spatial'});
  assert.match(spatial.text,/minimum_clearance/);
  assert.equal((await invoke(spatial.initialExample.tool,spatial.initialExample.arguments)).status,'pass');
  const room={id:'den',name:'Den',levelId:'entry',polygonMm:[[0,0],[5000,0],[5000,3200],[0,3200]]};
  const wall={id:'front',roomIds:['den'],startMm:[0,-50],endMm:[5000,-50],heightMm:2800,thicknessMm:100};
  const model={schemaVersion:1,levels:[{id:'entry',name:'Entry',elevationMm:0}],rooms:[room],walls:[wall],
    openings:[{id:'door',kind:'door',wallId:'front',offsetMm:500,widthMm:1000,sillMm:0,heightMm:2100}]};
  const state={model,design:{schemaVersion:1,geometryRevision:'measurements',instances:[]}};
  const wallQuery={type:'wall_runs',wallId:'front',bottomMm:0,topMm:700};
  const draft=await invoke('evaluate_project_edits',{state,queries:[wallQuery]});
  assert.equal(draft.status,'pass',JSON.stringify(draft));
  assert.deepEqual(draft.results[0].runs.map(r=>r.lengthMm),[500,3500]);
  assert.deepEqual((await invoke('list_branches')).branches,[]);
  const branch='main';
  const {revisionId}=await invoke('initialize_project',{branch,operationId:'seed',state});
  const asset={type:'add_catalog_asset',id:'seat',name:'Seat',widthMm:600,depthMm:600,heightMm:700};
  const place=(id,xMm)=>({type:'place_furniture',instance:{id,assetRevision:'seat',roomId:'den',xMm,yMm:1000,zMm:0,yawDeg:0}});
  const instanceIds=['left','right'],queries=[{type:'clearance',instanceIds}];
  const constraint={id:'passage',instanceIds,type:'minimum_clearance',priority:'required',source:'Household brief',minimumMm:900};
  const batch={branch,baseRevisionId:revisionId,edits:[asset,place('left',1000),place('right',3000),{type:'set_constraint',constraint}]};
  const reader=await connectRpc(request,cookie,'/mcp','turnkey:read');
  const checked=await call(reader,'evaluate_project_edits',{projectId,...batch,queries});
  assert.equal(checked.status,'pass',JSON.stringify(checked));
  assert.equal(checked.constraints[0].measurement.distanceMm,1400);
  assert.equal((await invoke('list_branches')).branches[0].headRevisionId,revisionId);
  const saved=await invoke('apply_project_edits',{...batch,operationId:'place'});
  assert.ok(saved.revisionId,JSON.stringify(saved));
  const baseRevisionId=saved.revisionId;
  const read=await invoke('query_geometry',{revisionId:baseRevisionId,queries:[...queries,{type:'relationships',wallId:'front'}]});
  assert.equal(read.results[0].distanceMm,1400);
  assert.deepEqual(read.results[1].openingIds,['door']);
  assert.deepEqual(read.constraints,checked.constraints);
  const context=await invoke('get_room_context',{revisionId:baseRevisionId,roomId:room.id});
  assert.deepEqual(context.constraints,checked.constraints);
  const move=(id,pose)=>({type:'move_furniture',id,pose});
  const edit={branch,baseRevisionId,edits:[move('left',{xMm:1800})]};
  const blocked=await invoke('evaluate_project_edits',{...edit,queries});
  assert.equal(blocked.status,'blocked');
  assert.equal(blocked.issues[0].kind,'constraint_violation');
  assert.equal(blocked.results[0].distanceMm,600);
  assert.equal(blocked.results[0].previousDistanceMm,1400);
  const resized=await invoke('evaluate_project_edits',{branch,baseRevisionId,edits:[
    {type:'resize_wall',id:'front',startMm:[0,50],endMm:[5000,50]},
    {type:'set_room_footprint',id:'den',polygonMm:[[0,100],[5000,100],[5000,3200],[0,3200]]},
  ]});
  assert.deepEqual(resized.changedRooms,[{roomId:'den',beforeAreaMm2:16000000,afterAreaMm2:15500000}]);
  assert.ok(resized.warnings.some(w=>w.kind==='unverified_boundary'));
  const rejected=await invoke('apply_project_edits',{...edit,operationId:'blocked'});
  assert.equal(rejected.error.details.kind,'constraint_violation');
  const advisory=await invoke('evaluate_project_edits',{...edit,edits:[...edit.edits,
    {type:'set_constraint',constraint:{...constraint,priority:'preferred'}}]});
  assert.equal(advisory.status,'warning');
  assert.equal(advisory.warnings[0].constraintId,'passage');
  const threshold=await invoke('evaluate_project_edits',{branch,baseRevisionId,edits:[move('left',{yMm:300})]});
  assert.equal(threshold.warnings[0].kind,'blocked_doorway');
  assert.equal((await invoke('list_branches')).branches[0].headRevisionId,baseRevisionId);
  assert.equal((await invoke('evaluate_project_edits',batch)).error.code,'branch_conflict');
  assert.equal((await invoke('evaluate_project_edits',{state,...edit})).error.code,'invalid_arguments');
  assert.equal((await invoke('query_geometry',{revisionId,queries:[{...wallQuery,topMm:0}]})).error.code,'invalid_arguments');
  assert.equal((await invoke('query_geometry',{revisionId,queries})).status,'incomplete');
  assert.equal((await invoke('evaluate_project_edits',{...edit,edits:[{...edit.edits[0],bogus:1}]})).error.code,'invalid_arguments');
  // Each alternative preserves 900 mm independently. Together the moves
  // leave only 400 mm. Keep main untouched until the conflict is resolved.
  await invoke('create_branch',{name:'option',fromRevisionId:baseRevisionId,operationId:'fork'});
  const left=await invoke('apply_project_edits',{branch,baseRevisionId,operationId:'left',edits:[move('left',{xMm:1500})]});
  const right=await invoke('apply_project_edits',{branch:'option',baseRevisionId,operationId:'right',edits:[move('right',{xMm:2500})]});
  const plan=await invoke('prepare_merge',{sourceBranch:'option',targetBranch:branch,
    expectedSourceHeadRevisionId:right.revisionId,expectedTargetHeadRevisionId:left.revisionId,operationId:'review'});
  assert.equal(plan.conflicts[0].kind,'constraint_violation');
  assert.equal(plan.conflicts[0].issues[0].measurement.distanceMm,400);
  assert.equal((await invoke('accept_proposal',{planId:plan.id,operationId:'invalid',summary:'Test blocked plan'})).error.code,'merge_blocked');
  const other=await connectRpc(request,await login('stranger'));
  assert.equal((await call(other,'evaluate_project_edits',{projectId,...edit})).error.code,'project_not_found');
  await settle();
});

test('one empty-account discovery covers a private proposal, decline and later decision, with optional rationale',async t=>{
  const {request,login,settle,restart}=homeApp(t);
  const owner=await connectRpc(request,await login('taylor'));
  const tools=new Map((await catalog(owner)).map(tool=>[tool.name,tool]));
  assert.equal(tools.has('commit_merge'),false);
  for (const name of ['accept_proposal','decline_proposal']) {
    const {properties,required}=tools.get(name).inputSchema;
    assert.ok(required.includes('summary'));
    assert.ok(!required.includes('rationale'));
    assert.match(properties.rationale.description,/encouraged/i);
  }
  const {projectId}=await call(owner,'create_home',{name:'Violet',slug:'violet',requestId:'new'});
  const use=(name,args={})=>{
    assert.ok(tools.has(name),name);
    return call(owner,name,{projectId,...args});
  };
  const {state}=setupArguments(null,{levelId:'attic',roomId:'library'});
  const {revisionId:base}=await use('initialize_project',{state,branch:'main',operationId:'first'});
  const addWindow=(branch,id,offsetMm)=>use('apply_project_edits',{branch,baseRevisionId:base,operationId:id,
    edits:[{type:'add_window',id,wallId:'library-wall-0',offsetMm,widthMm:800,heightMm:1200,sillMm:900}]});
  await use('create_branch',{fromRevisionId:base,name:'light',operationId:'fork'});
  const left=await addWindow('light','west',300);
  const right=await addWindow('main','east',2500);
  assert.deepEqual(await use('list_decisions'),{decisions:[]});
  const heads={sourceBranch:'light',targetBranch:'main',expectedSourceHeadRevisionId:left.revisionId,
    expectedTargetHeadRevisionId:right.revisionId};
  const first=await use('prepare_merge',{...heads,title:'Two windows',operationId:'offer'});
  const op={planId:first.id,summary:'Keep one window',operationId:'decline'};
  const message='Leave space for a bookcase.';
  await use('comment_proposal',{planId:first.id,operationId:'discuss',message});
  const revised=await use('prepare_merge',{...heads,previousPlanId:first.id,description:'Reconsider the shelves',operationId:'update'});
  assert.equal(revised.proposalId,first.id);
  assert.equal((await use('get_proposal',{planId:revised.id})).comments[0].planId,first.id);
  assert.equal((await use('accept_proposal',op)).error.code,'proposal_closed');
  assert.equal((await use('decline_proposal',op)).error.code,'proposal_closed');
  assert.equal((await use('prepare_merge',{...heads,previousPlanId:first.id,operationId:'late'})).error.code,'proposal_closed');
  op.planId=revised.id;
  for (const name of ['decline_proposal','accept_proposal']) {
    assert.equal((await use(name,{...op,summary:'  '})).error.code,'invalid_arguments');
  }
  assert.equal((await call(owner,'commit_merge',{projectId,planId:op.planId,operationId:'old'})).error.code,'invalid_arguments');
  const before=(await use('list_branches')).branches;
  const no=await use('decline_proposal',op);
  assert.equal(no.outcome,'declined');
  assert.ok(!('rationale' in no));
  assert.deepEqual(await use('decline_proposal',op),no);
  assert.deepEqual((await use('list_branches')).branches,before);
  assert.equal((await use('accept_proposal',{...op,operationId:'late-accept'})).error.code,'proposal_closed');
  const retry=await use('prepare_merge',{...heads,operationId:'reopen'});
  const yes={planId:retry.id,summary:'Add the second window',rationale:'  The shelves moved.  ',
    supersedesDecisionId:no.id,operationId:'accept'};
  const result=await use('accept_proposal',yes);
  assert.ok(result.decisionId);
  assert.deepEqual(await use('accept_proposal',yes),result);
  const revision=await use('get_project_revision',{revisionId:result.revisionId});
  assert.equal(revision.decisionId,result.decisionId);
  assert.deepEqual(revision.parentRevisionIds,[right.revisionId,left.revisionId]);
  await settle();
  restart(projectId);
  const {decisions}=await use('list_decisions');
  assert.deepEqual(decisions.map(d=>d.outcome),['accepted','declined']);
  assert.equal(decisions[0].rationale,'The shelves moved.');
  assert.equal(decisions[0].mergedRevisionId,result.revisionId);
  assert.equal(decisions[0].actor.id,'taylor');
  assert.equal(decisions[1].supersededById,result.decisionId);
  assert.deepEqual(await use('get_decision',{decisionId:no.id}),decisions[1]);
  assert.deepEqual((await use('list_proposals')).proposals.map(p=>p.status),['accepted','declined','superseded']);
  const outside=await connectRpc(request,await login('outside'));
  for (const name of ['list_proposals','list_decisions'])
    assert.equal((await call(outside,name,{projectId})).error.code,'project_not_found');
});

test('one empty-account catalog supports recalling and replacing individual choices across proposals',async t=>{
  const {request,login,settle,restart}=homeApp(t);
  const owner=await connectRpc(request,await login('sage'));
  const tools=new Map((await catalog(owner)).map(tool=>[tool.name,tool]));
  const invoke=async(name,args={})=>{
    const schema=tools.get(name)?.inputSchema;
    assert.ok(schema,name+' missing from initial discovery');
    for (const key of schema.required) assert.ok(Object.hasOwn(args,key),name+' requires '+key);
    for (const key of Object.keys(args)) assert.ok(schema.properties[key],name+'.'+key);
    const result=await call(owner,name,args);
    assert.ok(!result.error,name+' '+JSON.stringify(result.error));
    return result;
  };
  assert.deepEqual((await invoke('list_homes',{includeArchived:true})).homes,[]);
  for (const name of ['accept_proposal','decline_proposal']) {
    const {properties,required}=tools.get(name).inputSchema;
    const {choices}=properties;
    assert.ok(!required.includes('choices'));
    assert.equal(choices.minItems,1);
    assert.equal(choices.maxItems,50);
    assert.deepEqual(choices.items.required,['summary']);
    assert.match(choices.items.properties.rationale.description,/encouraged/i);
    for (const key of ['summary','rationale','objectIds','roomIds','supersedesChoiceIds'])
      assert.ok(choices.items.properties[key],name+' choice '+key);
    for (const key of ['supersedesDecisionIds','supersedesChoiceIds']) assert.equal(properties[key].type,'array');
  }
  const {projectId}=await invoke('create_home',{name:'Orchard',slug:'orchard',requestId:'create'});
  const use=(name,args={})=>invoke(name,{projectId,...args});
  for (const name of ['list_decisions','accept_proposal','decline_proposal']) {
    const docs=await use('get_model_documentation',{topic:'tool/'+name});
    assert.deepEqual(docs.inputSchema,tools.get(name).inputSchema);
  }

  const roomId='workshop';
  const {state}=setupArguments(null,{levelId:'loft',roomId});
  let {revisionId}=await use('initialize_project',{state,branch:'main',operationId:'survey'});
  const addWindow=(id,wall)=>({type:'add_window',id,wallId:roomId+'-wall-'+wall,offsetMm:400,widthMm:900,heightMm:1200,sillMm:800});
  const west=addWindow('west',3),east=addWindow('east',1);
  const propose=async(name,edits)=>{
    await use('create_branch',{name,fromRevisionId:revisionId,operationId:'branch-'+name});
    const change=await use('apply_project_edits',{branch:name,baseRevisionId:revisionId,edits,operationId:'edit-'+name});
    return use('prepare_merge',{sourceBranch:name,targetBranch:'main',expectedTargetHeadRevisionId:revisionId,
      expectedSourceHeadRevisionId:change.revisionId,operationId:'review-'+name});
  };
  const recall=async()=> (await use('get_room_context',{roomId,revisionId})).relatedDecisions;
  const history=async filters=>(await use('list_decisions',filters)).decisions.map(d=>d.id);
  const pair=await propose('both',[west,east]);
  assert.deepEqual(pair.relatedDecisions,[]);
  const declined=await use('decline_proposal',{planId:pair.id,operationId:'keep-walls',summary:'Keep both walls clear',choices:[
    {summary:'Keep the west wall clear',objectIds:['west'],rationale:'Space for shelving'},
    {summary:'Keep the east wall clear',objectIds:['east']},
  ]});
  const [shelf,bench]=declined.choices;
  assert.ok(shelf.id && bench.id && shelf.id!==bench.id);
  assert.deepEqual((await recall()).map(d=>d.id),[declined.id]);
  assert.deepEqual(await history({roomId,objectId:'west',branch:'main',outcome:'declined'}),[declined.id]);
  for (const filter of [{roomId:'other'},{objectId:'other'},{branch:'both'},{outcome:'accepted'}])
    assert.deepEqual(await history(filter),[]);

  // The agent only needs to reconsider the west wall for this proposal.
  const single=await propose('one',[west]);
  const inspected=await use('get_proposal',{planId:single.id});
  for (const {relatedDecisions} of [single,inspected]) {
    assert.deepEqual(relatedDecisions.map(d=>d.id),[declined.id]);
    assert.deepEqual(relatedDecisions[0].choices.map(c=>c.id),[shelf.id]);
    assert.equal(relatedDecisions[0].partialChoices,true);
    assert.equal(relatedDecisions[0].choices[0].rationale,'Space for shelving');
  }
  const first=await use('accept_proposal',{planId:single.id,operationId:'approve-west',summary:'Add a west window and move the shelves',
    choices:[{summary:'Add a west window',roomIds:[roomId],objectIds:['west'],supersedesChoiceIds:[shelf.id]}]});
  revisionId=first.revisionId;
  const original=await use('get_decision',{decisionId:declined.id});
  assert.equal(original.supersededById,undefined);
  assert.equal(original.choices[0].supersededById,first.decisionId);
  assert.equal(original.choices[1].supersededById,undefined);
  const remaining=(await recall()).find(d=>d.id===declined.id);
  assert.deepEqual(remaining.choices.map(c=>c.id),[bench.id]);

  const other=await propose('second',[east]);
  const second=await use('accept_proposal',{planId:other.id,operationId:'approve-east',summary:'Add daylight over the workbench',
    supersedesChoiceIds:[bench.id]});
  revisionId=second.revisionId;
  assert.deepEqual(await history({outcome:'accepted',objectId:'east'}),[second.decisionId]);
  const remove=await propose('workshop-storage',[west,east].map(({id})=>({type:'remove_opening',id})));
  assert.deepEqual(remove.relatedDecisions.map(d=>d.id).sort(),[first.decisionId,second.decisionId].sort());
  const final=await use('accept_proposal',{planId:remove.id,operationId:'switch',summary:'Keep both walls for storage',
    supersedesDecisionIds:[first.decisionId,second.decisionId]});
  revisionId=final.revisionId;
  await settle();
  restart(projectId);
  const active=await recall();
  assert.deepEqual(active.map(d=>d.id),[final.decisionId]);
  assert.ok(active[0].roomIds.includes(roomId));
  for (const id of ['west','east']) assert.ok(active[0].objectIds.includes(id));
  for (const decisionId of [first.decisionId,second.decisionId])
    assert.equal((await use('get_decision',{decisionId})).supersededById,final.decisionId);
});

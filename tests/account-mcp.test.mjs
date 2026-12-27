import test from 'node:test';
import assert from 'node:assert/strict';
import {createAccountMcpService} from '../server/account-mcp.mjs';
import {createProjectService} from '../server/project-api.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';
import {DesignError} from '../shared/design.mjs';

const origin = 'https://homes.example';
const north = {id:'pine-01', name:'Cottage', slug:'north'};
const south = {id:'dune-02', name:'Cottage', slug:'south'};
const other = {id:'bay-99', name:'Villa', slug:'bay'};

function fixture({manageHome, offline = new Set()} = {}) {
  const homes = {owner:[north,south], guest:[other], reader:[north], empty:[]};
  const calls = [], lookups = [], edits = [];
  const account = createAccountMcpService({
    manageHome,
    authenticate(request) {
      const token = request.headers.get('Authorization')?.slice(7);
      if (!Object.hasOwn(homes, token)) return null;
      return {actor:{id:token}, canWrite:token==='owner', homes:homes[token],
        supportsHomeManagement:Boolean(manageHome), canManageHomes:token==='owner' && Boolean(manageHome)};
    },
    toolGroup:id => id===north.id ? 'original' : 'native',
    async projectService(projectId, grant) {
      lookups.push(projectId);
      const project = createProjectService({
        store:{projectId, listBranches:() => [{name:'main',headRevisionId:projectId+'-head'}],
          createBranch(input) { edits.push({projectId,...input}); return {projectId, name:input.name}; }},
        authorize(req, {action}) {
          if (action==='write' && !grant.canWrite) throw new DesignError(403,'insufficient_scope','Write access required.');
          return {actor:grant.actor};
        },
        roomContext:projectId===north.id ? () => ({}) : undefined,
        renderRoom:projectId===south.id ? () => ({}) : undefined,
      });
      return {
        listTools:async () => {
          calls.push(projectId);
          if (offline.has(projectId)) throw Error('Unavailable home '+projectId);
          return [...project.listTools(), {name:'custom', inputSchema:{type:'object',properties:{}},
            annotations:{readOnlyHint:projectId===north.id}}];
        },
        execute(name, args, request, id) {
          if (name==='custom') return Response.json({jsonrpc:'2.0', id, result:{projectId}});
          return project.execute(name, args, request);
        },
      };
    },
  });
  function rpc(token, method, params={}, headers={}) {
    const request = new Request(origin+'/mcp', {method:'POST', headers:{
      'Content-Type':'application/json', Accept:'application/json, text/event-stream',
      Authorization:'Bearer '+token, ...headers,
    }, body:JSON.stringify({jsonrpc:'2.0',id:'rpc-7',method,params})});
    return handleProjectMcpRequest(request,account);
  }
  const call = (token,name,args={}) => rpc(token,'tools/call',{name,arguments:args});
  return {rpc, call, homes, calls, lookups, edits};
}
const content = async response => (await (await response).json()).result.structuredContent;

test('account discovery uses one catalog per backend and keeps home IDs out of cached schemas', async () => {
  const {rpc, call, calls, homes} = fixture();
  const init = await rpc('owner','initialize',{clientInfo:{name:'test',version:'1'},protocolVersion:'2025-06-18',capabilities:{}});
  const {instructions} = (await init.json()).result;
  assert.match(instructions, /cannot place orders, process payments or arrange delivery/);
  assert.match(instructions, /Do not request payment details or shipping addresses/);
  assert.match(instructions, /list_homes/);
  homes.owner.push({id:'loft-03',name:'Loft',slug:'loft'});
  const {tools,_meta} = (await (await rpc('owner','tools/list')).json()).result;
  assert.equal(_meta['turnkey.place/catalog'].scope,'account');
  assert.equal(_meta['turnkey.place/catalog'].producer,'app');
  assert.deepEqual(calls,[north.id,south.id]);
  assert.equal(new Set(tools.map(t => t.name)).size, tools.length);
  for (const name of ['get_room_context','render_room','list_homes','get_model_documentation'])
    assert.ok(tools.some(t => t.name===name));
  assert.ok(tools.every(t => t.title));
  assert.ok(tools.filter(t => t.name!=='list_homes').every(t =>
    t.inputSchema.required.includes('projectId') && t.inputSchema.properties.projectId.type==='string'));
  for (const home of [...homes.owner, other]) assert.ok(!JSON.stringify(tools).includes(home.id));
  const scopes = name => tools.find(t => t.name===name).securitySchemes[0].scopes;
  assert.deepEqual(scopes('list_homes'), ['turnkey:read']);
  assert.deepEqual(scopes('custom'), ['turnkey:read','turnkey:write']);
  const doc=await content(call('owner','get_model_documentation',{projectId:north.id,topic:'tool/get_room_context'}));
  assert.deepEqual(doc.inputSchema,tools.find(t=>t.name==='get_room_context').inputSchema);
  const absent=await content(call('owner','get_model_documentation',{projectId:south.id,topic:'tool/get_room_context'}));
  assert.equal(absent.error.code,'unknown_topic');
  const empty = await rpc('empty','tools/list');
  assert.deepEqual((await empty.json()).result.tools.map(tool=>tool.name), ['list_homes']);
});

test('account tools remain available through partial and complete project catalog outages', async t => {
  const offline = new Set([north.id]);
  const warn = t.mock.method(console,'warn',()=>{});
  const manageHome = t.mock.fn(async () => ({project:north}));
  const {rpc,call} = fixture({manageHome,offline});
  async function discover() {
    const response = await rpc('owner','tools/list');
    assert.equal(response.status,200);
    const {tools,_meta} = (await response.json()).result;
    assert.equal(_meta['turnkey.place/catalog'].toolCount,tools.length);
    return tools.map(tool=>tool.name);
  }
  const partial = await discover();
  assert.ok(partial.includes('archive_home') && partial.includes('render_room'));
  assert.ok(!partial.includes('get_room_context'));
  offline.add(south.id);
  const onlyAccount = await discover();
  assert.ok(onlyAccount.includes('list_homes') && onlyAccount.includes('restore_home'));
  assert.ok(!onlyAccount.includes('render_room'));
  const args = {projectId:north.id};
  assert.equal((await content(call('owner','archive_home',args))).projectId,north.id);
  assert.deepEqual(manageHome.mock.calls[0].arguments,['owner','archive_home',args]);
  offline.clear();
  const recovered = await discover();
  assert.ok(recovered.includes('render_room') && recovered.includes('get_room_context'));
  assert.deepEqual(warn.mock.calls.map(call=>call.arguments),[
    [{event:'project_catalog_unavailable',groups:1}],
    [{event:'project_catalog_unavailable',groups:2}],
  ]);
});

test('update_home advertises a flat object and requires at least one changed field', async () => {
  const manageHome = async (subject,action,fields) => ({project:{...north,...fields}});
  const {rpc,call} = fixture({manageHome});
  const {tools} = (await (await rpc('owner','tools/list')).json()).result;
  const {inputSchema} = tools.find(tool=>tool.name==='update_home');
  assert.deepEqual(inputSchema.required,['projectId']);
  assert.equal(inputSchema.minProperties,2);
  assert.equal(inputSchema.additionalProperties,false);
  for (const keyword of ['anyOf','oneOf','allOf']) assert.ok(!Object.hasOwn(inputSchema,keyword));
  const update = fields => content(call('owner','update_home',{projectId:north.id,...fields}));
  assert.equal((await update({})).error.code,'invalid_arguments');
  assert.equal((await update({name:'Villa'})).name,'Villa');
  assert.equal((await update({slug:'villa'})).slug,'villa');
});

test('list_homes isolates accounts and returns only home names, URLs and identifiers', async () => {
  const {call, rpc, lookups} = fixture();
  const lists = await Promise.all(['owner','guest','empty'].map(token => content(call(token,'list_homes'))));
  assert.deepEqual(lists, [[north,south],[other],[]].map(rows=>({homes:rows.map(({id,name,slug})=>
    ({projectId:id,name,slug,url:origin+'/'+slug}))})));
  assert.equal((await content(call('owner','list_homes',{actor:'guest'}))).error.code,'invalid_arguments');
  assert.equal((await rpc('none','tools/list')).status,401);
  assert.equal((await rpc('owner','tools/list',{}, {Origin:'https://other.example'})).status,403);
  assert.equal((await rpc('owner','tools/list',{}, {Origin:'null'})).status,403);
  assert.deepEqual(lookups,[]);
});

test('project calls require a current membership and explicit ID even with only one home', async () => {
  const {call, homes, calls, lookups} = fixture();
  for (const id of [undefined, null, '', '  ', [north.id]]) {
    const result = await content(call('reader','list_branches',{projectId:id}));
    assert.equal(result.error.code,'invalid_arguments');
  }
  const unavailable = await content(call('owner','list_branches',{projectId:other.id}));
  assert.equal(unavailable.error.code, 'project_not_found');
  assert.deepEqual(await content(call('owner','list_branches',{projectId:'no-such-home'})), unavailable);
  assert.deepEqual(lookups,[]);
  for (const home of [south,north]) {
    const result = await content(call('owner','list_branches',{projectId:home.id}));
    assert.equal(result.branches[0].headRevisionId,home.id+'-head');
  }
  homes.owner = [south];
  assert.deepEqual(await content(call('owner','list_branches',{projectId:north.id})), unavailable);
  assert.deepEqual(lookups,[south.id,north.id]);
  assert.deepEqual(calls,[]);
  const forwarded = await call('owner','custom',{projectId:south.id});
  assert.deepEqual(await forwarded.json(), {jsonrpc:'2.0',id:'rpc-7',result:{projectId:south.id}});
});

test('the selected service receives the account actor and enforces write access', async () => {
  const {call, edits} = fixture();
  const args = {projectId:north.id,name:'garden',fromRevisionId:'seed',operationId:'op-1'};
  assert.equal((await call('reader','create_branch',args)).status,403);
  assert.equal((await content(call('owner','create_branch',{...args,actor:'guest'}))).error.code,'invalid_arguments');
  assert.deepEqual(edits,[]);
  assert.deepEqual(await content(call('owner','create_branch',args)),{projectId:north.id,name:'garden'});
  assert.deepEqual(edits,[{...args,actor:{id:'owner'}}]);
});

test('mixed coordinator versions keep geometry-only setup discoverable in either home order',async()=>{
  const account=createAccountMcpService({
    projectService:id=>({listTools:()=>[{
      name:'initialize_project',annotations:{readOnlyHint:false},
      inputSchema:{type:'object',properties:{state:{type:'object'},floorPlan:{type:'object'}},
        required:id===north.id?['state','floorPlan']:['state']},
    }]}),
  });
  for (const homes of [[north,south],[south,north]]) {
    const tools=await account.listTools(new Request(origin+'/mcp'),{homes});
    assert.deepEqual(tools.find(tool=>tool.name==='initialize_project').inputSchema.required,['projectId','state']);
  }
});

test('mixed coordinator versions preserve the optional strict save guard in either discovery order',async()=>{
  const account=createAccountMcpService({
    projectService:id=>({listTools:()=>[{
      name:'apply_project_edits',annotations:{readOnlyHint:false},
      inputSchema:{type:'object',properties:{
        ...(id===south.id && {expectedHeadRevisionId:{type:'string'}}),
        edits:{type:'array',items:{oneOf:[{properties:{type:{const:'move_furniture'}}}]}},
      }},
    }]}),
  });
  for (const homes of [[north,south],[south,north]]) {
    const tools=await account.listTools(new Request(origin+'/mcp'),{homes});
    const tool=tools.find(tool=>tool.name==='apply_project_edits');
    assert.deepEqual(tool.inputSchema.properties.expectedHeadRevisionId,{type:'string'});
  }
});

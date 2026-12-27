import pkg from '../package.json' with {type:'json'};
import {catalogMetadata} from '../server/mcp-catalog.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {serveAccountMcp} from '../hosted/worker-account-mcp.mjs';
import {serveProjectRenderMcp} from '../hosted/worker-render-mcp.mjs';
import {parseView} from '../shared/render-view.mjs';
import {connectRpc, homeApp, origin} from './fixtures/home-app.mjs';
import {pngBase64, setupArguments} from './fixtures/native-home.mjs';

const call = async (rpc,name,args) => {
  const response = await rpc('tools/call',{name, arguments:args});
  assert.equal(response.status,200);
  const {result} = await response.json();
  assert.deepEqual(JSON.parse(result.content[0].text),result.structuredContent);
  return result;
};

test('account documentation applies rendering, account and workflow changes in a single coordinator response read', async t => {
  const {directory,env,request,login} = homeApp(t);
  const rpc = await connectRpc(request,await login('ash'));
  const {project} = await directory.changeHome('ash','create',{name:'Barn',slug:'barn',requestId:'barn'});
  env.BROWSER = {};
  const read = t.mock.method(Response.prototype,'json');
  const reply = await rpc('tools/call',{name:'get_model_documentation',arguments:{projectId:project.id}});
  assert.equal(read.mock.callCount(),1);
  const {result} = await reply.json();
  const doc = result.structuredContent;
  assert.deepEqual(JSON.parse(result.content[0].text), doc);
  assert.ok(doc.capabilities.renderView);
  assert.ok(doc.workflows.some(group => group.tools.includes('render_view')));
  assert.ok(doc.workflows.some(group => group.tools.includes('list_homes')));
  assert.ok(!doc.tools.some(tool => tool.name === 'get_project_session'));
});

test('render_view is opt-in and available with read access on account and project connectors', async t => {
  const {directory,env,request,login,settle} = homeApp(t);
  const cookie = await login('inez');
  const {id:projectId} = (await directory.changeHome('inez','create',{name:'Cove',slug:'cove',requestId:'cove'})).project;
  const editor = await connectRpc(request,cookie);
  assert.ok(!(await (await editor('tools/list')).json()).result.tools.some(tool=>tool.name==='render_view'));
  const image = await call(editor,'upload_floor_plan',{projectId,pngBase64});
  const setup = await call(editor,'initialize_project',{projectId,
    ...setupArguments(image.structuredContent.id,{roomId:'conservatory',levelId:'terrace'})});
  const {revisionId} = setup.structuredContent;
  await settle();
  const args = {projectId,revisionId};
  assert.equal((await call(editor,'render_view',args)).structuredContent.error.code,'unsupported_tool');
  const captured = [];
  const coordinator = env.PROJECTS.get(env.PROJECTS.idFromName(projectId));
  const jpeg = Uint8Array.of(255,216,255,217);
  function render(bindings,project,selected,revision,view) {
    assert.equal(bindings,env);
    assert.equal(selected,coordinator);
    assert.equal(project,projectId);
    assert.equal(revision,revisionId);
    captured.push(view);
    if (view.scope==='room/missing') return new Response('Internal details',{status:404});
    return new Response(jpeg,{headers:{'Content-Type':'image/jpeg'}});
  }
  env.BROWSER = {};
  const scoped = '/api/projects/'+projectId+'/mcp';
  const withRenderer = (path,init) => {
    // Only substitute the renderer on image calls. Exercise the hosted Worker
    // entry point for OAuth, setup, discovery and documentation.
    if (init?.method!=='POST' || typeof init.body!=='string' ||
        JSON.parse(init.body).params?.name!=='render_view') return request(path,init);
    const req = new Request(new URL(path,origin),init);
    const url = new URL(req.url);
    if (url.pathname==='/mcp') return serveAccountMcp(req,env,directory,render);
    if (url.pathname===scoped)
      return serveProjectRenderMcp(req,env,projectId,coordinator,r=>coordinator.fetch(r),render);
    return request(path,init);
  };
  const account = await connectRpc(withRenderer,cookie,'/mcp','turnkey:read');
  const project = await connectRpc(withRenderer,cookie,scoped,'turnkey:read');
  for (const rpc of [account,project]) {
    const {tools,_meta} = (await (await rpc('tools/list')).json()).result;
    assert.deepEqual(_meta,await catalogMetadata(tools,rpc===account?'account':'project','app'));
    const tool = tools.find(t=>t.name==='render_view');
    assert.deepEqual(tool.securitySchemes,[{type:'oauth2',scopes:['turnkey:read']}]);
    assert.equal(tool.inputSchema.properties.projectId.const,rpc===project?projectId:undefined);
    assert.deepEqual(tool.inputSchema.required,['projectId','revisionId']);
    assert.equal(tool.inputSchema.additionalProperties,false);
    const index = (await call(rpc,'get_model_documentation',args)).structuredContent;
    assert.equal(index.appVersion,pkg.version);
    assert.equal(index.coordinatorVersion,pkg.version);
    assert.equal(index.editPath,'typed');
    for (const name of ['render_view','apply_project_edits','get_model_documentation','list_branches']) {
      const doc = (await call(rpc,'get_model_documentation',{...args,topic:'tool/'+name})).structuredContent;
      assert.equal(doc.editPath,'typed');
      assert.deepEqual(doc.inputSchema,tools.find(t=>t.name===name).inputSchema);
    }
    const openings = (await call(rpc,'get_model_documentation',{...args,topic:'wall_openings'})).structuredContent;
    const door=op=>op.properties.type.const==='add_door';
    const batch=tools.find(t=>t.name==='apply_project_edits');
    const opening=openings.tools.find(t=>t.name===batch.name).operations.find(door);
    assert.ok(opening);
    assert.deepEqual(opening,batch.inputSchema.properties.edits.items.oneOf.find(door));
    assert.ok(index.capabilities.renderView && index.topics.includes('render_view'));
    assert.ok(index.tools.some(t=>t.name==='render_view'));
    const topic = (await call(rpc,'get_model_documentation',{projectId,topic:'render_view'})).structuredContent;
    assert.equal(topic.topic,'render_view');
    assert.match(topic.text,/level\/<levelId>/);
    const room = {scope:'room/conservatory',angle:315,zoom:1.5,width:1280};
    for (const options of [{}, room, {scope:'level/terrace'}]) {
      const result = await call(rpc,'render_view',{...args,...options});
      const view = {scope:'house',angle:0,zoom:1,width:640,...options};
      assert.deepEqual(result.structuredContent,{...args,...view,height:view.width*3/4,mimeType:'image/jpeg'});
      assert.deepEqual(captured.pop(),view);
      assert.deepEqual(result.content[1],{type:'image',data:Buffer.from(jpeg).toString('base64'),mimeType:'image/jpeg'});
    }
    for (const invalid of [{angle:'45'},{width:800},{scope:'wall/conservatory/east'},{zoom:0},{outputId:'spoof'},
      {branch:'main'},{workingCopyId:'private'},{revisionId:''},{projectId:'another'}]) {
      assert.equal((await call(rpc,'render_view',{...args,...invalid})).isError,true);
    }
    assert.equal(captured.length,0);
    const unavailable = await call(rpc,'render_view',{...args,scope:'room/missing'});
    assert.equal(unavailable.structuredContent.error.code,'render_unavailable');
    assert.ok(!JSON.stringify(unavailable).includes('Internal details'));
    captured.length = 0;
  }
  // Complete the unmodified hosted OAuth -> coordinator -> storage -> Browser
  // Run path. Only Cloudflare bindings are represented by fixture data here.
  let scripts=0;
  env.APP_ASSETS={fetch:async()=>new Response('renderer')};
  env.BROWSER={script:async()=>{
    scripts++;
    return Response.json({success:true,result:'/9j/4AAQSkZJRgABAQEAAAAAAAD/2Q=='});
  }};
  for (const endpoint of ['/mcp',scoped]) {
    const rpc=await connectRpc(request,cookie,endpoint,'turnkey:read');
    const image=await call(rpc,'render_view',{...args,scope:'room/conservatory'});
    assert.equal(image.isError,false,JSON.stringify(image));
    assert.equal(image.content[1].type,'image');
    assert.equal(image.resultType,undefined);

    const version = '2026-07-28';
    const modern = (method, params = {}, overrides = {}) => rpc(method, {
      _meta:{'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientCapabilities':{}},
      ...params,
    }, endpoint, {
      'MCP-Protocol-Version':version, 'Mcp-Method':method, ...(params.name && {'Mcp-Name':params.name}), ...overrides,
    });
    const {result:list} = await (await modern('tools/list')).json();
    assert.ok(list.tools.some(tool => tool.name === 'render_view'));
    const doc = await call(modern,'get_model_documentation',{...args,topic:'tool/render_view'});
    assert.equal(doc.structuredContent.name,'render_view');
    const view = await call(modern,'render_view',{...args,scope:'room/conservatory'});
    assert.equal(view.isError,false);
    assert.deepEqual(view.content,image.content);
    const error = await call(modern,'render_view',{...args,width:12});
    assert.equal(error.isError,true);
    for (const result of [list,doc,view,error]) {
      assert.equal(result.resultType,'complete');
      assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].version,pkg.version);
    }
    // Rewriting render_view for the authorization read must never turn a
    // mismatched tool header into a valid request for get_project_revision.
    const query = {name:'render_view',arguments:args};
    const bad = await modern('tools/call',query,{'Mcp-Name':'get_project_revision'});
    assert.equal(bad.status,400);
    assert.equal((await bad.json()).error.code,-32020);
    const missing = await modern('tools/call',{...query,_meta:{}});
    assert.equal(missing.status,400);
    assert.equal((await missing.json()).error.code,-32602);
  }
  assert.equal(scripts,1,'both connectors share one authorized, immutable image');
  const query = {name:'render_view',arguments:args};
  assert.equal((await account('tools/call',query,scoped)).status,401);
  assert.equal((await project('tools/call',query,'/mcp')).status,401);
  directory.revoke('inez',projectId);
  assert.equal((await call(account,'render_view',args)).structuredContent.error.code,'project_not_found');
  assert.ok([401,403].includes((await project('tools/call',query)).status));
  assert.equal(captured.length,0);
});

test('legacy authority must authorize the exact project and revision before a render', async () => {
  const args = {projectId:'harbor',revisionId:'saved-a'};
  const url = origin+'/api/mcp';
  const body = {jsonrpc:'2.0',id:'q',method:'tools/call',params:{name:'render_view',arguments:args}};
  const request = () => new Request(url,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer reader'},
    body:JSON.stringify(body)});
  const run = response => serveProjectRenderMcp(request(),{BROWSER:{}},'harbor',{},async req=>{
    assert.equal(req.url,url);
    assert.equal(req.headers.get('Authorization'),'Bearer reader');
    assert.deepEqual((await req.json()).params,{name:'get_project_revision',arguments:args});
    return response;
  },()=>assert.fail('No render allowed'));
  const denied = new Response(null,{status:403,headers:{'WWW-Authenticate':'Bearer'}});
  assert.equal(await run(denied),denied);
  for (const revision of [{projectId:'other',id:'saved-a'},{projectId:'harbor',id:'saved-b'},{}]) {
    const response = await run(Response.json({jsonrpc:'2.0',id:'q',result:{isError:false,structuredContent:revision}}));
    assert.equal((await response.json()).result.structuredContent.error.code,'revision_unavailable');
  }
});

test('HTTP and MCP share bounded, strict camera options', () => {
  for (const options of [null,[],{scope:'house/'},{scope:'room/'},{scope:'level/ '},{scope:'room/foo/bar'},
      {angle:360},{width:'640'},{angle:2.5},{zoom:1.25},{constructor:'x'},{toString:42}]) {
    assert.throws(()=>parseView(options),{code:'invalid_arguments'});
  }
});

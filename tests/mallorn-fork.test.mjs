import assert from 'node:assert/strict';
import test from 'node:test';
import {sampleApartment} from '../hosted/public-model.mjs';
import {createAppAssets} from '../hosted/worker-app-assets.mjs';
import {connectRpc, homeApp, origin} from './fixtures/home-app.mjs';

const starter = {name:'Rowan House',slug:'rowan',requestId:'copy-1',template:'mallorn-house'};
const setup = '/new?template=mallorn-house&layout=fireside';
const publicPath = '/projects/mallorn-house';

function fixture(t) {
  const app = homeApp(t);
  const bytes = Buffer.from(JSON.stringify(sampleApartment()));
  app.env.APP_ASSETS = createAppAssets({'/app/sample-apartment.json':{
    body:bytes.toString('base64'), size:bytes.length, etag:'example',
  }});
  const post = (Cookie, input = starter, Origin = origin) => app.request('/api/homes/regional',{
    method:'POST',headers:{Cookie,Origin,'Content-Type':'application/json'},body:JSON.stringify(input),
  });
  return {...app,post};
}

test('only a signed-in same-origin POST can create a copy from the packaged project',async t=>{
  const {request,login,env,directory,post} = fixture(t);
  const cookie = await login('owner');
  const get = path=>request(path,{headers:{Cookie:cookie}});
  const html = await (await request(publicPath)).text();
  assert.match(html,/Make a copy/);
  const shared=await (await request(publicPath+'?layout=table-for-eight&projectId=unrelated')).text();
  assert.match(shared,/href="\/new\?template=mallorn-house&amp;layout=table-for-eight"/);
  assert.doesNotMatch(shared,/unrelated/);
  assert.equal(await (await get(publicPath)).text(),html);
  assert.match(await (await get(setup)).text(),/Create private copy/);
  assert.equal((await get(setup+'&layout=table-for-eight')).status,404);
  assert.equal((await post('')).status,403);
  assert.equal((await post(cookie,starter,'https://other.example')).status,403);
  for (const invalid of [{template:'private'},{layout:'unknown'},{template:undefined,layout:'fireside'}])
    assert.equal((await post(cookie,{...starter,...invalid})).status,400);
  env.ALLOW_CREATION=false;
  assert.doesNotMatch(await (await request(publicPath)).text(),/Make a copy/);
  assert.equal((await get(setup)).status,404);
  assert.equal((await post(cookie)).status,404);
  env.ALLOW_CREATION=true;
  const assets=env.APP_ASSETS;
  env.APP_ASSETS=createAppAssets({});
  assert.equal((await post(cookie)).status,503);
  assert.deepEqual(directory.homes('owner'),[]);
  env.APP_ASSETS=assets;

  const failure=t.mock.method(env.PROJECT_ASSETS,'put',async()=>{throw Error('Offline');});
  assert.equal((await post(cookie)).status,503);
  assert.deepEqual(directory.homes('owner'),[]);
  const recovery=await (await get(setup)).text();
  assert.match(recovery,/data-copy-request="copy-1"/);
  assert.match(recovery,/value="Rowan House" readonly/);
  assert.match(recovery,/value="rowan" readonly/);
  failure.mock.restore();
  // Only packaged data and the authenticated owner can populate the project.
  const result=await post(cookie,{...starter,bundle:{},subject:'another',id:'original'});
  assert.equal(result.status,200);
  assert.deepEqual(await result.json(),{url:'/rowan'});
  const {id}=directory.projectBySlug('rowan');
  assert.notEqual(id,'original');
  assert.equal(directory.membership('owner',id).role,'owner');
  assert.deepEqual(await (await post(cookie)).json(),{url:'/rowan'});
  assert.equal(directory.homes('owner').length,1);
  assert.equal((await post(cookie,{...starter,layout:'table-for-eight'})).status,409);
  assert.doesNotMatch(await (await get(setup)).text(),/copy-1/);
});

test('a second owner can save a browser layout on protected main while editors and reviewers cannot',async t=>{
  const {request,login,env,directory,settle,restart}=homeApp(t);
  const home=directory.registerHome({id:'ivy',name:'Ivy House',slug:'ivy',members:[
    {subject:'primary',role:'owner'},{subject:'second',role:'owner'},
    {subject:'editor',role:'editor'},{subject:'reader',role:'reviewer'},
  ]});
  const coordinator=env.PROJECTS.get(env.PROJECTS.idFromName(home.id));
  const {revisionId}=await coordinator.provisionMallornProject(home,{subject:'primary',bundle:sampleApartment()});
  await settle();
  env.DESIGN_REQUEST_OWNERS={[home.id]:'primary'};
  restart(home.id);
  const save=async(subject,alternative='')=>request('/api/projects/ivy/review-layout/save',{
    method:'POST',headers:{Cookie:await login(subject),Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({branch:'main',revisionId,alternative,operationId:crypto.randomUUID(),imports:[],
      edits:[{type:'move_furniture',id:'sofa',pose:{xMm:2200}}]}),
  });
  assert.equal((await save('reader')).status,403);
  assert.equal((await save('editor')).status,403);
  assert.equal((await save('editor','Study')).status,200);
  const saved=await save('second');
  await settle();
  assert.equal(saved.status,200);
  const result=await saved.json();
  assert.equal(result.branch,'main');
  assert.notEqual(result.revisionId,revisionId);
});

test('account MCP advertises the optional template, creates a private model and edits only that copy',async t=>{
  const {request,login,env,directory,settle} = fixture(t);
  const owner=await login('robin');
  const rpc=await connectRpc(request,owner);
  const tools=async()=> (await (await rpc('tools/list')).json()).result.tools;
  const call=async(name,args)=> (await (await rpc('tools/call',{name,arguments:args})).json()).result.structuredContent;
  const create=async()=> (await tools()).find(tool=>tool.name==='create_home');
  const {inputSchema}=await create();
  assert.deepEqual(inputSchema.properties.template.enum,['mallorn-house']);
  assert.deepEqual(inputSchema.properties.layout.enum,['fireside','table-for-eight']);
  assert.ok(inputSchema.properties.region.enum.includes('weur'));
  for (const invalid of [{template:'other'},{layout:'other'},{template:undefined,layout:'fireside'},{bundle:{}}])
    assert.equal((await call('create_home',{...starter,...invalid})).error.code,'invalid_arguments');
  const get=t.mock.method(env.PROJECTS,'get');
  const copy={...starter,region:'weur'};
  const {projectId,url}=await call('create_home',copy);
  assert.equal(url,origin+'/rowan');
  const first=get.mock.calls.find(call=>call.arguments[0].name===projectId);
  assert.deepEqual(first.arguments[1],{locationHint:'weur'});
  assert.equal((await call('create_home',copy)).projectId,projectId);
  assert.deepEqual((await call('get_model_documentation',{projectId,topic:'tool/create_home'})).inputSchema,inputSchema);
  const [{headRevisionId}]=(await call('list_branches',{projectId})).branches;
  assert.ok(headRevisionId);
  const {revisionId}=await call('apply_project_edits',{projectId,operationId:'my-sofa',branch:'main',
    baseRevisionId:headRevisionId,edits:[{type:'move_furniture',id:'sofa',pose:{xMm:2200}}]});
  assert.ok(revisionId && revisionId!==headRevisionId);
  await settle();
  const catalog='/api/projects/'+projectId+'/review-layout/catalog?revision='+revisionId;
  const {design}=await (await request(catalog,{headers:{Cookie:owner}})).json();
  assert.equal(design.instances.find(row=>row.id==='sofa').xMm,2200);
  const demo=await (await request('/app/sample-apartment.json')).json();
  assert.equal(demo.state.design.instances.find(row=>row.id==='sofa').xMm,2190);
  for(const Cookie of ['',await login('other')]) {
    assert.equal((await request(url,{headers:{Cookie}})).status,404);
    assert.equal((await request(catalog,{headers:{Cookie}})).status,401);
  }
  const auth=directory.authorizeAccount.bind(directory);
  t.mock.method(directory,'authorizeAccount',async(...args)=>({...await auth(...args),supportsMallorn:undefined}));
  assert.equal((await create()).inputSchema.properties.template,undefined);
  assert.equal((await call('create_home',{...starter,slug:'other',requestId:'other'})).error.code,'invalid_arguments');
  env.ALLOW_CREATION=false;
  assert.equal(await create(),undefined);
});

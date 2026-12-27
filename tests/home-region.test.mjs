import assert from 'node:assert/strict';
import test from 'node:test';
import {fetchProject} from '../hosted/worker.mjs';
import {sampleApartment} from '../hosted/public-model.mjs';
import {mcpVersion} from '../server/mcp-catalog.mjs';
import {createHomeDirectory} from '../server/home-directory.mjs';
import {accountSessionDigest} from '../server/account-google.mjs';
import {connectRpc, homeApp, origin} from './fixtures/home-app.mjs';

const claim = {name:'Fir house', slug:'fir', requestId:'first'};
async function browser(t) {
  const app = homeApp(t);
  const cookie = await app.login('owner');
  // Cloudflare supplies cf on the incoming Request, separately from the body.
  // https://developers.cloudflare.com/workers/runtime-apis/request/#incomingrequestcfproperties
  const create = (input, cf) => {
    const request = new Request(origin+'/api/homes/regional', {method:'POST', body:JSON.stringify(input),
      headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json'}});
    if (cf) Object.defineProperty(request, 'cf', {value:cf});
    return fetchProject(request,app.env);
  };
  return {...app,create,cookie};
}

test('browser creation uses a coarse fallback only on the first project lookup', async t => {
  const {create,directory,env,request,cookie,directoryStorage:{sql}} = await browser(t);
  const get = t.mock.method(env.PROJECTS, 'get');
  // https://developers.cloudflare.com/durable-objects/reference/data-location/#provide-a-location-hint
  const cases = [
    [{continent:'NA',longitude:'-122.4'}, 'wnam'], [{continent:'NA',longitude:'-73.9'}, 'enam'],
    [{continent:'EU',longitude:'-0.1'}, 'weur'], [{continent:'EU',longitude:'24.6'}, 'eeur'],
    [{continent:'AS',country:'JP'}, 'apac-ne'], [{continent:'AS',country:'SG'}, 'apac-se'],
    [{continent:'AS',country:'IN'}, 'apac'], [{continent:'AS',country:'AE'}, 'me'],
    [{continent:'OC'}, 'oc'], [{continent:'AF'}, 'afr'], [{continent:'SA'}, 'sam'],
    [{continent:'NA',longitude:null}], [{continent:'NA',longitude:' '}], [{continent:'EU',longitude:'181'}],
    [{continent:'NA'}], [{continent:'NA',longitude:'0x12'}], [{continent:'XX'}], [undefined],
  ];
  for (const [index,[cf,expected]] of cases.entries()) {
    const slug = 'fir-'+index;
    const input = {...claim,slug,requestId:slug,automaticRegion:'sam',locationHint:'sam'};
    assert.deepEqual(await (await create(input,cf)).json(),{url:'/'+slug});
    const home = directory.projectBySlug(slug);
    const calls = () => get.mock.calls.filter(call => call.arguments[0].name === home.id);
    assert.equal(calls().length,1);
    assert.deepEqual(calls()[0].arguments.slice(1),[{locationHint:expected ?? 'wnam'}]);
    assert.equal((await create(input,{continent:'OC'})).status,200);
    assert.equal(calls().length,1);
    const opened = await request('/'+slug,{headers:{Cookie:cookie}});
    assert.equal(opened.headers.get('X-Turnkey-Model'),'empty');
    assert.equal(calls().at(-1).arguments.length,1);
  }
  assert.deepEqual([...sql.exec('SELECT * FROM home_regions WHERE region IS NOT NULL')],[]);
});

test('explicit selection wins, rejects invalid values before claiming, and stays out of the project', async t => {
  const {create,directory,env,directoryStorage:{sql}} = await browser(t);
  const get = t.mock.method(env.PROJECTS, 'get');
  const cf = {continent:'OC'};
  for (const region of [null,[],['oc'],1,'','toString','__proto__','WNAM','London','90210']) {
    assert.equal((await create({...claim,region},cf)).status,400);
  }
  assert.equal(get.mock.callCount(),0);
  assert.equal([...sql.exec('SELECT * FROM home_claims')].length,0);
  const input = {...claim,region:'weur'};
  assert.deepEqual(await (await create(input,cf)).json(),{url:'/fir'});
  assert.deepEqual(get.mock.calls[0].arguments[1],{locationHint:'weur'});
  const home = directory.projectBySlug('fir');
  assert.deepEqual(home,{id:home.id, name:claim.name,slug:claim.slug,publicBranches:[]});
  assert.deepEqual(directory.homes('owner'),[{id:home.id,name:claim.name,slug:claim.slug}]);
  assert.equal((await create({...input,region:'oc'},cf)).status,409);
  assert.equal((await create(claim,cf)).status,409);
  assert.equal((await create(input)).status,200);
  assert.equal(get.mock.callCount(),1);
});

test('a directory rollback after discovery rejects regional browser and MCP writes before reservation', async t => {
  const {create, request, cookie, directory, env, directoryStorage:{sql}, settle} = await browser(t);
  env.APP_ASSETS = {fetch:() => Response.json(sampleApartment())};
  const rpc = await connectRpc(request, cookie);
  const page = await (await request('/new',{headers:{Cookie:cookie}})).text();
  assert.match(page, /data-onboarding="create-regional"/);
  assert.match(page, /action="\/api\/homes\/regional"/);
  const tools = (await (await rpc('tools/list')).json()).result.tools;
  assert.ok(tools.find(tool => tool.name === 'create_home').inputSchema.properties.region);

  // v0.64 accepts legacy actions, silently discarding extra fields, and
  // rejects unknown actions. Never retry a regional request on the old path.
  const get = t.mock.method(env.PROJECTS, 'get');
  const change = directory.changeHome.bind(directory);
  const legacy = t.mock.method(directory, 'changeHome', (subject, action, input, credential) => {
    if (!['create','createFromMcp','forkMallorn','forkMallornFromMcp'].includes(action))
      return {status:400, error:'Unknown action.'};
    const {region,automaticRegion,...fields} = input;
    return change(subject, action, fields, credential);
  });
  for (const fields of [{},{template:'mallorn-house'}]) {
    const input = {...claim,...fields,region:'weur'};
    assert.equal((await create(input)).status,503);
    assert.equal((await create({...claim,...fields},{continent:'OC'})).status,503);
    const rpcResult = await (await rpc('tools/call',{name:'create_home',arguments:input})).json();
    assert.equal(rpcResult.result.structuredContent.error.code,'region_unavailable');
  }
  assert.equal(get.mock.callCount(),0);
  assert.equal(sql.exec('SELECT * FROM home_claims').length,0);
  const plain = await request('/api/homes',{method:'POST',headers:{Cookie:cookie,Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({...claim,slug:'plain',requestId:'plain'})});
  assert.equal(plain.status,200);
  legacy.mock.restore();
  assert.equal((await create({...claim,region:'weur'})).status,200);
  assert.deepEqual(get.mock.calls.at(-1).arguments[1],{locationHint:'weur'});
  await settle();
});

test('neither regional actions nor hinted legacy actions allow unbound writes', async t => {
  const {directory, directoryStorage:{sql}} = await browser(t);
  for (const action of ['create','createFromMcp','regional:create','regional:createFromMcp']) {
    for (const hint of [{region:'wnam'},{automaticRegion:'oc'}])
      assert.equal((await directory.changeHome('owner',action,{...claim,...hint})).status,403);
  }
  assert.equal((await directory.changeHome('owner','regional:create',claim)).status,403);
  assert.equal(sql.exec('SELECT * FROM home_claims').length,0);
});

test('a pending automatic hint survives a new network, browser request ID and directory restart', async t => {
  const {create,env,directoryStorage} = await browser(t);
  const open = env.PROJECTS.get;
  const get = t.mock.method(env.PROJECTS, 'get', () => {throw Error('Unavailable');});
  assert.equal((await create(claim,{continent:'OC'})).status,503);
  const Directory = createHomeDirectory(class {});
  const restarted = new Directory({storage:directoryStorage},env);
  env.HOME_DIRECTORY.get = () => restarted;
  const retry = {...claim,requestId:'second'};
  assert.equal((await create({...retry,region:'weur'})).status,409);
  get.mock.mockImplementation(open);
  assert.equal((await create(retry,{continent:'EU',longitude:'12.4'})).status,200);
  const id = restarted.projectBySlug('fir').id;
  assert.deepEqual(get.mock.calls.map(({arguments:[key,opts]})=>[key.name,opts]),
    [[id,{locationHint:'oc'}],[id,{locationHint:'oc'}]]);
  assert.deepEqual([...directoryStorage.sql.exec('SELECT * FROM home_regions WHERE region IS NOT NULL')],[]);
});

test('a pending private copy restores its explicit choice and refuses a different region', async t => {
  const {directory,env,cookie} = await browser(t);
  const hash = await accountSessionDigest(new Request(origin,{headers:{Cookie:cookie}}));
  const copy = {...claim,region:'apac-se',layout:'fireside',bundle:{}};
  const fork = input => directory.changeHome('owner','forkMallorn',input,hash);
  const get = t.mock.method(env.PROJECTS,'get',()=>({}));
  assert.equal((await fork(copy)).status,503);
  assert.deepEqual(directory.pendingMallorn('owner','fireside',hash),{...claim,region:copy.region});
  assert.equal((await fork({...copy,requestId:'new',region:'enam'})).status,409);
  assert.equal(get.mock.callCount(),1);
  assert.deepEqual(get.mock.calls[0].arguments[1],{locationHint:'apac-se'});
});

test('access timings distinguish requested placement without recording a region, URL or identifiers', async t => {
  const {create,request,directory,env,cookie,settle} = await browser(t);
  const events = [];
  t.mock.method(console,'info',entry => { if (entry.event === 'project_access') events.push(entry); });
  env.APP_ASSETS = {fetch:() => Response.json(sampleApartment())};
  env.PROJECT_PRESENCE = {idFromName:id => id, get:() => ({fetch:() => ({status:101})})};
  for (const placement of ['automatic','selected','fallback']) {
    const input = {...claim,slug:placement+'-home',requestId:placement,template:'mallorn-house'};
    if (placement === 'selected') input.region = 'weur';
    const response = await create(input,placement === 'automatic' ? {continent:'OC'} : undefined);
    assert.equal(response.status,200);
    await settle();
    const {id} = directory.projectBySlug(input.slug);
    const path = '/'+input.slug+'?placement=spoof';
    assert.equal((await request(path)).status,404);
    const opened = await request(path,{headers:{Cookie:cookie}});
    assert.equal(opened.headers.get('X-Turnkey-Model'),'ready');
    const revision = (await opened.text()).match(/data-project-revision="([^"]+)"/)[1];
    const api = '/api/projects/'+id+'/';
    const headers = {Origin:origin,Cookie:cookie};
    const join = await request(api+'presence?revision='+revision,{headers:{...headers,Upgrade:'websocket'}});
    assert.equal(join.status,101);
    const save = body => request(api+'review-layout/save',{method:'POST',
      headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(body)});
    assert.equal((await save({})).status,400);
    assert.equal((await save({branch:'main',revisionId:revision,alternative:'',operationId:crypto.randomUUID(),imports:[],
      edits:[{type:'move_furniture',id:'sofa',pose:{xMm:2200}}]})).status,200);
    await settle();
    assert.deepEqual(events.splice(0).map(({durationMs,...fields})=>{
      assert.ok(Number.isInteger(durationMs) && durationMs >= 0);
      return fields;
    }),['open','presence_join','layout_save'].map(operation=>({
      event:'project_access',version:mcpVersion,operation,placement,outcome:'success',
    })));
  }
});

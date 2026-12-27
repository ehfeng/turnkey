import assert from 'node:assert/strict';
import test from 'node:test';
import {sampleApartment} from '../hosted/public-model.mjs';
import {fetchProject} from '../hosted/worker.mjs';
import {connectRpc, homeApp, origin} from './fixtures/home-app.mjs';

const signup = {continent:'AS',country:'JP'};
const travelling = {continent:'EU',longitude:'-1.2'};
const fields = slug => ({name:'Elm House',slug,requestId:slug});

function fixture(t) {
  const app = homeApp(t);
  const {env,directoryStorage:{sql}} = app;
  env.APP_ASSETS = {fetch:() => Response.json(sampleApartment())};
  const get = t.mock.method(env.PROJECTS,'get');
  const request = cf => (path,init) => fetchProject(Object.assign(new Request(new URL(path,origin),init),{cf}),env);
  const create = (Cookie,input,cf) => request(cf)('/api/homes/regional',{
    method:'POST', headers:{Cookie,Origin:origin,'Content-Type':'application/json'}, body:JSON.stringify(input),
  });
  function check(id,placement,locationHint) {
    const first = get.mock.calls.find(call => call.arguments[0].name === id);
    assert.deepEqual(first.arguments[1],{locationHint});
    const [row] = sql.exec('SELECT placement,region FROM home_regions WHERE home=?',id);
    assert.deepEqual({...row},{placement,region:placement === 'selected' ? locationHint : null});
  }
  return {...app,sql,get,create,check,relay:request({continent:'OC'})};
}

test('browser creation prefers an explicit choice, then current location, then first sign-in', async t => {
  const {login,create,directory,request,check,settle} = fixture(t);
  await login('owner','/',signup);
  const cookie = await login('owner','/',travelling);
  const events = [];
  t.mock.method(console,'info',entry => {if (entry.event === 'project_access') events.push(entry);});
  const choices = [
    ['maple',{region:'enam'},travelling,'selected','enam'],
    ['oak',{},travelling,'automatic','weur'],
    ['elm',{template:'mallorn-house',signupRegion:'afr',automaticRegion:'sam'},{continent:'XX'},'signup','apac-ne'],
  ];
  for (const [slug,extra,cf,placement,hint] of choices) {
    const response = await create(cookie,{...fields(slug),...extra},cf);
    assert.deepEqual(await response.json(),{url:'/'+slug});
    await settle();
    check(directory.projectBySlug(slug).id,placement,hint);
  }
  const opened = await request('/elm',{headers:{Cookie:cookie}});
  assert.equal(opened.headers.get('X-Turnkey-Model'),'ready');
  assert.deepEqual(events.map(e => e.placement),['signup']);
  assert.doesNotMatch(JSON.stringify(events),/apac-ne|weur/);
});

test('account MCP ignores the relay location for both blank projects and copies and isolates each creator', async t => {
  const {login,relay,check,settle} = fixture(t);
  for (const [owner,cf,placement,hint] of [['local',signup,'signup','apac-ne'],['unknown',undefined,'fallback','wnam']]) {
    const rpc = await connectRpc(relay,await login(owner,'/',cf));
    for (const [kind,options] of [['blank',{}],['copy',{template:'mallorn-house'}],['chosen',{region:'eeur'}]]) {
      const input = {...fields(owner+'-'+kind),...options};
      const result = await (await rpc('tools/call',{name:'create_home',arguments:input})).json();
      assert.equal(result.result.isError,false);
      const home = result.result.structuredContent;
      assert.equal(home.slug,input.slug);
      assert.equal(Object.hasOwn(home,'region'),false);
      check(home.projectId,options.region ? 'selected' : placement,options.region ?? hint);
      await settle();
    }
  }
});

test('the western fallback survives an interrupted claim and later sign-in without relocating an existing home', async t => {
  const {login,create,get,directory,sql,request} = fixture(t);
  const first = await login('owner');
  const claim = fields('lake');
  get.mock.mockImplementationOnce(() => {throw Error('unavailable');});
  assert.equal((await create(first,claim)).status,503);
  const [pending] = sql.exec('SELECT home,placement,region FROM home_regions');
  assert.equal(pending.placement,'fallback');
  assert.equal(pending.region,'wnam');
  const next = await login('owner','/',signup);
  assert.equal((await create(next,{...claim,requestId:'resume'},travelling)).status,200);
  assert.equal(directory.projectBySlug(claim.slug).id,pending.home);
  assert.deepEqual(get.mock.calls.map(({arguments:[key,opts]}) => [key.name,opts?.locationHint]),
    [[pending.home,'wnam'],[pending.home,'wnam']]);
  assert.equal(sql.exec('SELECT region FROM home_regions WHERE home=?',pending.home)[0].region,null);
  assert.equal((await create(next,claim)).status,200);
  assert.equal(get.mock.callCount(),2);
  assert.equal((await request('/lake',{headers:{Cookie:next}})).headers.get('X-Turnkey-Model'),'empty');
  assert.equal(get.mock.calls.at(-1).arguments.length,1);
});

test('a pre-upgrade unhinted reservation stays unhinted when resumed after a regional sign-in', async t => {
  const {login,create,sql,get,directory} = fixture(t);
  const input = fields('birch');
  sql.exec('INSERT INTO homes VALUES (?,?,?,?,0)','reserved',input.name,input.slug,'[]');
  sql.exec('INSERT INTO home_claims VALUES (?,?,?)','owner',input.requestId,'reserved');
  sql.exec("INSERT INTO home_regions VALUES ('reserved',NULL,'default')");
  const cookie = await login('owner','/',signup);
  assert.equal((await create(cookie,input,travelling)).status,200);
  assert.equal(directory.projectBySlug(input.slug).id,'reserved');
  assert.equal(get.mock.calls[0].arguments.length,1);
  assert.equal(sql.exec('SELECT placement FROM home_regions')[0].placement,'default');
});

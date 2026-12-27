import assert from 'node:assert/strict';
import test from 'node:test';
import {sampleApartment} from '../hosted/public-model.mjs';
import {accountSessionDigest} from '../server/account-google.mjs';
import {homeApp, origin} from './fixtures/home-app.mjs';

test('blank creation keeps the claim private and its hint stable until the coordinator confirms its ID', async t => {
  const {directory, directoryStorage:{sql}, env, login, restart, storage} = homeApp(t);
  const cookie = await login('owner');
  const hash = await accountSessionDigest(new Request(origin, {headers:{Cookie:cookie}}));
  const claim = {name:'Alder', slug:'alder', requestId:'first'};
  const create = automaticRegion => directory.changeHome('owner','create',{...claim,automaticRegion},hash);
  const open = env.PROJECTS.get;
  const get = t.mock.method(env.PROJECTS, 'get');
  const invalid = [undefined, null, {}, {id:'wrong'}];
  for (const receipt of invalid) {
    get.mock.mockImplementation(() => ({provisionProject:async () => receipt}));
    assert.equal((await create('oc')).status,503);
    assert.equal(directory.projectBySlug(claim.slug),null);
    assert.equal(directory.defaultHome('owner'),null);
    assert.equal(sql.exec('SELECT * FROM home_members').length,0);
    assert.equal(sql.exec('SELECT * FROM home_preferences').length,0);
  }
  const [{id}] = sql.exec('SELECT id FROM homes WHERE ready=0');
  // A malformed reply after a real registration must also be safe to retry.
  get.mock.mockImplementation(key => ({provisionProject(project) {
    open(key).provisionProject(project);
    return {id:'wrong'};
  }}));
  assert.equal((await create('weur')).status,503);
  assert.equal(directory.membership('owner',id),null);
  assert.equal(sql.exec('SELECT region FROM home_regions WHERE home=?',id)[0].region,'oc');
  restart(id);
  get.mock.mockImplementation(open);
  const {project} = await create('weur');
  assert.equal(project.id,id);
  assert.deepEqual((await create('weur')).project,project);
  assert.equal(get.mock.callCount(),invalid.length+2);
  for (const {arguments:[key,options]} of get.mock.calls) {
    assert.equal(key.name,id);
    assert.deepEqual(options,{locationHint:'oc'});
  }
  assert.equal(storage(id).sql.exec('SELECT * FROM project_registration').length,1);
  assert.equal(directory.membership('owner',id).role,'owner');
  assert.deepEqual(directory.defaultHome('owner'),project);
  assert.equal(sql.exec('SELECT region FROM home_regions WHERE home=?',id)[0].region,null);
});

test('a failed placement metric leaves authorized opens, joins and edits available without bypassing access checks', async t => {
  const {directory, directoryStorage:{sql}, env, login, request, settle} = homeApp(t);
  const headers = {Cookie:await login('owner'), Origin:origin, 'Content-Type':'application/json'};
  env.APP_ASSETS = {fetch:() => Response.json(sampleApartment())};
  env.PROJECT_PRESENCE = {idFromName:id => id, get:() => ({fetch:() => ({status:101})})};
  const post = (path,input) => request(path,{method:'POST',headers,body:JSON.stringify(input)});
  const created = await post('/api/homes',{name:'Ash',slug:'ash',requestId:'first',template:'mallorn-house'});
  assert.equal(created.status,200);
  await settle();
  const {id} = directory.projectBySlug('ash');
  const exec = sql.exec;
  let failures = 0;
  t.mock.method(sql,'exec',(query,...args) => {
    if (query.startsWith('SELECT placement FROM home_regions')) {
      failures++;
      throw Error('Metrics unavailable');
    }
    return exec(query,...args);
  });
  const events = [];
  t.mock.method(console,'info',entry => { if (entry.event === 'project_access') events.push(entry); });
  const opened = await request('/ash',{headers});
  assert.equal(opened.headers.get('X-Turnkey-Model'),'ready');
  const revisionId = (await opened.text()).match(/data-project-revision="([^"]+)"/)[1];
  const api = '/api/projects/'+id+'/';
  const join = await request(api+'presence?revision='+revisionId,{headers:{...headers,Upgrade:'websocket'}});
  assert.equal(join.status,101);
  const saved = await post(api+'review-layout/save',{branch:'main',revisionId,alternative:'',operationId:crypto.randomUUID(),
    imports:[],edits:[{type:'move_furniture',id:'sofa',pose:{xMm:2200}}]});
  assert.equal(saved.status,200);
  await settle();
  assert.equal(failures,3);
  assert.deepEqual(events,[]);
  assert.equal((await request('/ash',{headers:{Cookie:await login('outsider')}})).status,404);
});

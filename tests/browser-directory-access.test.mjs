import assert from 'node:assert/strict';
import test from 'node:test';
import {sampleApartment} from '../hosted/public-model.mjs';
import {accountSessionDigest} from '../server/account-google.mjs';
import {homeApp, origin} from './fixtures/home-app.mjs';

async function browser(t) {
  t.mock.method(console,'info',() => {});
  const {env, directory, directoryStorage:{sql}, login, request, settle, storage} = homeApp(t);
  env.APP_ASSETS = {fetch:() => Response.json(sampleApartment())};
  const created = await request('/api/homes/regional', {method:'POST',
    headers:{Cookie:await login('owner'), Origin:origin, 'Content-Type':'application/json'},
    body:JSON.stringify({name:'Ash',slug:'ash',requestId:'first',template:'mallorn-house',region:'wnam'})});
  assert.equal(created.status,200);
  await settle();
  const {id} = directory.projectBySlug('ash');
  sql.exec("INSERT INTO home_members(subject,home,role) VALUES ('lee',?,'contributor')",id);
  const headers = {Cookie:await login('lee'), Origin:origin};
  const opened = await request('/ash',{headers});
  const revisionId = (await opened.text()).match(/data-project-revision="([^"]+)"/)[1];
  const api = '/api/projects/'+id+'/';
  const coordinator = env.PROJECTS.get(env.PROJECTS.idFromName(id));
  const events = [];
  // Count only calls crossing the binding. Calls made by the directory on
  // its own instance (e.g. session and membership lookups) are local.
  env.HOME_DIRECTORY.get = () => new Proxy(directory,{get(target,key) {
    const method = Reflect.get(target,key,target);
    if (typeof method !== 'function') return method;
    return (...args) => {
      events.push('directory');
      return Reflect.apply(method,target,args);
    };
  }});
  env.PROJECT_PRESENCE = {idFromName:name => name, get:() => ({fetch() {
    events.push('socket');
    return {status:101};
  }})};

  const write = coordinator.productionLayout.bind(coordinator);
  t.mock.method(coordinator,'productionLayout',(...args) => {
    events.push('coordinator');
    return write(...args);
  });
  async function save(interrupt) {
    const input = {branch:'main',revisionId,alternative:'',operationId:crypto.randomUUID(),imports:[],
      edits:[{type:'move_furniture',id:'sofa',pose:{xMm:2200}}]};
    // Disable prefetch so the interruption runs only when the handler reads.
    const body = new ReadableStream({async pull(controller) {
      events.push('body');
      await interrupt?.();
      controller.enqueue(new TextEncoder().encode(JSON.stringify(input)));
      controller.close();
    }},{highWaterMark:0});
    const response = await request(api+'review-layout/save',{method:'POST',duplex:'half',body,
      headers:{...headers,'Content-Type':'application/json'}});
    await settle();
    return response;
  }
  function join(interrupt) {
    const select = coordinator.browserSelection.bind(coordinator);
    t.mock.method(coordinator,'browserSelection',async (...args) => {
      const selected = await select(...args);
      events.push('selection');
      await interrupt?.();
      return selected;
    });
    return request(api+'presence?revision='+revisionId,{headers:{...headers,Upgrade:'websocket'}});
  }
  async function signOut() {
    const result = await directory.fetch(new Request(origin+'/auth/sign-out',{method:'POST',headers}));
    assert.equal(result.status,303);
    assert.equal(directory.membership('lee',id).role,'contributor');
  }
  async function expire() {
    const digest = await accountSessionDigest(new Request(origin,{headers}));
    const [expired] = sql.exec('UPDATE account_sessions SET expires=0 WHERE digest=? RETURNING subject',digest);
    assert.equal(expired.subject,'lee');
    assert.equal(directory.membership('lee',id).role,'contributor');
  }
  const demote = () => sql.exec("UPDATE home_members SET role='reviewer' WHERE subject='lee' AND home=?",id);
  const remove = () => directory.revoke('lee',id);
  const writes = () => ({
    revisions:storage(id).sql.exec('SELECT id FROM project_revisions ORDER BY ordinal'),
    operations:storage(id).sql.exec('SELECT id FROM project_operations ORDER BY id'),
  });
  return {events,save,join,signOut,expire,demote,remove,writes};
}

test('layout save checks the directory once before upload and once inside the coordinator',async t => {
  const {save,events,writes} = await browser(t);
  const before = writes().revisions.length;
  assert.equal((await save()).status,200);
  assert.equal(writes().revisions.length,before+1);
  assert.deepEqual(events,['directory','body','coordinator','directory']);
});

test('presence checks the directory once before selection and once before opening a socket',async t => {
  const {join,events} = await browser(t);
  assert.equal((await join()).status,101);
  assert.deepEqual(events,['directory','selection','directory','socket']);
});

test('a removed member cannot trigger a body read or revision selection',async t => {
  const {remove,save,join,events} = await browser(t);
  remove();
  assert.equal((await save()).status,401);
  assert.deepEqual(events,['directory']);
  assert.equal((await join()).status,404);
  assert.deepEqual(events,['directory','directory']);
});

for (const change of ['demote','remove','signOut','expire']) {
  test('no layout write if access changes during upload ('+change+')',async t => {
    const {save,writes,events,[change]:interrupt} = await browser(t);
    const before = writes();
    assert.equal((await save(interrupt)).status,403);
    assert.deepEqual(writes(),before);
    assert.deepEqual(events,['directory','body','coordinator','directory']);
  });
}

for (const change of ['remove','signOut','expire']) {
  test('no socket opens if access changes during selection ('+change+')',async t => {
    const {join,events,[change]:interrupt} = await browser(t);
    assert.equal((await join(interrupt)).status,404);
    assert.deepEqual(events,['directory','selection','directory']);
  });
}

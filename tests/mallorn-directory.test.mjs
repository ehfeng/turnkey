import assert from 'node:assert/strict';
import test from 'node:test';
import {accountSessionDigest} from '../server/account-google.mjs';
import {createHomeDirectory} from '../server/home-directory.mjs';
import {connectRpc, homeApp, origin} from './fixtures/home-app.mjs';

const session = cookie => accountSessionDigest(new Request(origin, {headers:{Cookie:cookie}}));
const claim = {name:'Willow', slug:'willow', requestId:'copy-1'};
const copy = {...claim, layout:'fireside', bundle:{fixture:'server-only'}};

test('a Mallorn claim stays private and pending until the named coordinator confirms a revision', async t => {
  const {directory, env, login, directoryStorage} = homeApp(t);
  const hash = await session(await login('ki'));
  const prior = directory.registerHome({id:'cottage', name:'Cottage', slug:'cottage',
    members:[{subject:'ki', role:'owner'}]});
  const coordinator = {provisionProject:t.mock.fn()};
  t.mock.method(env.PROJECTS, 'get', () => coordinator);
  const fork = (input = copy) => directory.changeHome('ki','forkMallorn',input,hash);
  // An older coordinator cannot provision this starter. Never fall back to blank creation.
  assert.equal((await fork()).status,503);
  const [pending] = directoryStorage.sql.exec('SELECT id FROM homes WHERE ready=0');
  const receipt = {projectId:pending.id,revisionId:'saved'};
  for (const invalid of [undefined, {...receipt,projectId:prior.id}, {...receipt,revisionId:' '}]) {
    coordinator.provisionMallornProject = () => invalid;
    assert.equal((await fork()).status,503);
    assert.equal(directory.projectBySlug(copy.slug),null);
    assert.equal(directory.membership('ki',pending.id),null);
    assert.deepEqual(directory.defaultHome('ki'),prior);
  }
  for (const requestId of [claim.requestId,'new-id']) {
    assert.equal((await fork({...copy, requestId, layout:'table-for-eight'})).code,'request_conflict');
    assert.equal((await directory.changeHome('ki','create',{...claim,requestId},hash)).code,'request_conflict');
  }
  assert.equal(coordinator.provisionProject.mock.callCount(),0);
  const Directory = createHomeDirectory(class {});
  const restarted = new Directory({storage:directoryStorage}, env);
  assert.deepEqual(restarted.pendingMallorn('ki',copy.layout,hash),claim);
  coordinator.provisionMallornProject = t.mock.fn(() => receipt);
  const {project} = await restarted.changeHome('ki','forkMallorn',{...copy,requestId:'new-id'},hash);
  assert.equal(restarted.pendingMallorn('ki',copy.layout,hash),null);
  assert.deepEqual(project,{id:pending.id, name:claim.name, slug:claim.slug, publicBranches:[]});
  assert.deepEqual(coordinator.provisionMallornProject.mock.calls[0].arguments,
    [project,{subject:'ki',layout:copy.layout,bundle:copy.bundle}]);
  assert.deepEqual(directory.defaultHome('ki'),project);
  assert.equal(directory.membership('ki',project.id).role,'owner');
  assert.equal(directory.membership('another',project.id),null);
  const renamed = await directory.changeHome('ki','update_home',{projectId:project.id,name:'Willow Cottage',slug:'willow-cottage'});
  await directory.changeHome('ki','select',{id:prior.id},hash);
  assert.deepEqual(await fork(),renamed);
  assert.deepEqual(directory.defaultHome('ki'),prior);
  assert.equal((await fork({...copy,layout:'table-for-eight'})).code,'request_conflict');
  assert.equal((await directory.changeHome('ki','create',claim,hash)).code,'request_conflict');
  assert.equal(coordinator.provisionMallornProject.mock.callCount(),1);
});

test('copy recovery only offers the oldest matching unfinished claim to its signed-in account', async t => {
  const {directory, env, login, request} = homeApp(t);
  const cookie = await login('ki'), hash = await session(cookie), other = await session(await login('ash'));
  const coordinator = {};
  t.mock.method(env.PROJECTS,'get',() => coordinator);
  const fork = input => directory.changeHome('ki','forkMallorn',{...copy,...input},hash);
  const second = {name:'Birch',slug:'birch',requestId:'another'};
  const pending = () => directory.pendingMallorn('ki',copy.layout,hash);
  assert.equal((await directory.changeHome('ki','create',{name:'Cabin',slug:'cabin',requestId:'blank'},hash)).status,503);
  for (const input of [claim,second]) assert.equal((await fork(input)).status,503);
  assert.deepEqual(pending(),claim);
  assert.equal(directory.pendingMallorn('ki','table-for-eight',hash),null);
  assert.equal(directory.pendingMallorn('ki',copy.layout),null);
  assert.equal(directory.pendingMallorn('ki',copy.layout,other),null);
  assert.equal(directory.pendingMallorn('ash',copy.layout,other),null);
  coordinator.provisionMallornProject = project => ({projectId:project.id,revisionId:'saved'});
  assert.equal((await fork(pending())).project.slug,claim.slug);
  assert.deepEqual(pending(),second);
  await request('/auth/sign-out',{method:'POST',headers:{Cookie:cookie,Origin:origin}});
  assert.equal(pending(),null);
});

test('a fork requires a current, matching browser session and cannot replace a blank project', async t => {
  const {directory, login, request, directoryStorage:{sql}} = homeApp(t);
  const cookie = await login('ki'), hash = await session(cookie);
  for (const [subject,credential] of [['ki',undefined],['another',hash],['turnkey:reviewer:ki',hash]])
    assert.equal((await directory.changeHome(subject,'forkMallorn',copy,credential)).status,403);
  for (const invalid of [{layout:'other'}, {layout:undefined}, {bundle:null}, {bundle:[]}])
    assert.equal((await directory.changeHome('ki','forkMallorn',{...copy,...invalid},hash)).status,400);
  assert.equal(sql.exec('SELECT * FROM home_claims').length,0);
  const {project} = await directory.changeHome('ki','create',claim,hash);
  assert.equal((await directory.changeHome('ki','forkMallorn',copy,hash)).code,'request_conflict');
  assert.deepEqual(directory.projectBySlug(claim.slug),project);
  await request('/auth/sign-out',{method:'POST',headers:{Cookie:cookie,Origin:origin}});
  assert.equal((await directory.changeHome('ki','forkMallorn',copy,hash)).status,403);
});

test('MCP forks require the exact management grant and keep the browser selection', async t => {
  const {directory, env, login, request} = homeApp(t);
  const cookie = await login('ki');
  const {project:prior} = await directory.changeHome('ki','create',
    {name:'Loft',slug:'loft',requestId:'first'},await session(cookie));
  async function connect(scope) {
    let credential;
    const rpc = await connectRpc(async (path, init) => {
      const response = await request(path,init);
      if (path.endsWith('/token')) credential = 'Bearer '+(await response.clone().json()).access_token;
      return response;
    },cookie,'/mcp',scope);
    return {rpc, credential};
  }
  const write = await connect(), read = await connect('turnkey:read');
  assert.equal((await directory.authorizeAccount(write.credential,'write')).supportsMallorn,true);
  const fork = (credential, subject = 'ki') => directory.changeHome(subject,'forkMallornFromMcp',
    {...copy,layout:'table-for-eight'},credential);
  for (const credential of [undefined, 'Bearer invalid', read.credential]) assert.equal((await fork(credential)).status,403);
  assert.equal((await fork(write.credential,'other')).status,403);
  assert.equal(directory.projectBySlug(claim.slug),null);
  const provision = t.mock.fn(project => ({projectId:project.id,revisionId:'saved'}));
  t.mock.method(env.PROJECTS,'get',() => ({provisionMallornProject:provision}));
  const {project} = await fork(write.credential);
  assert.equal(directory.membership('ki',project.id).role,'owner');
  assert.deepEqual(directory.defaultHome('ki'),prior);
  assert.equal(provision.mock.calls[0].arguments[1].layout,'table-for-eight');
  await write.rpc.revoke();
  assert.equal((await fork(write.credential)).status,403);
  assert.equal(provision.mock.callCount(),1);
});

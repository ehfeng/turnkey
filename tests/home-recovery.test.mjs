import assert from 'node:assert/strict';
import test from 'node:test';
import {accountSessionDigest} from '../server/account-google.mjs';
import {createHomeDirectory} from '../server/home-directory.mjs';
import {homeApp, origin} from './fixtures/home-app.mjs';

const session = Cookie => accountSessionDigest(new Request(origin, {headers:{Cookie}}));
const claim = {name:'Fir <House>', slug:'fir', requestId:'first', region:'weur'};

test('reopening setup restores a failed blank project only to its authenticated creator', async t => {
  const {request, login, env, directoryStorage} = homeApp(t);
  const owner = await login('owner'), other = await login('other');
  const post = input => request('/api/homes/regional', {method:'POST', body:JSON.stringify(input),
    headers:{Origin:origin, Cookie:owner, 'Content-Type':'application/json'}});
  const page = (Cookie, path='/new') => request(path,{headers:{Cookie}});
  const get = t.mock.method(env.PROJECTS, 'get', () => { throw Error('Offline'); });
  assert.equal((await post(claim)).status,503);
  assert.equal((await post({...claim, requestId:'second'})).status,503);
  const id = get.mock.calls[0].arguments[0].name;
  const Directory = createHomeDirectory(class {});
  const restarted = new Directory({storage:directoryStorage}, env);
  env.HOME_DIRECTORY.get = () => restarted;
  const credential = await session(owner);
  const setup = hash => restarted.homes('owner', {forCreation:true, credential:hash});
  assert.deepEqual(restarted.homes('owner'),[]);
  assert.equal(setup().pendingHomes,undefined);
  assert.equal(setup(await session(other)).pendingHomes,undefined);
  assert.doesNotMatch(await (await page(other)).text(),/data-resume-home|Fir/);
  const blocked = await (await page(owner,'/auth/delete-account')).text();
  assert.match(blocked,/href="\/new">finish project setup/);
  assert.doesNotMatch(blocked,/weur/);
  const response = await page(owner);
  assert.match(response.headers.get('Cache-Control'),/no-store/);
  const html = await response.text();
  assert.match(html,/Fir &lt;House&gt;/);
  assert.match(html,/\/fir · Western Europe/);
  assert.match(html,/Create project/);
  assert.equal(html.match(/data-resume-home=/g).length,1);
  assert.deepEqual(setup(credential).pendingHomes,[claim]);
  get.mock.restore();
  const retry = t.mock.method(env.PROJECTS, 'get');
  assert.deepEqual(await (await post(setup(credential).pendingHomes[0])).json(),{url:'/fir'});
  assert.equal(retry.mock.calls[0].arguments[0].name,id);
  assert.deepEqual(retry.mock.calls[0].arguments[1],{locationHint:'weur'});
  assert.equal(restarted.membership('owner',id).role,'owner');
  assert.doesNotMatch(await (await page(owner)).text(),/data-resume-home/);
  assert.doesNotMatch(await (await page(owner,'/auth/delete-account')).text(),/finish project setup/);
});

test('pending blank claims exclude copies, omit inferred regions and bound the recovery list', async t => {
  const {request, login, env, directory} = homeApp(t);
  const Cookie = await login('owner'), credential = await session(Cookie);
  const setup = () => directory.homes('owner', {forCreation:true, credential});
  const get = t.mock.method(env.PROJECTS, 'get', () => { throw Error('Offline'); });
  const copy = {...claim, layout:'fireside', bundle:{}};
  assert.equal((await directory.changeHome('owner','forkMallorn',copy,credential)).status,503);
  const attempts = Array.from({length:11},(_,i)=>({name:'Maple',slug:'maple-'+i,requestId:'id-'+i}));
  for (const input of attempts) {
    const result = await directory.changeHome('owner','create',{...input,automaticRegion:'oc'},credential);
    assert.equal(result.status,503);
  }
  assert.deepEqual(setup().pendingHomes,attempts.slice(0,10));
  assert.equal(setup().morePending,true);
  assert.deepEqual(directory.pendingMallorn('owner','fireside',credential),claim);
  get.mock.restore();
  const result = await directory.changeHome('owner','create',attempts[0],credential);
  assert.equal(result.project.slug,attempts[0].slug);
  assert.deepEqual(setup().pendingHomes,attempts.slice(1));
  assert.equal(setup().morePending,false);
  await request('/auth/sign-out',{method:'POST',headers:{Cookie,Origin:origin}});
  assert.equal(setup().pendingHomes,undefined);
});

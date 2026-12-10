import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {homeApp, connectAgent, origin} from './fixtures/home-app.mjs';
import {pngBase64, setupArguments} from './fixtures/native-home.mjs';

test('a fresh account connects one home, changes the browser default, and opens the accepted model', async t => {
  const {request, directory, login, settle, env} = homeApp(t);
  const owner = await login('new-owner');
  const visit = (path, cookie=owner) => request(path, {headers:{Cookie:cookie}});
  const post = (path, body) => request(path, {method:'POST', body:JSON.stringify(body),
    headers:{Origin:origin, Cookie:owner, 'Content-Type':'application/json'}});
  assert.match(await (await request('/')).text(), /Continue with Google/);
  assert.match(await (await visit('/')).text(), /Create your home/);
  const claim = {name:'Glass House', slug:'glass', requestId:'first'};
  const create = () => post('/api/homes',claim);
  assert.deepEqual(await (await create()).json(), {url:'/glass'});
  assert.deepEqual(await (await create()).json(), {url:'/glass'});
  assert.equal(directory.homes('new-owner').length, 1);
  const home = directory.projectBySlug('glass');
  const secondDevice = await login('new-owner', '/glass');
  assert.equal((await visit('/', secondDevice)).headers.get('Location'), '/glass');
  const empty = await (await visit('/glass', secondDevice)).text();
  assert.ok(empty.includes(origin+'/glass') && empty.includes(home.id));
  assert.ok(!empty.includes(secondDevice));
  const agent = await connectAgent(request, home.id, owner);
  await post('/api/homes', {name:'Cedar House', slug:'cedar', requestId:'second'});
  const other = directory.projectBySlug('cedar');
  assert.equal((await agent('upload_floor_plan',{pngBase64},other.id)).status, 401);
  const call = async (name, args) => {
    const result = await (await agent(name, args)).json();
    assert.equal(result.result?.isError, false, JSON.stringify(result));
    return result.result.structuredContent;
  };
  const asset = await call('upload_floor_plan', {pngBase64});
  const setup = setupArguments(asset.id, {roomId:'fernery', levelId:'terrace'});
  const put = env.SOURCE_OUTPUTS.put;
  env.SOURCE_OUTPUTS.put = async () => { throw Error('Offline'); };
  const accepted = await call('initialize_project', setup);
  await settle();
  assert.equal(accepted.viewerUrl, origin+'/glass?revision='+accepted.revisionId);
  assert.equal((await visit(accepted.viewerUrl)).headers.get('X-Turnkey-Model'), 'failed');
  env.SOURCE_OUTPUTS.put = put;
  const retry = await post('/api/homes/retry', {id:home.id, revisionId:accepted.revisionId});
  assert.equal((await retry.json()).url, '/glass?revision='+accepted.revisionId);
  await settle();
  const ready = await visit(accepted.viewerUrl);
  assert.equal(ready.headers.get('X-Turnkey-Model'), 'ready');
  const output = (await ready.text()).match(/data-output="([^"]+)"/)[1];
  const scene = await (await visit(output+'scene.json')).json();
  assert.equal(scene.model.rooms[0].id, 'fernery');
  assert.equal(scene.model.levels[0].id, 'terrace');
  assert.equal((await visit('/cedar')).headers.get('X-Turnkey-Model'), 'empty');
  assert.equal((await visit('/',secondDevice)).headers.get('Location'), '/cedar');
  assert.equal((await request('/glass')).status, 404);
  directory.revoke('new-owner',home.id);
  assert.equal((await visit(output+'scene.json')).status, 403);
  assert.equal((await agent('initialize_project',setup)).status, 401);
});

test('the two sign-in authorities can sign out independently with both cookies present', async t => {
  const {request, directory, env, login} = homeApp(t);
  const editorToken = 'b'.repeat(64);
  const editorCookie = '__Host-turnkey-editor=' + editorToken;
  const editorHash = createHash('sha256').update(editorToken).digest('hex');
  let editorActive = false;
  const legacy = {
    getEditorSession(hash) { return editorActive && hash === editorHash ? {subject:'legacy-editor'} : null; },
    fetch(req) {
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.get('Origin'), origin);
      const signingIn = new URL(req.url).pathname === '/api/editor/sign-in';
      editorActive = signingIn;
      return new Response(null, {status:303, headers:{'Set-Cookie':signingIn ? editorCookie : '__Host-turnkey-editor=; Max-Age=0'}});
    },
  };
  env.SESSION_DIRECTORY = {idFromName:id => id, get:() => legacy};
  env.SESSION_OBJECT = 'editors';
  for (const [id, subject] of [['original', 'legacy-editor'], ['fern', 'new-owner']]) {
    directory.registerHome({id, name:id, slug:id, publicBranches:[], members:[{subject, role:'editor'}]});
  }
  const post = (path, cookies) => request(path, {method:'POST', headers:{Origin:origin, Cookie:cookies}});
  const landing = async cookie => (await request('/', {headers:{Cookie:cookie}})).headers.get('Location');

  await post('/api/editor/sign-in', '');
  let account = await login('new-owner');
  let both = editorCookie + '; ' + account;
  assert.equal(await landing(both), '/fern');
  const accountExit = await post('/auth/sign-out', both);
  assert.deepEqual(accountExit.headers.getSetCookie().map(c => c.split(';')[0]), ['__Host-turnkey-account=']);
  assert.equal(await landing(editorCookie), '/original');
  await post('/api/editor/sign-out', editorCookie);

  account = await login('new-owner');
  await post('/api/editor/sign-in', account);
  both = account + '; ' + editorCookie;
  const editorExit = await post('/api/editor/sign-out', both);
  assert.deepEqual(editorExit.headers.getSetCookie().map(c => c.split(';')[0]), ['__Host-turnkey-editor=']);
  assert.equal(await landing(account), '/fern');
  assert.equal(await landing(editorCookie), null);
});

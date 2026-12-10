import assert from 'node:assert/strict';
import test from 'node:test';
import {createHostedWorker} from '../hosted/worker.mjs';
import {connectAgent, homeApp, origin} from './fixtures/home-app.mjs';

test('onboarding on a consolidated host keeps the original archive and private workspace authoritative', async t => {
  const {directory, env, login} = homeApp(t);
  const cookie = await login('member');
  directory.registerHome({id:'original', name:'Old Mill', slug:'old-mill', publicBranches:[],
    members:[{subject:'member', role:'editor'}]});
  const original = {
    browserSelection({revision}, publicOnly) {
      return publicOnly ? null : {revisionId:revision, outputId:revision === 'stored' ? null : 'current-output'};
    },
  };
  env.PROJECTS = {idFromName:id => id, get:id => { assert.equal(id, 'original'); return original; }};
  const archived = [];
  const ctx = {};
  const worker = createHostedWorker((req, bindings, execution) => {
    assert.equal(bindings, env);
    assert.equal(execution, ctx);
    const url = new URL(req.url);
    archived.push(url.pathname + url.search);
    return new Response('archive');
  }, {fetch:req => new Response(new URL(req.url).pathname, {headers:{'Cache-Control':'public, max-age=0'}})});
  const get = (path, signedIn = false) => worker.fetch(new Request(origin+path, {
    headers:signedIn ? {Cookie:cookie} : {},
  }), env, ctx);

  assert.equal(await (await get('/app/onboarding.js')).text(), '/app/onboarding.js');
  const modulePath = '/app/workspace/bundle/main.js';
  assert.equal((await get(modulePath)).status, 403);
  const module = await get(modulePath, true);
  assert.equal(await module.text(), modulePath);
  assert.equal(module.headers.get('Cache-Control'), 'private, no-store');
  assert.equal(module.headers.get('Vary'), 'Cookie');
  const shell = await get('/design.html?projectId=original&revision=current', true);
  assert.equal(await shell.text(), '/app/workspace/design.html');
  assert.equal(shell.headers.get('Cache-Control'), 'private, no-store');

  assert.equal((await get('/old-mill?revision=stored')).status, 404);
  assert.equal(await (await get('/old-mill?revision=stored&room=library', true)).text(), 'archive');
  assert.equal(await (await get('/edit')).text(), 'archive');
  assert.equal(await (await get('/favicon.ico')).text(), 'archive');
  assert.deepEqual(archived, ['/?revision=stored&room=library', '/edit', '/favicon.ico']);
});

test('a separate home coordinator owns scoped reads and retries while legacy resources stay with the original', async t => {
  const {directory, env, login} = homeApp(t);
  const cookie = await login('member');
  for (const id of ['original','harbor']) {
    directory.registerHome({id, name:id, slug:id, publicBranches:[], members:[{subject:'member', role:'editor'}]});
  }
  function namespace(expected) {
    return {
      idFromName:id => id,
      get(id) {
        assert.equal(id, expected);
        return {
          productionBrowserRead:() => Response.json({servedBy:id}),
          retryFirstModel:revisionId => ({state:'pending', revisionId}),
          browserSelection:() => ({revisionId:'stored', outputId:null}),
          firstModelStatus:() => ({state:'unavailable'}),
        };
      },
    };
  }
  env.PROJECTS = namespace('original');
  env.HOME_PROJECTS = namespace('harbor');
  const worker = createHostedWorker(() => assert.fail('Other projects must never reach the legacy handler.'));
  const request = (path, init = {}) => worker.fetch(new Request(origin+path, {
    ...init, headers:{Origin:origin, Cookie:cookie, 'Content-Type':'application/json'},
  }), env);
  for (const id of ['original','harbor']) {
    const result = await request('/api/projects/'+id+'/session');
    assert.deepEqual(await result.json(), {servedBy:id, projectName:id});
  }
  const retry = await request('/api/homes/retry', {method:'POST', body:JSON.stringify({id:'harbor', revisionId:'first'})});
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).url, '/harbor?revision=first');
  const unavailable = await request('/harbor?revision=stored');
  assert.equal(unavailable.headers.get('X-Turnkey-Model'), 'unavailable');
});

test('legacy connector mode keeps the original agent authority and leaves new homes on scoped OAuth', async t => {
  const {directory, env, login, request} = homeApp(t);
  const owner = await login('member');
  const signedIn = {headers:{Cookie:owner}};
  directory.registerHome({id:'original', name:'Legacy', slug:'legacy', publicBranches:[],
    members:[{subject:'member', role:'editor'}]});
  const original = {browserSelection:() => null, firstModelStatus:() => ({state:'empty'})};
  const projects = env.PROJECTS;
  env.PROJECTS = {...projects, get:id => id.name === 'original' ? original : projects.get(id)};
  const originalScoped = '/api/projects/original/mcp';
  const help = async () => (await (await request('/legacy', signedIn)).text()).match(/<code>([^<]+)<\/code>/)[1];
  assert.equal(await help(), origin + originalScoped);
  assert.equal((await request('/.well-known/oauth-protected-resource'+originalScoped)).status, 200);

  env.ORIGINAL_CONNECTOR = 'legacy';
  env.SESSION_OBJECT = 'legacy-identity';
  const issued = [];
  env.SESSION_DIRECTORY = {idFromName:name => name, get(name) {
    assert.equal(name, env.SESSION_OBJECT);
    return {fetch(req) {
      issued.push(new URL(req.url).pathname);
      return new Response('original identity');
    }};
  }};
  assert.equal(await help(), origin+'/api/mcp');
  for (const path of [originalScoped, '/.well-known/oauth-protected-resource'+originalScoped,
    '/.well-known/oauth-authorization-server/oauth/projects/original', '/oauth/projects/original/authorize',
    '/oauth/projects/original/register', '/oauth/projects/original/token', '/oauth/projects/original/revoke']) {
    assert.equal((await request(path, {method:'POST'})).status, 404, path);
    assert.equal((await request(path)).status, 404, path);
  }
  for (const path of ['/api/mcp','/.well-known/oauth-protected-resource/api/mcp','/.well-known/oauth-authorization-server',
    '/oauth/authorize','/oauth/register','/oauth/token','/oauth/revoke']) {
    const response = await request(path);
    assert.equal(await response.text(), 'original identity');
    assert.equal(issued.at(-1), path);
  }

  const created = await request('/api/homes', {method:'POST', headers:{Origin:origin, Cookie:owner, 'Content-Type':'application/json'},
    body:JSON.stringify({name:'Reed Point', slug:'reed-point', requestId:'reed-1'})});
  assert.equal(created.status, 200);
  const home = directory.projectBySlug('reed-point');
  const fresh = await (await request('/reed-point', signedIn)).text();
  assert.ok(fresh.includes('<code>'+origin+'/api/projects/'+home.id+'/mcp</code>'));
  const agent = await connectAgent(request, home.id, owner);
  const result = await agent('get_model_documentation', {});
  assert.equal(result.status, 200);
  assert.equal((await result.json()).result.isError, false);
});

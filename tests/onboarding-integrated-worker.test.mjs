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

test('the original project opens private authored previews and exact stored viewers with an account-only session', async t => {
  const {env, directory, login} = homeApp(t);
  directory.registerHome({id:'original', name:'Old Mill', slug:'mill', publicBranches:[],
    members:[{subject:'member', role:'owner'}]});
  directory.registerHome({id:'orchard', name:'Orchard', slug:'orchard', publicBranches:[], members:[]});
  const owner = await login('member'), outsider = await login('visitor');
  const hash = 'd'.repeat(64);
  const project = '/api/projects/original/';
  const preview = project + 'source-previews/' + hash + '/index.html';
  const frozen = project + 'viewers/' + hash + '/design.html';
  const destination = 'https://preview.example/original/' + hash + '/index.html?receipt=test';
  const reads = [];
  env.PROJECTS = {idFromName:id => id, get:id => ({
    browserSelection:() => ({revisionId:'saved', outputId:null}),
    productionBrowserPreview(path, subject) {
      assert.equal(id, 'original');
      assert.equal(subject, 'member');
      reads.push(path);
      return Response.redirect(destination,302);
    },
    productionBrowserRead(path) {
      assert.equal(id, 'original');
      reads.push(path);
      return new Response('saved renderer', {headers:{'Content-Type':'text/html'}});
    },
  })};
  const worker = createHostedWorker(() => assert.fail('Directory sessions use the project coordinator.'),
    {fetch:() => new Response('workspace shell')});
  const get = (path, cookie, init = {}) => worker.fetch(new Request(origin+path, {
    ...init, headers:{...init.headers, ...(cookie ? {Cookie:cookie} : {})},
  }),env);
  assert.match(owner, /^__Host-turnkey-account=/);
  const shell = '/design.html?projectId=original&revision=saved';
  const checkpoint = await get('/design.html?projectId=original&checkpoint=old', owner);
  assert.equal(checkpoint.headers.get('Location'), shell);
  assert.equal(await (await get(shell, owner)).text(), 'workspace shell');
  const canonical = await get(frozen + '?room=studio', owner);
  assert.equal(canonical.headers.get('Location'), '/design.html?room=studio&projectId=original&branch=main');
  const exact = frozen + '?revision=saved';
  assert.equal(await (await get(exact, owner)).text(), 'saved renderer');

  const embedded = await get(preview, owner, {headers:{'Sec-Fetch-Dest':'iframe'}});
  assert.equal(embedded.status, 302);
  assert.equal(embedded.headers.get('Location'), destination);
  assert.equal(embedded.headers.get('Cache-Control'), 'private, no-store');
  const document = await get(preview, owner, {headers:{'Sec-Fetch-Dest':'document'}});
  assert.match(await document.text(), /sandbox="allow-scripts"/);
  assert.match(document.headers.get('Content-Security-Policy'), /frame-src https:\/\/preview\.example/);
  for (const cookie of [undefined, outsider]) {
    for (const path of [preview, exact, shell]) {
      const response = await get(path, cookie);
      assert.ok([403,404].includes(response.status));
      assert.equal(response.headers.has('Location'), false);
    }
  }
  assert.equal((await get(preview.replace('/original/', '/orchard/'), owner)).status,404);
  assert.deepEqual(reads,[exact,preview,preview]);
});

test('the original public archive alone decides which detached links may be opened anonymously', async t => {
  const {env, directory} = homeApp(t);
  directory.registerHome({id:'original', name:'Old Mill', slug:'old-mill', publicBranches:['main','published']});
  directory.registerHome({id:'cabin', name:'Private Cabin', slug:'cabin', publicBranches:[]});
  env.PROJECTS = {idFromName:id => id, get:() => ({browserSelection:() => null})};
  const attempted = [];
  const worker = createHostedWorker(req => {
    const url = new URL(req.url);
    assert.equal(url.pathname, '/');
    assert.equal(req.headers.has('Cookie'), false);
    assert.equal(req.headers.has('Authorization'), false);
    assert.equal(req.headers.has('X-Project-Token'), false);
    assert.equal(url.searchParams.has('token'), false);
    const revision = url.searchParams.get('revision') || url.searchParams.get('checkpoint');
    attempted.push(revision);
    if (revision === 'layout') return new Response('published capture');
    if (revision === 'frozen') return Response.redirect(origin+'/design-archive/retained/',302);
    if (revision === 'login') return Response.redirect(origin+'/edit?returnTo=%2Fdesign',302);
    if (revision === 'external') return Response.redirect('https://unrelated.example/design-archive/retained/',302);
    return new Response('private archive detail', {status:403});
  });
  const get = path => worker.fetch(new Request(origin+path,{headers:{
    Cookie:'__Host-turnkey-editor='+'a'.repeat(64), Authorization:'Bearer private-fixture', 'X-Project-Token':'fixture',
  }}), env);

  const approved = await get('/old-mill?revision=layout&scope=room%2Flibrary&token=untrusted');
  assert.equal(approved.status,200);
  assert.equal(await approved.text(),'published capture');
  const frozen = await get('/?branch=published&checkpoint=frozen');
  assert.equal(frozen.status,302);
  assert.equal(frozen.headers.get('Location'),origin+'/design-archive/retained/');
  for (const path of ['/?revision=secret','/?revision=login','/?revision=external',
      '/?branch=draft&revision=layout','/cabin?revision=frozen','/?branch=published']) {
    const denied = await get(path);
    assert.equal(denied.status,404,path);
    assert.equal(denied.headers.has('Location'),false);
    assert.doesNotMatch(await denied.text(), /private archive detail|Private Cabin/);
  }
  assert.deepEqual(attempted,['layout','frozen','secret','login','external']);
});

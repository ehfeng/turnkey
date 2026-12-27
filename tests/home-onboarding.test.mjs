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
  const page = await (await visit('/')).text();
  assert.match(page, /Create your home/);
  assert.match(page, /select name="region"/);
  const claim = {name:'Glass House', slug:'glass', requestId:'first',region:'weur'};
  const create = () => post('/api/homes/regional',claim);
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
  const profile = await post('/api/account/profile', {displayName:'Rowan Reader'});
  assert.deepEqual(await profile.json(), {displayName:'Rowan Reader'});
  const ready = await visit(accepted.viewerUrl);
  assert.equal(ready.headers.get('X-Turnkey-Model'), 'ready');
  const viewer = await ready.text();
  assert.match(viewer, /Rowan Reader/);
  const output = viewer.match(/data-output="([^"]+)"/)[1];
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

test('account display names persist across sessions, are private, and can be cleared', async t => {
  const {request, directory, login} = homeApp(t);
  const path = '/api/account/profile';
  const owner = await login('profile-owner'), other = await login('other-account');
  const save = (cookie, displayName, from = origin) => request(path, {method:'POST', headers:{
    Origin:from, Cookie:cookie, 'Content-Type':'application/json',
  }, body:JSON.stringify({displayName, subject:'other-account'})});
  const setup = cookie => request('/new', {headers:{Cookie:cookie}});
  assert.equal((await request(path, {headers:{Cookie:owner}})).status, 405);
  assert.equal((await save('', 'Anonymous')).status, 403);
  assert.equal((await save(owner, 'Cross origin', 'https://other.example')).status, 403);
  for (const invalid of [null, {}, 'a'.repeat(49), '😀'.repeat(25), 'Name\nSecond line', '\tName', 'Name\u007f']) {
    assert.equal((await save(owner, invalid)).status, 400);
  }
  const saved = await save(owner, '  Rowan <Reader>  ');
  assert.equal(saved.status, 200);
  assert.match(saved.headers.get('Cache-Control'), /no-store/);
  assert.deepEqual(await saved.json(), {displayName:'Rowan <Reader>'});
  assert.equal(directory.accountDisplayName('other-account'), '');

  const anotherSession = await login('profile-owner');
  assert.match(await (await setup(anotherSession)).text(), /Rowan &lt;Reader&gt;/);
  assert.doesNotMatch(await (await setup(other)).text(), /Rowan/);
  assert.doesNotMatch(await (await setup('')).text(), /Rowan/);
  assert.deepEqual(await (await save(anotherSession, '  ')).json(), {displayName:''});
  assert.doesNotMatch(await (await setup(owner)).text(), /Rowan/);
});

test('account icons persist across sessions and can be edited independently of the name', async t => {
  const {request, directory, login} = homeApp(t);
  const owner = await login('icon-owner');
  const save = (cookie, input) => request('/api/account/profile', {method:'POST', headers:{
    Origin:origin, Cookie:cookie, 'Content-Type':'application/json',
  }, body:JSON.stringify(input)});
  assert.equal((await save('', {icon:'owl'})).status, 403);
  for (const icon of [null, 1, ['owl'], 'https://example.com/face', 'toString', 'OWL']) {
    assert.equal((await save(owner, {displayName:'Never written',icon})).status, 400);
  }
  assert.deepEqual(directory.accountProfile('icon-owner'), {displayName:'',icon:''});

  const updated = await save(owner, {displayName:'  Rowan  ',icon:'owl',subject:'other-account'});
  assert.equal(updated.status,200);
  assert.match(updated.headers.get('Cache-Control'), /no-store/);
  assert.deepEqual(await updated.json(), {displayName:'Rowan',icon:'owl'});
  assert.deepEqual(directory.accountProfile('other-account'), {displayName:'',icon:''});
  const second = await login('icon-owner');
  assert.deepEqual(await (await save(second, {icon:'cat'})).json(), {displayName:'Rowan',icon:'cat'});
  assert.deepEqual(await (await save(owner, {displayName:'Robin'})).json(), {displayName:'Robin'});
  assert.deepEqual(directory.accountProfile('icon-owner'), {displayName:'Robin',icon:'cat'});
  assert.deepEqual(await (await save(second, {icon:''})).json(), {displayName:'Robin',icon:''});
});

test('an older account directory still serves signed-in pages during an app upgrade', async t => {
  const {request, env, directory, login} = homeApp(t);
  const account = await login('directory-account');
  const legacyToken = 'e'.repeat(64);
  const legacyHash = createHash('sha256').update(legacyToken).digest('hex');
  env.SESSION_DIRECTORY = {idFromName:id => id, get:() => ({
    getEditorSession:hash => hash === legacyHash ? {subject:'directory-editor'} : null,
  })};
  env.HOME_DIRECTORY.get = () => ({
    getAccountSession(hash) {
      const current = directory.getAccountSession(hash);
      return current && {subject:current.subject};
    },
    homes:subject => directory.homes(subject),
  });
  for (const cookie of [account, '__Host-turnkey-editor='+legacyToken]) {
    const setup = await request('/new', {headers:{Cookie:cookie}});
    assert.equal(setup.status, 200);
    const html = await setup.text();
    assert.match(html, /Sign out/);
    assert.doesNotMatch(html, /Display name/);
    assert.doesNotMatch(html, /select name="region"/);
    const save = await request('/api/account/profile', {method:'POST', headers:{
      Cookie:cookie, Origin:origin, 'Content-Type':'application/json',
    }, body:JSON.stringify({displayName:'Pending migration'})});
    assert.equal(save.status, 503);
  }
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

  const editorLogin = await post('/api/editor/sign-in', '');
  assert.equal(editorLogin.headers.has('Clear-Site-Data'), false);
  let account = await login('new-owner');
  let both = editorCookie + '; ' + account;
  assert.equal(await landing(both), '/fern');
  const save = (cookie, displayName) => request('/api/account/profile', {method:'POST', headers:{
    Origin:origin, Cookie:cookie, 'Content-Type':'application/json',
  }, body:JSON.stringify({displayName})});
  assert.deepEqual(await (await save(editorCookie, 'Legacy Reviewer')).json(), {displayName:'Legacy Reviewer'});
  assert.deepEqual(await (await save(both, 'Account Reviewer')).json(), {displayName:'Account Reviewer'});
  const setup = cookie => request('/new', {headers:{Cookie:cookie}});
  assert.match(await (await setup(editorCookie)).text(), /Legacy Reviewer/);
  const bothSetup = await (await setup(both)).text();
  assert.match(bothSetup, /Account Reviewer/);
  assert.doesNotMatch(bothSetup, /Legacy Reviewer/);
  const denied = await request('/auth/sign-out', {method:'POST', headers:{Origin:'https://other.example', Cookie:both}});
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.has('Clear-Site-Data'), false);
  const accountExit = await post('/auth/sign-out', both);
  assert.equal(accountExit.status, 303);
  assert.equal(accountExit.headers.get('Location'), '/');
  assert.equal(accountExit.headers.get('Clear-Site-Data'), '"cache"');
  assert.deepEqual(accountExit.headers.getSetCookie().map(c => c.split(';')[0]), ['__Host-turnkey-account=']);
  assert.equal(await landing(editorCookie), '/original');
  await post('/api/editor/sign-out', editorCookie);

  account = await login('new-owner');
  await post('/api/editor/sign-in', account);
  both = account + '; ' + editorCookie;
  const editorExit = await post('/api/editor/sign-out', both);
  assert.equal(editorExit.status, 303);
  assert.equal(editorExit.headers.get('Clear-Site-Data'), '"cache"');
  assert.deepEqual(editorExit.headers.getSetCookie().map(c => c.split(';')[0]), ['__Host-turnkey-editor=']);
  assert.equal(await landing(account), '/fern');
  assert.equal(await landing(editorCookie), null);
});

test('compatibility sign-out clears the HTTP cache only on completion and preserves the original response', async t => {
  const {request, env} = homeApp(t);
  delete env.IDENTITY_ORIGIN;
  delete env.HOME_DIRECTORY;
  let original;
  env.COMPATIBILITY = {fetch:() => original};
  const exit = (method = 'POST') => request('/api/editor/sign-out', {method, headers:{Origin:origin}});
  for (const status of [302, 303, 304, 307, 308, 403, 500]) {
    const cookie = status < 304 ? 'other=; Max-Age=0' : '__Host-turnkey-editor=; Max-Age=0';
    original = new Response(null, {status, headers:{Location:'/login', 'Set-Cookie':cookie}});
    assert.equal((await exit()).headers.has('Clear-Site-Data'), false, String(status));
  }
  original = new Response(null, {status:204});
  assert.equal((await exit('GET')).headers.has('Clear-Site-Data'), false);
  assert.equal((await exit()).headers.get('Clear-Site-Data'), '"cache"');
  for (const directive of ['"cache"', '"*"']) {
    original = new Response(null, {status:204, headers:{'Clear-Site-Data':directive}});
    assert.equal((await exit()).headers.get('Clear-Site-Data'), directive);
  }
  const cookies = ['other=value', '__Host-turnkey-editor=deleted; Secure; Path=/; Max-Age=0'];
  original = new Response('Signed out', {status:302, headers:{Location:'/', 'Clear-Site-Data':'"clientHints"'}});
  for (const cookie of cookies) original.headers.append('Set-Cookie', cookie);
  const result = await exit();
  assert.equal(result.status, 302);
  assert.equal(result.headers.get('Location'), '/');
  assert.equal(result.headers.get('Clear-Site-Data'), '"clientHints", "cache"');
  assert.deepEqual(result.headers.getSetCookie(), cookies);
  assert.equal(await result.text(), 'Signed out');
});

test('verified Google owners open their migrated home on first sign-in while new users can create theirs', async t => {
  const invitedEmail = 'rowan@example.org';
  const profiles = {
    bound:{sub:'existing-owner'},
    invited:{sub:'new-owner', email:'  ROWAN@example.org ', email_verified:true},
    other:{sub:'first-visitor', email:'visitor@example.org', email_verified:true},
    missingEmail:{sub:'another-subject'},
    unverified:{sub:'different-subject', email:invitedEmail, email_verified:false},
    impostor:{sub:'different-subject', email:invitedEmail, email_verified:'true'},
    reassigned:{sub:'replacement-subject', email:invitedEmail, email_verified:true},
  };
  const {request, directory, login, env} = homeApp(t, key => profiles[key]);
  // An existing account began its subject-only sign-in before migration.
  const beforeRegistration = await request('/auth/google');
  const started = new URL(beforeRegistration.headers.get('Location'));
  assert.equal(started.searchParams.get('scope'), 'openid');
  const registration = {id:'original', name:'Quarry House', slug:'quarry-house', publicBranches:[],
    members:[{subject:'existing-owner', role:'owner'}],
    invitations:[{emailHash:createHash('sha256').update(invitedEmail).digest('hex'), role:'owner'}]};
  directory.registerHome(registration);
  const scope = async () => new URL((await request('/auth/google')).headers.get('Location')).searchParams.get('scope');
  const root = cookie => request('/', {headers:{Cookie:cookie}});
  env.ORIGINAL_CONNECTOR = 'legacy';
  const oldCookie = '__Host-turnkey-editor='+'a'.repeat(64);
  const oldDigest = createHash('sha256').update('a'.repeat(64)).digest('hex');
  env.SESSION_DIRECTORY = {idFromName:id => id, get:() => ({
    getEditorSession:hash => hash===oldDigest ? {subject:'new-owner'} : null,
  })};
  for (const path of ['/', '/quarry-house', '/design.html?projectId=original']) {
    const visit = await request(path, {headers:{Cookie:oldCookie}});
    assert.equal(visit.status, 302);
    const loginUrl = new URL(visit.headers.get('Location'), origin);
    assert.equal(loginUrl.pathname, '/auth/google');
    assert.equal(loginUrl.searchParams.get('returnTo'), path);
  }
  assert.equal(await scope(), 'openid email');
  const callback = '/auth/google/callback?' + new URLSearchParams({code:'bound', state:started.searchParams.get('state')});
  const existing = await request(callback, {headers:{Cookie:beforeRegistration.headers.get('Set-Cookie').split(';')[0]}});
  assert.equal(existing.status, 303);
  assert.equal((await root(existing.headers.getSetCookie()[0].split(';')[0])).headers.get('Location'), '/quarry-house');
  for (const key of ['missingEmail','unverified','impostor','other']) {
    const visitor = await root(await login(key));
    assert.equal(visitor.status, 200);
    assert.match(await visitor.text(), /Create your home/);
    assert.equal(directory.membership(profiles[key].sub, 'original'), null);
  }
  for (const [key, subject] of [['bound','existing-owner'], ['invited','new-owner']]) {
    const landing = await root(await login(key));
    assert.equal(landing.status, 302);
    assert.equal(landing.headers.get('Location'), '/quarry-house');
    assert.deepEqual(directory.membership(subject, 'original'), {subject, role:'owner'});
  }
  assert.equal(await scope(), 'openid');
  assert.match(await (await root(await login('reassigned'))).text(), /Create your home/);
  directory.revoke('new-owner', 'original');
  directory.registerHome(registration);
  assert.match(await (await root(await login('invited'))).text(), /Create your home/);
});

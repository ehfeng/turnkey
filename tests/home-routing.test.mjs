import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {homeApp, origin} from './fixtures/home-app.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');

// Reuse a revision name, branch and room label to exercise cache boundaries.
// The directory and storage reads are real. Only the external RPCs are stubs.
async function fixture(t) {
  const {directory, env, login, request} = homeApp(t);
  const objects = new Map();
  function put(prefix, value) {
    const bytes = Buffer.from(JSON.stringify(value));
    const sha256 = hash(bytes);
    objects.set(prefix+sha256, bytes);
    return {sha256, byteLength:bytes.length};
  }
  const bucket = {
    get(key) {
      const bytes = objects.get(key);
      return bytes && {size:bytes.length, body:bytes, arrayBuffer:() => bytes, json:() => JSON.parse(bytes)};
    },
    head(key) { return this.get(key); },
  };
  const layouts = [], sockets = [];
  const coordinators = new Map();
  let nextRoom = 0;
  Object.assign(env, {
    PROJECT_ID:'a',
    PROJECT_ASSETS:bucket, SOURCE_OUTPUTS:bucket, APP_ASSETS:{fetch:() => new Response('workspace')},
    PROJECTS:{idFromName:name => name, get:id => coordinators.get(id)},
    REVIEW_ROOMS:{
      newUniqueId:() => 'invite-'+ ++nextRoom, idFromString:id => id,
      get:room => ({fetch(request) {
        if (typeof request === 'string') return Response.json({room});
        sockets.push({room, path:new URL(request.url).pathname});
        return new Response('joined');
      }}),
    },
  });
  const sessions = {both:await login('both'), secondDevice:await login('both'),
    onlyA:await login('onlyA'), fresh:await login('fresh')};
  function register({id, name, slug, level, room, members, published}) {
    directory.registerHome({id, name, slug, publicBranches:published ? ['main'] : [],
      members:[{subject:'owner',role:'owner'}, ...members.map(subject => ({subject, role:'editor'}))]});
    const source = 'turnkey-source/'+id+'/';
    const scene = put(source+'files/', {
      model:{levels:[{id:level}], rooms:[{id:room, name:'Study', levelId:level}]}, design:{instances:[]},
    });
    const files = {'scene.json':scene.sha256};
    const output = hash(JSON.stringify(files));
    objects.set(source+'manifests/'+output, Buffer.from(JSON.stringify({files})));
    const review = 'turnkey-projects/'+id+'/review/files/';
    const photo = put(review, 'photo-'+id);
    const photoPath = 'review-evidence/'+photo.sha256+'.jpg';
    const descriptor = put(review, {schemaVersion:1, title:name});
    const inventory = put(review, {schemaVersion:1, files:{'review.json':descriptor,[photoPath]:photo}});
    const coordinator = {
      output, photoPath,
      publishedBranch:published ? 'main' : null,
      browserSelection({revision = 'shared', branch}, publicOnly) {
        if (publicOnly && (!this.publishedBranch || (branch && branch !== this.publishedBranch))) return null;
        branch ??= this.publishedBranch || 'main';
        if (!['shared','rev-'+id,'archive'].includes(revision)) return null;
        return {revisionId:revision, outputId:revision === 'archive' ? null : output, branch};
      },
      publicBrowserOutput(value) { return published && value === output; },
      productionBrowserRead(path) {
        assert.ok(path.startsWith('/api/projects/'+id+'/'));
        return Response.json({projectId:id, state:{records:{evidence:[{id:'turnkey:house-review',sha256:inventory.sha256}]}}});
      },
      productionLayout(subject, action) {
        layouts.push({id, subject, action});
        return {status:200, value:{id}};
      },
      firstModelStatus() { return {state:'unavailable'}; },
    };
    coordinators.set(id, coordinator);
    return coordinator;
  }
  const a = register({id:'a', name:'Mill', slug:'mill', level:'ground', room:'study', members:['both','onlyA'], published:true});
  const b = register({id:'b', name:'Pier House', slug:'design-pier', level:'deck', room:'cabin', members:['both'], published:false});
  function get(path, account, init = {}) {
    const headers = new Headers(init.headers);
    if (account) headers.set('Cookie', sessions[account]);
    return request(path, {...init, headers});
  }
  const post = (path, account, data, from = origin) => get(path, account, {
    method:'POST', headers:{Origin:from, 'Content-Type':'application/json'}, body:JSON.stringify(data),
  });
  return {a, b, directory, env, get, post, objects, layouts, sockets, sessions};
}

// Count calls across the binding, excluding lookups within the directory.
function trackDirectory(env, directory, overrides = {}) {
  const calls = [];
  env.HOME_DIRECTORY.get = () => new Proxy(directory, {
    get(target, name) {
      return (...args) => {
        calls.push(name);
        return overrides[name] ? overrides[name](...args) : target[name](...args);
      };
    },
  });
  return calls;
}

test('only explicit switches and creations change the selected home across devices', async t => {
  const {get, post, directory, env} = await fixture(t);
  const anonymous = await (await get('/')).text();
  assert.match(anonymous, /Continue with Google/);
  assert.doesNotMatch(anonymous, /data-sign-out/);
  assert.match(await (await get('/new')).text(), /href="\/auth\/google\?returnTo=%2F"/);
  assert.match(await (await get('/new', 'both')).text(), /Create your home/);
  assert.match(await (await get('/', 'fresh')).text(), /Create your home/);
  const destination = async account => {
    const response = await get('/', account);
    assert.equal(response.status, 302);
    assert.equal(await response.text(), '');
    return response.headers.get('Location');
  };
  assert.equal(await destination('both'), '/mill');
  assert.equal(await destination('onlyA'), '/mill');
  assert.equal((await post('/api/homes/select','onlyA',{id:'b'})).status, 404);
  assert.equal((await post('/api/homes/select','both',{id:'b'},'https://other.example')).status, 403);
  assert.deepEqual(await (await post('/api/homes/select','both',{id:'b'})).json(), {url:'/design-pier'});
  assert.equal(await destination('secondDevice'), '/design-pier');
  const bookmark = await (await get('/?revision=rev-a&scope=room/study','both')).text();
  assert.match(bookmark, /data-project-id="a" data-project-revision="rev-a"/);
  assert.match(bookmark, /revision=rev-a&amp;room=study/);
  const direct = await (await get('/design-pier?revision=rev-b&scope=room/cabin','both')).text();
  assert.match(direct, /data-project-id="b" data-project-revision="rev-b"/);
  assert.match(direct, /data-layout-api="\/api\/projects\/b\/review-layout\/"/);
  assert.match(direct, /data-rooms-api="\/api\/projects\/b\/rooms"/);
  assert.match(direct, /data-sign-out="\/auth\/sign-out"/);
  assert.equal(await destination('both'), '/design-pier');
  env.ALLOW_CREATION = false;
  const noHomes = await (await get('/', 'fresh')).text();
  assert.match(noHomes, /data-onboarding="no-homes"/);
  assert.match(noHomes, /data-sign-out="\/auth\/sign-out"/);
  assert.equal((await post('/api/homes','both',{name:'C',slug:'c',requestId:'new'})).status, 404);
  assert.equal(await destination('both'), '/design-pier');
  env.REDIRECT_HOME = false;
  assert.match(await (await get('/', 'both')).text(), /data-project-id="a"/);
  assert.match(await (await get('/design-pier', 'both')).text(), /data-project-id="b"/);
  env.REDIRECT_HOME = true;
  assert.equal(await destination('both'), '/design-pier');
  directory.revoke('both','b');
  assert.equal(await destination('secondDevice'), '/mill');
});

test('older main gets an update prompt and other branches get a shortcut while Project versions keeps the selection', async t => {
  const {get} = await fixture(t);
  function link(html, label) {
    const anchor = [...html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)]
      .find(([, , text]) => text.includes(label));
    assert.ok(anchor, 'Expected a link to ' + label);
    const url = new URL(anchor[1].replaceAll('&amp;', '&'), origin);
    assert.equal(url.origin, origin);
    assert.equal(url.hash, '');
    return url;
  }
  const saved = await (await get('/design-pier?projectRevision=rev-b&scope=room/cabin&compare=before&history=on&session=stale','both')).text();
  assert.match(saved, /New design available/);
  assert.doesNotMatch(saved, /Latest main/);
  const latest = link(saved, 'View latest');
  assert.equal(latest.pathname, '/design-pier');
  assert.deepEqual(Object.fromEntries(latest.searchParams), {branch:'main', scope:'room/cabin'});
  const versions = link(saved, 'Project versions');
  assert.equal(versions.pathname, '/design.html');
  assert.deepEqual(Object.fromEntries(versions.searchParams), {
    projectId:'b', branch:'main', revision:'rev-b', room:'cabin', pane:'versions',
  });
  const current = await (await get(latest.pathname + latest.search,'both')).text();
  assert.match(current, /data-project-id="b" data-project-revision="shared"/);
  for (const html of [current, await (await get('/design-pier?revision=shared','both')).text(),
    await (await get('/mill?checkpoint=saved')).text()]) {
    assert.match(html, /<span id="current-main" role="status">✓ Latest main<\/span>/);
    assert.doesNotMatch(html, /id="latest-main"|New design available|View latest/);
  }

  // Both branches point to the same revision. Switching still changes the active branch.
  const alternative = await (await get('/?projectId=b&designBranch=alternate&checkpoint=saved','both')).text();
  assert.doesNotMatch(alternative, /New design available|View latest|✓ Latest main/);
  const main = link(alternative, 'Latest main');
  assert.equal(main.pathname, '/');
  assert.deepEqual(Object.fromEntries(main.searchParams), {projectId:'b', branch:'main'});
});

test('private links and connector discovery keep the name and slug private', async t => {
  const {get} = await fixture(t);
  for (const account of [undefined, 'onlyA']) {
    for (const path of ['/design-pier', '/?projectId=b&revision=shared', '/design.html?projectId=b', '/unknown']) {
      const result = await get(path, account);
      assert.equal(result.status, 404, path);
      assert.equal(result.headers.get('Location'), null);
      const text = await result.text();
      assert.match(text, /Project unavailable/);
      assert.doesNotMatch(text, /Pier House|Copy setup prompt/);
      if (path.includes('projectId')) assert.doesNotMatch(text, /design-pier/);
    }
  }
  const metadata = await get('/.well-known/oauth-protected-resource/api/projects/b/mcp');
  assert.doesNotMatch(await metadata.text(), /Pier House|design-pier/);
  const publicHome = await (await get('/mill?revision=rev-a')).text();
  assert.match(publicHome, /data-member="false"/);
  assert.doesNotMatch(publicHome, /home-switcher|Browse versions|Project versions/);
  assert.equal((await get('/design-pier?projectId=a','both')).status, 404);
});

test('a published non-default branch can load its revision-pinned review data', async t => {
  const {get, a} = await fixture(t);
  a.publishedBranch = 'release';
  assert.equal((await get('/mill?branch=main')).status,404);
  const page = await (await get('/mill?branch=release')).text();
  assert.doesNotMatch(page, /Latest main|New design available|View latest/);
  const path = /data-review-data="([^"]+)"/.exec(page)?.[1];
  assert.ok(path);
  assert.equal((await (await get(path)).json()).title, 'Mill');
});

test('shared branch and revision names retain separate assets, workspace reads and layout writes', async t => {
  const {a, b, get, post, layouts, directory} = await fixture(t);
  const prefix = '/api/projects/b/';
  const model = prefix+'review-model/shared/'+b.output+'/scene.json';
  const photo = prefix+'review/shared/'+b.photoPath;
  const publicModel = '/api/public/a/preview/'+a.output+'/scene.json';
  const editorKey = async path => {
    const page = await (await get(path,'both')).text();
    const key = /data-editor-key="([^"]+)"/.exec(page)?.[1];
    assert.ok(key);
    return key;
  };
  assert.notEqual(await editorKey('/mill'), await editorKey('/design-pier'));
  const sceneA = await (await get(publicModel)).json();
  const sceneB = await (await get(model,'both')).json();
  assert.equal(sceneA.model.rooms[0].id,'study');
  assert.equal(sceneB.model.rooms[0].id,'cabin');
  assert.equal((await get('/api/public/b/preview/'+b.output+'/scene.json')).status,404);
  assert.equal((await get(model.replace(b.output, a.output),'both')).status,404);
  assert.equal((await (await get('/api/projects/a/review/shared/review.json')).json()).title,'Mill');
  assert.equal((await (await get(prefix+'review/shared/review.json','both')).json()).title,'Pier House');
  assert.equal(await (await get(photo,'both')).text(),'"photo-b"');
  assert.equal((await (await get(prefix+'history','both')).json()).projectId,'b');
  await post('/api/homes/select','both',{id:'b'});
  assert.equal((await post('/api/projects/a/review-layout/save','both',{revisionId:'shared'})).status,200);
  assert.deepEqual(layouts,[{id:'a', subject:'both', action:'save'}]);
  directory.revoke('both','b');
  for (const account of ['onlyA','both',undefined]) {
    for (const path of [model, photo, prefix+'materials/shared/', prefix+'history', prefix+'assets/'+hash('photo'),
      prefix+'blobs/'+hash('photo'), prefix+'revisions/shared', prefix+'branches']) {
      assert.ok([403,404].includes((await get(path, account)).status), path);
    }
    assert.equal((await post(prefix+'review-layout/save',account,{revisionId:'shared'})).status,401);
  }
  assert.equal(layouts.length,1);
});

test('the landing redirect checks the current default home with the session', async t => {
  const {directory, env, get} = await fixture(t);
  const calls = trackDirectory(env, directory);
  assert.equal((await get('/', 'both')).headers.get('Location'), '/mill');
  assert.deepEqual(calls.splice(0), ['getAccountSession']);
  directory.revoke('both','a');
  assert.equal((await get('/', 'both')).headers.get('Location'), '/design-pier');
  assert.deepEqual(calls.splice(0), ['getAccountSession']);
  const old = trackDirectory(env, directory, {getAccountSession:hash => directory.getAccountSession(hash)});
  assert.equal((await get('/', 'both')).headers.get('Location'), '/design-pier');
  assert.deepEqual(old, ['getAccountSession','defaultHome']);
});

test('signed-in viewer and workspace pages each make one fresh directory lookup', async t => {
  const {directory, env, get, post} = await fixture(t);
  assert.equal((await post('/api/account/profile','both',{displayName:'Finch',icon:'owl'})).status, 200);
  const calls = trackDirectory(env, directory);
  const shell = '/design.html?projectId=b&branch=main';
  const paths = ['/design-pier','/?projectId=b',shell];
  for (const path of paths) {
    for (const method of ['GET','HEAD']) {
      const page = await get(path,'both',{method});
      assert.equal(page.status, 200, path);
      assert.deepEqual(calls.splice(0), [path === '/design-pier' ? 'projectBySlug' : 'projectById'], path);
      const html = await page.text();
      if (method === 'HEAD') assert.equal(html, '');
      else if (path === shell) assert.equal(html, 'workspace');
      else {
        assert.match(html, /Project members/);
        assert.match(html, /data-home="a">Mill/);
        assert.match(html, /data-home="b" aria-current="page">Pier House/);
        assert.match(html, /value="Finch"/);
        assert.match(html, /value="owl"[^>]* checked/);
      }
    }
  }
  directory.revoke('both','b');
  for (const path of paths) assert.equal((await get(path,'both')).status, 404, path);
});

test('viewer pages prefer a signed-in nonmember over a legacy editor with access', async t => {
  const {env, get, sessions} = await fixture(t);
  const token = 'e'.repeat(64), legacy = '__Host-turnkey-editor='+token;
  env.SESSION_DIRECTORY = {idFromName:id => id, get:() => ({
    getEditorSession:digest => digest === hash(token) ? {subject:'both'} : null,
  })};
  const visit = (path, Cookie) => get(path, undefined, {headers:{Cookie}});
  assert.equal((await visit('/design-pier',legacy)).status, 200);
  for (const path of ['/design-pier','/?projectId=b']) {
    const denied = await visit(path, sessions.onlyA+'; '+legacy);
    assert.equal(denied.status, 404, path);
    assert.match(await denied.text(), /data-sign-out="\/auth\/sign-out"/);
  }
});

test('older directories fall back to a fresh account and membership lookup for viewer pages', async t => {
  const {directory, env, get} = await fixture(t);
  let revoke = false;
  trackDirectory(env, directory, {
    projectBySlug:slug => directory.projectBySlug(slug),
    // 0.66.0 returns a member by ID but no viewer snapshot.
    projectById(id, {sessionDigest}) {
      const result = directory.projectById(id,{sessionDigest});
      assert.equal(result.member?.subject, 'both');
      if (revoke) directory.revoke('both',id);
      return result;
    },
  });
  for (const path of ['/design-pier','/?projectId=b']) {
    const page = await get(path,'both');
    assert.equal(page.status, 200, path);
    assert.match(await page.text(), /data-home="a">Mill/);
  }
  revoke = true;
  assert.equal((await get('/?projectId=b','both')).status, 404);
});

test('signed-in API reads resolve fresh membership in one directory trip and support older directories', async t => {
  const {b, directory, env, get, post} = await fixture(t);
  const profile = {displayName:'Finch',icon:'owl'};
  assert.equal((await post('/api/account/profile','both',profile)).status, 200);
  let legacy = false, member;
  const calls = trackDirectory(env, directory, {
    projectById(id, options) {
      const result = directory.projectById(id, legacy ? undefined : options);
      member = result?.member;
      return result;
    },
  });
  const paths = ['/api/projects/b/branches', '/api/projects/b/review-model/shared/'+b.output+'/scene.json'];
  for (const path of paths) {
    calls.length = 0;
    assert.equal((await get(path, 'both')).status, 200);
    assert.deepEqual(calls, ['projectById']);
    assert.deepEqual(member, {subject:'both',role:'editor',...profile,supportsSharing:true});
    assert.equal((await get(path, 'onlyA')).status, 403);
    assert.equal(member, null);
  }
  directory.revoke('both','b');
  assert.equal((await get(paths[1], 'both')).status, 403);
  legacy = true;
  calls.length = 0;
  assert.equal((await get('/api/projects/a/branches', 'both')).status, 200);
  assert.deepEqual(calls, ['projectById','getAccountSession','membership']);
  assert.equal((await get(paths[0], 'both')).status, 403);
});

test('review sessions stay with the creating project and recheck access on socket upgrade', async t => {
  const {get, post, sockets, directory} = await fixture(t);
  const path = '/api/projects/b/rooms';
  const invite = {revision:'shared', branch:'main', protocolVersion:1};
  assert.equal((await post(path,'onlyA',invite)).status,404);
  const {room} = await (await post(path,'both',invite)).json();
  const join = (route, account) => get(route+'/ws?room='+room, account, {headers:{Origin:origin, Upgrade:'websocket'}});
  assert.equal((await join(path,'both')).status,200);
  assert.equal((await join('/api/projects/a/rooms','both')).status,404);
  assert.equal((await join('/api/rooms','onlyA')).status,404);
  assert.equal((await join(path,'onlyA')).status,404);
  directory.revoke('both','b');
  assert.equal((await join(path,'both')).status,404);
  assert.deepEqual(sockets,[{room, path:'/api/rooms/ws'}]);
});

test('old snapshots and missing scene files never offer to start a new model', async t => {
  const {b, get, env, objects} = await fixture(t);
  env.COMPATIBILITY = {fetch:request => new Response(new URL(request.url).pathname+new URL(request.url).search)};
  assert.equal(await (await get('/mill?revision=archive&scope=room/study','both')).text(), '/?revision=archive&scope=room/study');
  assert.equal(await (await get('/?revision=archive')).text(), '/?revision=archive');
  objects.delete('turnkey-source/b/manifests/'+b.output);
  for (const path of ['/design-pier?revision=archive', '/design-pier?revision=shared']) {
    const page = await get(path, 'both');
    assert.equal(page.headers.get('X-Turnkey-Model'),'unavailable',path);
    assert.match(await page.text(), /Check status/);
  }
});

function expectPreviewError(log, expected) {
  assert.equal(log.mock.callCount(), 1);
  const args = log.mock.calls[0].arguments;
  const {elapsedMs} = args[0];
  assert.ok(Number.isInteger(elapsedMs) && elapsedMs >= 0);
  // An exact allowlist excludes the URL, cookies, identity, message and stack.
  assert.deepEqual(args, [{event:'preview_unavailable', projectId:'b', elapsedMs, ...expected}]);
  log.mock.resetCalls();
}

test('preview selection errors log one safe event and preserve the member error page', async t => {
  const {b, get} = await fixture(t);
  const log = t.mock.method(console, 'error', () => {});
  const rayId = '0123456789abcdef-SJC';
  b.browserSelection = () => { throw new TypeError('private storage detail'); };
  const page = await get('/design-pier?revision=private-revision&token=secret', 'both', {
    headers:{'CF-Ray':rayId, Authorization:'Bearer private-token'},
  });
  assert.equal(page.status, 503);
  assert.equal(page.headers.get('X-Turnkey-Model'), 'unavailable');
  const html = await page.text();
  assert.match(html, /Preview status unavailable/);
  assert.doesNotMatch(html, /private storage detail|TypeError/);
  expectPreviewError(log, {
    method:'GET', stage:'selection', reason:'exception',
    revisionId:null, rayId, errorType:'TypeError',
  });
});

test('preview inventory errors preserve the upstream status and reject invalid ray IDs', async t => {
  const {b, get} = await fixture(t);
  const log = t.mock.method(console, 'error', () => {});
  b.productionBrowserRead = () => new Response('private upstream detail', {status:503});
  const page = await get('/design-pier', 'both', {headers:{'CF-Ray':'private-forged-value'}});
  assert.equal(page.status, 503);
  assert.equal(page.headers.get('X-Turnkey-Model'), 'unavailable');
  expectPreviewError(log, {
    method:'GET', stage:'inventory', reason:'exception', errorType:'Error', upstreamStatus:503,
    revisionId:'shared', rayId:null,
  });
});

test('preview diagnostics distinguish a missing output from missing or corrupt stored files', async t => {
  const {b, get, objects} = await fixture(t);
  const log = t.mock.method(console, 'error', () => {});
  b.firstModelStatus = revisionId => ({state:'ready', revisionId});
  const check = async (revisionId, stage, reason) => {
    const page = await get('/design-pier?revision='+revisionId, 'both', {method:'HEAD'});
    assert.equal(page.status, 503);
    assert.equal(page.headers.get('X-Turnkey-Model'), 'unavailable');
    assert.equal(await page.text(), '');
    expectPreviewError(log, {method:'HEAD', revisionId, stage, reason, rayId:null});
  };
  await check('archive', 'status', 'output_missing');
  const manifest = 'turnkey-source/b/manifests/'+b.output;
  const {files} = JSON.parse(objects.get(manifest));
  const scene = 'turnkey-source/b/files/'+files['scene.json'];
  objects.delete(scene);
  await check('shared', 'model', 'scene_missing');
  objects.set(scene, Buffer.from('private scene contents'));
  await check('shared', 'model', 'scene_invalid');
  objects.set(manifest, Buffer.from(JSON.stringify({files:{'scene.json':'0'.repeat(64)}})));
  await check('shared', 'model', 'manifest_invalid');
  objects.delete(manifest);
  await check('shared', 'model', 'manifest_missing');
});

test('normal preview states and denied requests do not log availability errors', async t => {
  const {b, get} = await fixture(t);
  const log = t.mock.method(console, 'error', () => {});
  assert.equal((await get('/design-pier')).status, 404);
  assert.equal((await get('/design-pier', 'both')).status, 200);
  b.firstModelStatus = revisionId => ({state:'building', revisionId});
  const pending = await get('/design-pier?revision=archive', 'both');
  assert.equal(pending.headers.get('X-Turnkey-Model'), 'building');
  assert.equal(log.mock.callCount(), 0);
});

test('a retained original-only room service accepts original invitations and stays off in other homes', async t => {
  const {env, get, post, sockets} = await fixture(t);
  env.REVIEW_ROOMS_ORIGINAL_ONLY = true;
  const invite = {revision:'shared', branch:'main', protocolVersion:1};
  assert.match(await (await get('/mill', 'both')).text(), /data-rooms-api="[^"]+rooms"/);
  assert.doesNotMatch(await (await get('/design-pier', 'both')).text(), /data-rooms-api="[^"]+"/);
  const {room} = await (await post('/api/rooms', 'both', invite)).json();
  const headers = {Origin:origin, Upgrade:'websocket'};
  assert.equal((await get('/api/rooms/ws?room='+room, 'both', {headers})).status, 200);
  assert.equal((await post('/api/projects/b/rooms', 'both', invite)).status, 404);
  assert.equal((await get('/api/projects/b/rooms/ws?room='+room, 'both', {headers})).status, 404);
  assert.deepEqual(sockets, [{room, path:'/api/rooms/ws'}]);
});

test('archiving the original home closes public, member and legacy routes until restored', async t => {
  const {a, directory, env, get, post, sockets} = await fixture(t);
  env.ORIGINAL_CONNECTOR = 'legacy';
  env.DESIGN_REQUEST_PROJECTS = ['a'];
  const legacy = t.mock.fn(() => new Response('legacy'));
  env.SESSION_DIRECTORY = {idFromName:id => id, get:() => ({fetch:legacy})};
  env.COMPATIBILITY = {fetch:legacy};
  const original = {projectId:'a'};
  const preview = '/api/public/a/preview/'+a.output+'/scene.json';
  const {room} = await (await post('/api/rooms','both',{revision:'shared',protocolVersion:1})).json();
  const join = () => get('/api/rooms/ws?room='+room,'both',{headers:{Origin:origin,Upgrade:'websocket'}});
  assert.equal((await get('/api/mcp')).status,200);
  assert.equal((await get(preview)).status,200);

  const archived = await directory.changeHome('owner','archive_home',original);
  assert.equal(archived.project?.id,'a');
  for (const path of ['/mill','/?projectId=a','/?revision=shared','/design.html?projectId=a',
    '/api/projects/a/history','/api/projects/a/review/shared/review.json','/design-requests?projectId=a',
    '/api/mcp','/design-archive/first/index.html',preview]) {
    for (const account of ['both',undefined]) assert.equal((await get(path,account)).status,404,path);
  }
  assert.equal((await post('/api/mcp','both',{method:'tools/list'})).status,404);
  assert.equal((await join()).status,404);
  assert.equal(sockets.length,0);
  assert.equal(legacy.mock.callCount(),1);
  assert.equal((await get('/','both')).headers.get('Location'),'/design-pier');
  assert.equal((await get('/design-pier','both')).status,200);
  assert.equal((await post('/api/homes/select','both',{id:'a'})).status,404);
  env.REDIRECT_HOME = false;
  assert.equal((await get('/','both')).status,404);

  const restored = await directory.changeHome('owner','restore_home',original);
  assert.equal(restored.project?.id,'a');
  assert.equal((await get('/api/mcp')).status,200);
  assert.equal((await get(preview)).status,200);
  assert.equal((await join()).status,200);
});

test('archiving a home during review setup prevents a late room registration', async t => {
  const {a, directory, env, post} = await fixture(t);
  const selection = a.browserSelection.bind(a);
  a.browserSelection = async (...args) => {
    const selected = selection(...args);
    await directory.changeHome('owner','archive_home',{projectId:'a'});
    return selected;
  };
  const room = t.mock.method(env.REVIEW_ROOMS,'get');
  assert.equal((await post('/api/rooms','both',{revision:'shared',protocolVersion:1})).status,404);
  assert.equal(room.mock.callCount(),0);
  assert.ok(!directory.review('invite-1'));
});

test('automatic presence authenticates members on each project upgrade independently of invitation rooms', async t => {
  const {a,env,get,post,directory} = await fixture(t);
  const headers = {Origin:origin,Upgrade:'websocket'};
  const route = id => '/api/projects/'+id+'/presence?revision=shared&branch=main';
  const join = (id,account) => get(route(id),account,{headers});
  assert.doesNotMatch(await (await get('/mill','both')).text(),/data-presence-api/);
  assert.equal((await join('a','both')).status,404);
  const upgrades = [];
  env.PROJECT_PRESENCE = {idFromName:key=>key,get:key=>({fetch(request) {
    assert.equal(request.headers.has('cookie'),false);
    assert.equal(request.headers.has('authorization'),false);
    const identity = JSON.parse(decodeURIComponent(request.headers.get('X-Turnkey-Peer')));
    upgrades.push({key,identity});
    return new Response('connected');
  }})};
  env.REVIEW_ROOMS_ORIGINAL_ONLY = true;
  assert.match(await (await get('/design-pier','both')).text(),/data-presence-api="\/api\/projects\/b\/presence"/);
  assert.doesNotMatch(await (await get('/mill')).text(),/data-presence-api/);
  assert.doesNotMatch(await (await get('/mill','fresh')).text(),/data-presence-api/);
  assert.equal((await get(route('a'),'both',{headers:{...headers,Origin:'https://other.example'}})).status,403);
  for (const request of [
    join('a'), join('a','fresh'), join('b','onlyA'),
    get(route('a'),'both'),
    get('/api/projects/a/presence?revision=archive','both',{headers}),
    get('/api/projects/a/presence?revision=unknown','both',{headers}),
    get('/api/projects/a/presence?revision=shared&projectId=b','both',{headers}),
  ]) assert.equal((await request).status,404);
  assert.equal(upgrades.length,0);
  assert.equal((await post('/api/account/profile','both',{displayName:'Éva Park',icon:'fox'})).status,200);
  await get(route('a')+'&name=Spoof&icon=cat','both',{headers:{...headers,'X-Turnkey-Peer':'spoof'}});
  await join('a','secondDevice');
  await join('b','both');
  await join('a','onlyA');
  const [first,same,otherHome,otherMember] = upgrades;
  assert.equal(first.identity.name,'Éva Park');
  assert.equal(first.identity.icon,'fox');
  assert.equal(first.identity.revision,'shared');
  assert.match(first.identity.account,/^[a-f0-9]{64}$/);
  assert.deepEqual(first,same);
  assert.notEqual(first.key,otherHome.key);
  assert.notEqual(first.identity.account,otherHome.identity.account);
  assert.equal(first.key,otherMember.key);
  assert.equal(otherMember.identity.name,'');
  assert.equal(otherMember.identity.icon,'');
  assert.notEqual(first.identity.account,otherMember.identity.account);

  const select = a.browserSelection.bind(a);
  a.browserSelection = (...args) => {
    directory.revoke('onlyA','a');
    return select(...args);
  };
  assert.equal((await join('a','onlyA')).status,404);
  assert.equal(upgrades.length,4);
});

test('member pages report only bounded viewer measurements to the signed-in origin', async t => {
  const {mcpVersion:version} = await import('../server/mcp-catalog.mjs');
  const {get, post} = await fixture(t);
  const path = '/api/viewer-performance';
  assert.ok((await (await get('/design-pier','both')).text()).includes('data-performance-version="'+version+'"'));
  assert.doesNotMatch(await (await get('/mill')).text(), /data-performance-version/);
  const events = [];
  t.mock.method(console, 'info', entry => events.push(entry));
  const load = {version,kind:'load',view:'3d',outcome:'complete',elapsedMs:97,
    sceneMs:10,firstViewMs:30,geometryMs:81,toolsMs:96};
  const motion = {version,kind:'motion',frames:120,slowFrames:2,maxGapMs:73};
  for (const data of [load,motion,{version,kind:'load',view:'3d',outcome:'failed',elapsedMs:12}]) {
    const response = await post(path,'both',data);
    assert.equal(response.status,204);
    assert.match(response.headers.get('Cache-Control'),/no-store/);
    const {kind,...fields} = data;
    assert.deepEqual(events.at(-1),{event:'viewer_'+kind,...fields});
  }
  assert.equal((await get(path,'both')).status,405);
  assert.equal((await post(path,undefined,load)).status,403);
  assert.equal((await post(path,'both',load,'https://other.example')).status,403);
  assert.equal((await post(path+'?project=private','both',load)).status,403);
  assert.equal((await post(path,'both',{extra:'x'.repeat(513)})).status,413);
  assert.equal((await get(path,'both',{method:'POST',headers:{Origin:origin},body:'{}'})).status,415);
  for (const body of [null, [], {...load,version:'untrusted'}, {...load,projectId:'private'},
    {...load,kind:'unknown'}, {...load,view:'private'}, {...load,outcome:'bad'}, {...load,firstViewMs:-1},
    {...load,geometryMs:undefined}, {...load,geometryMs:12}, {...load,toolsMs:98}, {...load,elapsedMs:600001},
    {...motion,frames:121}, {...motion,frames:1.5}, {...motion,slowFrames:121},
    {...motion,slowFrames:0}, {...motion,frames:'120'}, {...motion,revisionId:'private'}]) {
    assert.equal((await post(path,'both',body)).status,400);
  }
  assert.equal(events.length,3);
});

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { installBranchUpgrades } from '../server/branch-subscriptions-node.mjs';
import { handleCatalogRequest } from '../server/catalog.mjs';
import { handleDesignRequest } from '../server/design-api.mjs';
import { designServicePlugin, nodeDesignStorage } from '../server/design-plugin.mjs';
import { isLocalDesignEditor } from '../server/local-editor-access.mjs';
import { createProjectService, handleProjectRequest } from '../server/project-api.mjs';
import { createProjectAssetService } from '../server/project-assets.mjs';
import { createProjectOAuth } from '../server/project-oauth.mjs';
import { createRoomService } from '../server/rooms.mjs';

const origin = 'https://studio.example.test:8443';
const sibling = 'https://labs.example.test:8443';
const sameSite = { 'sec-fetch-site': 'same-site' };
const untrusted = [sameSite, { 'sec-fetch-site': 'cross-site' }, { origin: sibling }, { origin: 'null' },
  { referer: sibling + '/view' }, { origin, referer: sibling + '/view' }, { referer: 'invalid' }, { origin: 'https://studio.example.test' },
  { origin: 'http://studio.example.test:8443' }, { origin: sibling, 'sec-fetch-site': 'same-origin' }];

function incoming(url, headers, method = 'GET') {
  return Object.assign(Readable.from([]), { method, url, headers: { host: new URL(origin).host, ...headers },
    socket: { encrypted: true, remoteAddress: '127.0.0.1' } });
}

test('local editor and upgrade gates require loopback and reject sibling browser contexts', () => {
  const allowed = (headers, method = 'POST') => isLocalDesignEditor(incoming('/api/designs', {host:'localhost:8443', ...headers}, method));
  for (const headers of [sameSite, {origin:'https://localhost:5173'}, {referer:'https://localhost:5173/'},
    {'sec-fetch-site':'none'}, {'sec-fetch-mode':'navigate'}, {'sec-fetch-dest':'empty'}, {cookie:'session=test'},
    {'sec-fetch-site':'same-origin'}, {referer:'https://localhost:8443/path'}]) assert.equal(allowed(headers), false);
  assert.equal(allowed({'sec-fetch-site':'none', upgrade:'websocket'}, 'GET'), false);
  assert.equal(allowed({'sec-fetch-site':'none'}, 'GET'), true);
  for (const headers of [{}, {'sec-fetch-mode':'cors'}, {origin:'https://localhost:8443'},
    {origin:'https://localhost:8443', cookie:'session=test', 'sec-fetch-site':'same-origin'}]) assert.equal(allowed(headers), true);
});

test('standalone reads and edits reject foreign contexts before storage and authorization', async () => {
  const projectId = 'loft';
  let touched = 0;
  const authorize = () => { touched++; return { actor: 'artist' }; };
  const store = { projectId, index: authorize, list: authorize };
  const service = createProjectService({ store, authorize });
  const assets = createProjectAssetService({ projectId, backend: {}, authorize });
  for (const headers of untrusted) {
    const req = (path, method = 'GET') => new Request(origin + '/api/' + path, { method, headers });
    for (const result of [
      await handleDesignRequest(req('designs'), { store }),
      await handleDesignRequest(req('designs/save', 'POST'), { store, authorizeSave: authorize }),
      await handleCatalogRequest(req('catalog'), { store }),
      await handleCatalogRequest(req('catalog/approve', 'POST'), { store, authorize }),
      await handleProjectRequest(req('projects/loft/branches'), service),
      await assets(req('projects/loft/assets', 'POST')),
    ]) assert.equal(result.status, 403, JSON.stringify(headers));
  }
  assert.equal(touched, 0);
});

test('project tools accept same-origin and native clients plus exact configured exceptions', async () => {
  const store = {projectId: 'loft', listBranches: () => []};
  const service = createProjectService({store, allowedOrigins: [sibling], authorize: () => ({actor: 'artist'})});
  const get = headers => handleProjectRequest(new Request(origin + '/api/projects/loft/branches', {headers}), service);
  for (const headers of [{}, {origin}, {referer: origin + '/view'}, {origin: sibling, ...sameSite}]) {
    assert.equal((await get(headers)).status, 200);
  }
  assert.equal((await get(sameSite)).status, 403);
  assert.equal((await get({referer: sibling + '/view'})).status, 403);
  assert.equal((await get({origin: 'https://labs.example.test'})).status, 403);
});

test('standalone OAuth refuses sibling requests before parsing credentials and keeps direct consent links', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const auth = createProjectOAuth({ ...nodeDesignStorage(db), origin, projectId: 'loft',
    getEditor: () => null, isMember: () => false, signInUrl: () => '/login' });
  function handle(path, method, headers) {
    return auth.handle(new Request(origin + '/oauth/' + path, {method, headers}));
  }
  const navigation = {'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document'};
  for (const path of ['authorize', 'token', 'register', 'revoke']) {
    assert.equal((await handle(path, 'POST', sameSite)).status, 403);
  }
  assert.equal((await handle('authorize', 'GET', {...navigation, ...sameSite})).status, 403);
  // The ordinary OAuth parser still reports the missing client on a direct link.
  const direct = await handle('authorize', 'GET', {...navigation, 'sec-fetch-site': 'cross-site'});
  assert.equal((await direct.json()).error, 'invalid_client');
});

test('Vite dev and preview reject siblings before opening the store or running a project hook', async () => {
  const unexpected = () => assert.fail('Unexpected project access');
  const plugin = designServicePlugin({ projectRoot: '/unused', databasePath: ':memory:', projectId: 'loft',
    handlesRequest: path => path === '/custom', seedSnapshot: unexpected, beforeRequest: unexpected });
  for (const attach of [plugin.configureServer, plugin.configurePreviewServer]) {
    let handle;
    attach({middlewares: {use(callback) { handle = callback; }}});
    let status;
    await handle(incoming('/custom', sameSite), {writeHead(code) {status = code;}, end() {}}, unexpected);
    assert.equal(status, 403);
    let passed = false;
    await handle(incoming('/elsewhere', sameSite), {}, () => { passed = true; });
    assert.equal(passed, true);
  }
});

test('room HTTP and socket checks agree on scheme, port and Fetch Metadata', t => {
  const rooms = createRoomService({allowedOrigin: sibling});
  t.after(() => rooms.close());
  function http(headers, method = 'OPTIONS') {
    let status, cors;
    rooms.handleHttp(incoming('/api/rooms', headers, method), {
      writeHead(code) {status = code;}, end() {}, setHeader(name, value) {if (name === 'Access-Control-Allow-Origin') cors = value;},
    });
    return {status, cors};
  }
  for (const headers of [sameSite, {origin: 'https://studio.example.test'}, {origin: 'http://studio.example.test:8443'}]) {
    assert.deepEqual(http(headers, 'POST'), {status: 403, cors: undefined});
    let response;
    rooms.handleUpgrade(incoming('/api/rooms/ws', {upgrade: 'websocket', ...headers}), {
      write(value) { response = value; }, destroy() {},
    });
    assert.match(response, /^HTTP\/1\.1 403 /);
  }
  assert.deepEqual(http({origin}), {status: 204, cors: origin});
  assert.deepEqual(http({origin: sibling, ...sameSite}), {status: 204, cors: sibling});
});

test('branch upgrades reject siblings before subscription preparation and leave other upgrades alone', async t => {
  const httpServer = new EventEmitter();
  t.after(() => httpServer.emit('close'));
  let prepared = 0;
  installBranchUpgrades({httpServer}, {matches: path => path === '/subscribe', prepare() {
    prepared++;
    throw Object.assign(new Error('Fixture has no subscription'), {status: 401});
  }});
  const [upgrade] = httpServer.listeners('upgrade');
  async function status(headers, path = '/subscribe') {
    let response;
    const socket = Object.assign(new EventEmitter(), {end(value) { response = value; }});
    await upgrade(incoming(path, {upgrade: 'websocket', ...headers}), socket);
    return response;
  }
  assert.equal(await status(sameSite, '/hmr'), undefined);
  for (const headers of [...untrusted, {cookie:'session=test'}, {'sec-fetch-site':'none'}]) assert.match(await status(headers), /^HTTP\/1\.1 403 /);
  assert.equal(prepared, 0);
  for (const headers of [{}, {origin}]) assert.match(await status(headers), /^HTTP\/1\.1 401 /);
  assert.equal(prepared, 2);
});

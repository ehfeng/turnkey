import assert from 'node:assert/strict';
import test from 'node:test';
import {connectRpc, homeApp, origin} from './fixtures/home-app.mjs';

test('archived homes allow project logout without exposing the home or issuing new grants', async t => {
  const {directory, request, login} = homeApp(t);
  const cookie = await login('owner');
  const {project} = await directory.changeHome('owner', 'create', {name:'Pine House', slug:'pine-house', requestId:'pine'});
  const projectId = project.id;
  const resource = '/api/projects/'+projectId+'/mcp';
  const issuer = '/oauth/projects/'+projectId;
  const revokeGrant = await connectRpc(request, cookie, resource);
  const keepGrant = await connectRpc(request, cookie, resource);
  assert.equal((await revokeGrant('tools/list')).status, 200);
  await directory.changeHome('owner', 'archive_home', {projectId});
  assert.equal((await revokeGrant('tools/list')).status, 404);
  assert.equal((await request('/.well-known/oauth-protected-resource'+resource)).status, 404);
  for (const action of ['register', 'authorize', 'token']) {
    const response = await request(issuer+'/'+action, {method:'POST', headers:{Cookie:cookie, Origin:origin}});
    assert.equal(response.status, 404, action);
  }
  assert.equal((await request(issuer+'/authorize', {headers:{Cookie:cookie}})).status, 404);

  const probe = '/.well-known/oauth-protected-resource'+issuer;
  const metadata = '/.well-known/oauth-authorization-server'+issuer;
  for (const path of [probe, metadata]) {
    assert.equal((await request(path, {method:'HEAD'})).status, 200);
    assert.equal((await request('https://elsewhere.example'+path)).status, 404);
  }
  assert.deepEqual(await (await request(probe)).json(), {resource:origin+issuer, authorization_servers:[origin+issuer]});
  const server = await (await request(metadata)).json();
  assert.equal(server.revocation_endpoint, origin+issuer+'/revoke');
  assert.doesNotMatch(JSON.stringify(server), /Pine House|pine-house/);
  assert.equal((await revokeGrant.revoke()).status, 200);
  await directory.changeHome('owner', 'restore_home', {projectId});
  assert.equal((await revokeGrant('tools/list')).status, 401);
  assert.equal((await keepGrant('tools/list')).status, 200);
});

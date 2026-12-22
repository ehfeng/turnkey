import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {homeApp, origin} from './fixtures/home-app.mjs';

const metadata = '/.well-known/oauth-protected-resource';
const serverMetadata = '/.well-known/oauth-authorization-server';
const account = '/oauth/account';

function fixture(t) {
  const app = homeApp(t);
  const legacyCalls = [];
  const legacy = {resource:origin+'/api/mcp', authorization_servers:[origin]};
  Object.assign(app.env, {
    ORIGINAL_CONNECTOR:'legacy', MCP_LOCAL_CALLBACK_PORT:'41551', SESSION_OBJECT:'legacy',
    SESSION_DIRECTORY:{idFromName:name=>name, get:()=>({fetch(request) {
      const path = new URL(request.url).pathname;
      legacyCalls.push(path);
      assert.equal(path, metadata);
      return Response.json(legacy);
    }})},
  });
  return {...app, legacy, legacyCalls};
}

// Claude Code 2.1.355 starts logout discovery from the issuer and retries at
// the root on a miss. The metadata must identify the exact URL it probed.
// https://www.rfc-editor.org/rfc/rfc9728.html#section-3.3
async function logoutEndpoint(request, path) {
  const probe = await request(metadata+path);
  const doc = await (probe.ok ? probe : await request(metadata)).json();
  assert.deepEqual(doc, {resource:origin+path, authorization_servers:[origin+path]});
  const issuer = new URL(doc.authorization_servers[0]);
  const server = await (await request(issuer.origin+serverMetadata+issuer.pathname)).json();
  assert.equal(server.issuer, issuer.href);
  assert.equal(server.revocation_endpoint, issuer.href+'/revoke');
  return server.revocation_endpoint;
}

test('account logout discovers the account issuer and revokes the public client grant', async t => {
  const {request, login, legacyCalls} = fixture(t);
  const cookie = await login('oak-owner');
  const resource = origin+'/mcp';
  const challenge = await request(resource);
  assert.equal(challenge.status, 401);
  const discovery = challenge.headers.get('WWW-Authenticate').match(/resource_metadata="([^"]+)"/)[1];
  assert.equal(discovery, origin+metadata+'/mcp');
  const doc = await (await request(discovery)).json();
  assert.equal(doc.resource, resource);
  assert.deepEqual(doc.authorization_servers, [origin+account]);
  const server = await (await request(serverMetadata+new URL(doc.authorization_servers[0]).pathname)).json();
  const redirect_uri = 'http://localhost:41551/callback';
  const registration = await request(server.registration_endpoint, {method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({redirect_uris:[redirect_uri], token_endpoint_auth_method:'none'})});
  assert.equal(registration.status, 201);
  const {client_id} = await registration.json();
  const post = (url, fields, headers) => request(url, {method:'POST', body:new URLSearchParams(fields), headers});
  const code_verifier = 'v'.repeat(64);
  const consent = await post(server.authorization_endpoint, {client_id, redirect_uri, resource, scope:'turnkey:read',
    response_type:'code', decision:'allow', code_challenge_method:'S256',
    code_challenge:createHash('sha256').update(code_verifier).digest('base64url')}, {Origin:origin, Cookie:cookie});
  assert.equal(consent.status, 303);
  const code = new URL(consent.headers.get('Location')).searchParams.get('code');
  assert.ok(code);
  const grant = await post(server.token_endpoint, {client_id, redirect_uri, resource, code, code_verifier, grant_type:'authorization_code'});
  assert.equal(grant.status, 200);
  const {access_token, refresh_token} = await grant.json();
  assert.ok(access_token && refresh_token);
  const ping = () => request(resource, {method:'POST', headers:{Authorization:'Bearer '+access_token,
    Accept:'application/json, text/event-stream', 'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0', method:'ping', id:1})});
  assert.equal((await ping()).status, 200);
  const revoke = await logoutEndpoint(request, account);
  assert.equal((await post(revoke, {client_id, token:refresh_token, token_type_hint:'refresh_token'})).status, 200);
  assert.equal((await ping()).status, 401);
  const refresh = await post(server.token_endpoint, {client_id, grant_type:'refresh_token', refresh_token});
  assert.equal(refresh.status, 400);
  assert.equal((await refresh.json()).error, 'invalid_grant');
  assert.deepEqual(legacyCalls, []);
});

test('issuer metadata is available only for the account and registered nonlegacy projects on their own host', async t => {
  const {request, directory, legacy, legacyCalls} = fixture(t);
  directory.registerHome({id:'original', name:'Original', slug:'original'});
  const {project} = await directory.changeHome('oak-owner', 'create', {name:'Oak', slug:'oak', requestId:'create-oak'});
  const scoped = '/oauth/projects/'+project.id;
  await logoutEndpoint(request, scoped);
  for (const path of [metadata+account, metadata+scoped]) {
    const head = await request(path, {method:'HEAD'});
    assert.equal(head.status, 200);
    assert.match(head.headers.get('Content-Type'), /^application\/json/);
    assert.equal(head.body, null);
    const rejected = await request(path, {method:'POST'});
    assert.equal(rejected.status, 405);
    assert.equal(rejected.headers.get('Allow'), 'GET, HEAD');
    assert.equal((await request('https://other.example'+path)).status, 404);
  }
  for (const issuer of ['/oauth/projects/original','/oauth/projects/missing',scoped+'/extra',account+'/extra'])
    assert.equal((await request(metadata+issuer)).status, 404);
  assert.deepEqual(legacyCalls, []);
  assert.deepEqual(await (await request(metadata)).json(), legacy);
  assert.deepEqual(legacyCalls, [metadata]);
});

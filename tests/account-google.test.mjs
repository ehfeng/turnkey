import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {createGoogleAccounts, accountSessionDigest, legacyEditorSessionDigest} from '../server/account-google.mjs';

const origin = 'https://example.org';
const request = (path, cookie, options = {}) => new Request(new URL(path, origin),
  {...options, headers:{Cookie:cookie || '', ...options.headers}});

function fixture(t, subject = '103847') {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let clock = Date.now();
  const calls = [];
  async function fetcher(url, options) {
    calls.push({url, options});
    assert.equal(options.redirect, 'manual');
    if (url === 'https://oauth2.googleapis.com/token') {
      assert.equal(options.method, 'POST');
      assert.equal(options.body.get('client_secret'), 'test-secret');
      assert.equal(options.body.get('redirect_uri'), origin + '/auth/google/callback');
      assert.equal(options.body.get('code'), 'auth-code');
      return Response.json({access_token:'token'});
    }
    assert.equal(url, 'https://openidconnect.googleapis.com/v1/userinfo');
    assert.equal(options.headers.Authorization, 'Bearer token');
    return Response.json({sub:subject, email:'not-the-account@example.org'});
  }
  const accounts = createGoogleAccounts({
    origin, clientId:'test-client', clientSecret:'test-secret', fetcher, now:() => clock,
    sql:{exec:(q, ...args) => db.prepare(q).all(...args)}, transaction:fn => fn(),
  });
  async function start(returnTo) {
    const response = await accounts.handle(request('/auth/google?' + new URLSearchParams({returnTo})));
    const cookie = response.headers.get('Set-Cookie').split(';')[0];
    const login = new URL(response.headers.get('Location'));
    assert.equal(login.origin, 'https://accounts.google.com');
    assert.equal(login.searchParams.get('client_id'), 'test-client');
    assert.equal(login.searchParams.get('redirect_uri'), origin + '/auth/google/callback');
    assert.equal(login.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(login.searchParams.get('code_challenge'), createHash('sha256').update(cookie.split('=')[1]).digest('base64url'));
    assert.equal(login.searchParams.has('returnTo'), false);
    assert.equal(login.href.includes('test-secret'), false);
    const callback = '/auth/google/callback?code=auth-code&state=' + login.searchParams.get('state');
    return {cookie, callback, finish:() => accounts.handle(request(callback, cookie))};
  }
  return {db, start, accounts, calls, advance:seconds => {clock += seconds * 1000;}};
}

test('Google account authentication preserves a deep link without requiring membership', async t => {
  const {db, start, accounts, calls} = fixture(t);
  const destination = '/cedar?revision=snapshot-1&scope=room/study';
  const flow = await start(destination);
  const response = await flow.finish();
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('Location'), destination);
  assert.equal(calls[0].options.body.get('code_verifier'), flow.cookie.split('=')[1]);
  const [set] = response.headers.getSetCookie();
  assert.match(set, /^__Host-turnkey-account=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Lax/);
  const cookie = set.split(';')[0];
  const browser = request('/', cookie);
  const digest = await accountSessionDigest(browser);
  assert.equal(digest, createHash('sha256').update(cookie.split('=')[1]).digest('hex'));
  assert.deepEqual(accounts.getAccountSession(digest), {subject:'103847'});
  assert.deepEqual(await accounts.account(browser), {subject:'103847'});
  assert.equal(db.prepare('SELECT digest FROM account_sessions').get().digest, digest);
  assert.equal(await accounts.account(request('/', cookie + '; ' + cookie)), null);
  assert.equal((await flow.finish()).status, 400);
  assert.equal(calls.length, 2);
  const signOut = Origin => accounts.handle(request('/auth/sign-out', cookie, {method:'POST', headers:{Origin}}));
  assert.equal((await signOut('https://other.example')).status, 403);
  assert.deepEqual(await accounts.account(browser), {subject:'103847'});
  assert.equal((await signOut(origin)).status, 303);
  assert.equal(await accounts.account(browser), null);
});

test('Google callbacks require the original browser challenge, exact origin and unexpired state', async t => {
  const {start, accounts, calls, advance} = fixture(t);
  const a = await start('/a'), b = await start('/b');
  assert.equal((await accounts.handle(request(a.callback, b.cookie))).status, 400);
  assert.equal((await accounts.handle(request(a.callback + '&code=duplicate', a.cookie))).status, 400);
  assert.equal((await accounts.handle(request('https://elsewhere.example' + b.callback, b.cookie))).status, 404);
  advance(601);
  assert.equal((await b.finish()).status, 400);
  assert.equal(calls.length, 0);
  const response = await (await start('/a')).finish();
  const browser = request('/', response.headers.getSetCookie()[0].split(';')[0]);
  assert.ok(await accounts.account(browser));
  advance(30 * 86400);
  assert.equal(await accounts.account(browser), null);
});

test('sign-in refuses external and normalized protocol-relative redirects and unsigned identity claims', async t => {
  const {start} = fixture(t);
  for (const path of ['https://other.example', '//other.example', '/\\other.example', '/a/..//other.example', '/\n/other.example']) {
    const response = await (await start(path)).finish();
    assert.equal(response.headers.get('Location'), '/');
  }
  const noSubject = fixture(t, null);
  const denied = await (await noSubject.start('/')).finish();
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.has('Set-Cookie'), false);
});

test('account sign-in and sign-out preserve the independent editor cookie and upgrade existing account sessions', async t => {
  const {start, accounts} = fixture(t);
  const session = async () => (await (await start('/')).finish()).headers.getSetCookie()[0].split(';')[0];
  const prior = (await session()).replace('__Host-turnkey-account=', '__Host-turnkey-editor=');
  const current = await session();
  const editor = '__Host-turnkey-editor=' + 'b'.repeat(64);
  const editorDigest = createHash('sha256').update('b'.repeat(64)).digest('hex');
  assert.deepEqual(await accounts.account(request('/', prior)), {subject:'103847'});
  assert.equal(await accounts.account(request('/', editor)), null);

  for (const pair of [[editor, current], [current, editor]]) {
    const browser = request('/', pair.join('; '));
    assert.deepEqual(await accounts.account(browser), {subject:'103847'});
    assert.equal(await legacyEditorSessionDigest(browser), editorDigest);
  }
  assert.equal(await accounts.account(request('/', prior + '; __Host-turnkey-account=invalid')), null);
  assert.equal(await legacyEditorSessionDigest(request('/', current)), null);
  const signOut = await accounts.handle(request('/auth/sign-out', current + '; ' + prior,
    {method:'POST', headers:{Origin:origin}}));
  assert.deepEqual(signOut.headers.getSetCookie().map(value => value.split(';')[0]), ['__Host-turnkey-account=']);
  assert.equal(await accounts.account(request('/', current)), null);
  assert.equal(await accounts.account(request('/', prior)), null);
});

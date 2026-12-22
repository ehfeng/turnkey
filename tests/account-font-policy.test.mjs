import assert from 'node:assert/strict';
import test from 'node:test';
import {fetchProject} from '../hosted/worker.mjs';

// The older directory renders an inline logo and loads /app/house.css.
// Compare the current page templates in ../server/account-google.mjs
// and ../server/project-oauth.mjs. Both now supply their own font policy.
const login = "default-src 'none'; style-src 'self'; frame-ancestors 'none'";
const consent = login + "; base-uri 'none'";
const loginWithImages = "default-src 'none'; style-src 'self'; img-src 'self'; frame-ancestors 'none'";
const consentWithImages = loginWithImages + "; base-uri 'none'";
const origin = 'https://homes.example';
const html = '<link rel="stylesheet" href="/app/house.css"><main>Orchard</main>';
const callback = '/auth/google/callback?error=access_denied';
const authorize = '/oauth/account/authorize';
const project = '/oauth/projects/garden_2-east/authorize';

async function visit(path, policy, status, {method='GET', type='text/html; charset=utf-8'} = {}) {
  const headers = new Headers({'Content-Type':type,'Cache-Control':'no-store','Referrer-Policy':'strict-origin'});
  if (policy) headers.set('Content-Security-Policy',policy);
  if (status === 303) headers.set('Location','/');
  headers.append('Set-Cookie','example_a=; Max-Age=0');
  headers.append('Set-Cookie','example_b=; Max-Age=0');
  const original = new Response(html,{status,headers});
  const request = new Request(new URL(path,origin),{method});
  const directory = {fetch(req) {
    assert.equal(req, request);
    return original;
  }};
  const response = await fetchProject(request, {
    IDENTITY_ORIGIN:origin, PROJECT_ID:'orchard',
    HOME_DIRECTORY:{idFromName:name=>name, get:()=>directory},
  });
  return {original,response};
}

test('legacy directory sign-in errors and consent pages allow only same-origin fonts', async () => {
  for (const [path, policy, status] of [
    [callback,login,400], [callback,login,403], [callback,login,502],
    [authorize,consent,200], [project,consent,200],
    [callback,loginWithImages,400], [authorize,consentWithImages,200], [project,consentWithImages,200],
  ]) {
    const {original,response} = await visit(path,policy,status);
    const expected = new Headers(original.headers);
    expected.set('Content-Security-Policy',policy + "; font-src 'self'");
    assert.deepEqual([...response.headers],[...expected]);
    assert.equal(response.status,status);
    assert.equal(await response.text(),html);
  }
});

test('other routes, statuses, formats and unknown or updated policies pass through unchanged', async () => {
  for (const args of [
    ['/auth/google',login,400], ['/auth/sign-out',login,403],
    ['/oauth/account/token',consent,200], ['/oauth/projects/garden_2-east/register',consent,200],
    [authorize,consent,200,{method:'POST'}], [project,consent,200,{type:'application/json'}],
    [callback,login,303], [authorize,consent,403],
    [callback,consent,400], [project,login,200], [project,null,200],
    [callback,login + "; font-src 'none'",400], [authorize,consent + "; font-src 'self'",200],
    [callback,loginWithImages + "; font-src 'none'",400], [project,consentWithImages + "; font-src 'self'",200],
  ]) {
    const {original,response} = await visit(...args);
    assert.equal(response,original,args[0]);
  }
});

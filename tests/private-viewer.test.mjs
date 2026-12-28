import assert from 'node:assert/strict';
import test from 'node:test';
import {homeApp,origin} from './fixtures/home-app.mjs';

// Compare the exact same URL before and after creation. The sign-in link
// echoes the request, so comparing two different slugs can hide a leak.
async function checkPrivateViewer(t, cases) {
  const {directory, login, request} = homeApp(t);
  const outsider = await login('outsider');
  async function responses() {
    const results = [];
    for (const headers of [{}, {Cookie:outsider}]) {
      for (const [method, suffix] of cases) {
        const path = '/willow-lodge' + suffix;
        const browserWrite = headers.Cookie && !['GET','HEAD'].includes(method);
        const response = await request(path, {method, headers:browserWrite ? {...headers,Origin:origin} : headers});
        assert.equal(response.status, 404, method+' '+path);
        results.push({headers:[...response.headers], body:await response.text()});
      }
    }
    return results;
  }

  const unknown = await responses();
  const {project} = await directory.changeHome('owner', 'create', {
    name:'Willow Lodge', slug:'willow-lodge', requestId:'claim',
  });
  assert.equal(project.slug, 'willow-lodge');
  assert.deepEqual(await responses(), unknown);
  const owner = await login('owner');
  const own = await request('/willow-lodge', {headers:{Cookie:owner}});
  assert.equal(own.headers.get('X-Turnkey-Model'), 'empty');
}

test('invalid viewer selectors cannot distinguish a private slug from an unknown one', async t => {
  await checkPrivateViewer(t, [
    ['GET', ''], ['GET', '?revision=bad%2Fselector'], ['HEAD', '/?checkpoint=bad%5Cselector'],
    ['GET', '?branch='+'x'.repeat(257)], ['GET', '?designVersion=bad%00selector'],
  ]);
});

test('unsupported viewer methods cannot distinguish a private slug from an unknown one', async t => {
  await checkPrivateViewer(t, [['POST', ''], ['OPTIONS', '/'], ['PUT', '?revision=bad%2Fselector']]);
});

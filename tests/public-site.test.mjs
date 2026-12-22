import assert from 'node:assert/strict';
import test from 'node:test';
import {homeApp, origin} from './fixtures/home-app.mjs';

const resources = ['/docs/mcp', '/robots.txt', '/sitemap.xml', '/llms.txt'];
const paths = ['/', ...resources];

test('signed-out landing pages explain Turnkey before JavaScript or login', async t => {
  const {request} = homeApp(t);
  for (const path of ['/', '/?utm_source=sample-campaign']) {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('Cache-Control'), /no-store/);
    assert.match(response.headers.get('Vary'), /Cookie/i);
    assert.doesNotMatch(response.headers.get('X-Robots-Tag') ?? '', /noindex/i);
    const html = await response.text();
    assert.match(html, /<title>3D Home Design[^<]* · turnkey\.place<\/title>/);
    assert.match(html, /<meta [^>]*name="description"[^>]*>/);
    assert.ok(html.includes('rel="canonical" href="'+origin+'/"'));
    assert.ok(html.includes('property="og:url" content="'+origin+'/"'));
    const schema = html.match(/<script [^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/);
    assert.ok(schema, 'Expected JSON-LD in the initial response');
    const data = JSON.parse(schema[1]);
    assert.equal(data['@context'], 'https://schema.org');
    assert.equal(data.name, 'turnkey.place');
    assert.equal(data.alternateName, 'Turnkey');
    assert.match(html, /property="og:site_name" content="turnkey.place"/);
    assert.match(html, /id="google-login"/);
    assert.match(html, /href="\/auth\/google\?returnTo=%2F"/);
    assert.match(html, /Continue with Google/);
    assert.match(html, /href="\/docs\/mcp"/);
    assert.match(html, /id="demo"/);
    assert.doesNotMatch(html, /sample-campaign|noindex/i);
  }
  const creation = await request('/new');
  assert.equal(creation.headers.get('X-Robots-Tag'), 'noindex');
  assert.match(await creation.text(), /href="\/auth\/google\?returnTo=%2F"/);
});

test('the public home and guide share the same logo and theme-aware tab icons', async t => {
  const {request} = homeApp(t);
  for (const path of ['/', '/docs/mcp']) {
    const html = await (await request(path)).text();
    assert.ok(html.includes('href="/app/brand.css"'));
    assert.ok(html.includes('src="/app/brand/lockup.svg"'));
    assert.ok(html.includes('alt="turnkey.place"'));
    for (const scheme of ['light', 'dark']) {
      assert.ok(html.includes(`href="/app/brand/icon-${scheme}.svg" media="(prefers-color-scheme: ${scheme})"`));
    }
  }
});

test('the public guide and discovery files never enumerate homes or replace a docs slug', async t => {
  const {directory, login, request} = homeApp(t);
  const owner = {headers:{Cookie:await login('owner')}};
  const created = await request('/api/homes', {method:'POST',
    headers:{...owner.headers, Origin:origin, 'Content-Type':'application/json'},
    body:JSON.stringify({name:'Hidden Cove', slug:'docs', requestId:'cove-1'})});
  assert.equal(created.status, 200);
  const {id} = directory.projectBySlug('docs');
  for (const path of ['/', '/?utm_source=sample']) {
    assert.equal((await request(path, owner)).headers.get('Location'), '/docs');
    const landing = await (await request(path)).text();
    assert.ok(!landing.includes(id) && !landing.includes('Hidden Cove'), path);
  }
  for (const path of ['/docs', '/?utm_source=sample&projectId='+id]) {
    assert.equal((await request(path)).status, 404, path);
    const project = await request(path, owner);
    assert.equal(project.status, 200, path);
    assert.match(await project.text(), /Hidden Cove/);
  }
  assert.equal((await request('/?utm_source=sample&revision=old')).status, 404);
  const pages = {};
  for (const path of resources) {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    const signedIn = await request(path, owner);
    assert.equal(signedIn.status, 200, path);
    pages[path] = await response.text();
    assert.equal(await signedIn.text(), pages[path]);
    assert.ok(!pages[path].includes(id) && !pages[path].includes('Hidden Cove'), path);
  }
  const guide = pages['/docs/mcp'];
  assert.ok(guide.includes('rel="canonical" href="'+origin+'/docs/mcp"'));
  assert.ok(guide.includes(origin+'/mcp'));
  assert.match(guide, /list_homes/);
  const trailing = await request('/docs/mcp/');
  assert.equal(trailing.status, 308);
  assert.equal(trailing.headers.get('Location'), origin+'/docs/mcp');
  assert.ok(pages['/robots.txt'].includes('Sitemap: '+origin+'/sitemap.xml'));
  const links = [...pages['/sitemap.xml'].matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => match[1]);
  assert.deepEqual(links.sort(), [origin+'/', origin+'/docs/mcp']);
  assert.ok(pages['/llms.txt'].includes(origin+'/docs/mcp'));
});

test('public routes support HEAD and are limited to the multi-home identity host', async t => {
  const {env, request} = homeApp(t);
  for (const path of paths) {
    const type = path.endsWith('.xml') ? /xml/ : path.endsWith('.txt') ? /^text\/plain/ : /^text\/html/;
    const head = await request(path, {method:'HEAD'});
    assert.equal(head.status, 200, path);
    assert.match(head.headers.get('Content-Type'), type);
    assert.equal(await head.text(), '');
    assert.equal((await request(path, {method:'POST'})).status, 405, path);
    assert.equal((await request('https://other.example'+path)).status, 404, path);
  }
  env.REDIRECT_HOME = false;
  for (const path of paths) assert.equal((await request(path)).status, 404, path);
  env.REDIRECT_HOME = true;
  delete env.HOME_DIRECTORY;
  env.COMPATIBILITY = {fetch:req => new Response('legacy '+new URL(req.url).pathname)};
  for (const path of paths) assert.equal(await (await request(path)).text(), 'legacy '+path);
});

test('HTTP redirects are confined to public reads on the configured host', async t => {
  const {request} = homeApp(t);
  const http = origin.replace('https:', 'http:');
  for (const path of [...paths, '/?utm_source=sample']) {
    for (const method of ['GET', 'HEAD']) {
      const response = await request(http+path, {method});
      assert.equal(response.status, 308, path);
      assert.equal(response.headers.get('Location'), origin+path);
    }
    assert.equal((await request(http+path, {method:'POST'})).status, 405, path);
    assert.equal((await request('http://other.example'+path)).status, 404, path);
  }
  for (const path of ['/docs', '/?utm_source=sample&revision=old', '/?projectId=private', '/new'])
    assert.equal((await request(http+path)).status, 404, path);
});

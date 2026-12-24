import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import {homeApp, origin} from './fixtures/home-app.mjs';

const demo = '/demo/apartment';
const mallorn = '/projects/mallorn-house';
const projectLink = new RegExp('<a\\b[^>]*\\shref="'+mallorn+'"');
const resources = [demo, mallorn, '/docs/mcp', '/robots.txt', '/sitemap.xml', '/llms.txt'];
const paths = ['/', ...resources];

test('ownership checks serve only configured files on the HTTPS account host', async t => {
  const {env, request} = homeApp(t);
  const key = '1a'.repeat(16), file = 'google'+'b2'.repeat(8)+'.html', challenge = 'example-challenge_v2=';
  for (const [name, value, path, type, body] of [
    ['INDEXNOW_KEY', key, '/'+key+'.txt', 'text/plain', key],
    ['GOOGLE_VERIFICATION_FILE', file, '/'+file, 'text/html', 'google-site-verification: '+file],
    // https://developers.openai.com/plugins/deploy/submission#domain-verification-details
    ['OPENAI_APPS_CHALLENGE', challenge, '/.well-known/openai-apps-challenge', 'text/plain', challenge],
  ]) {
    assert.equal((await request(path)).status, 404);
    env[name] = value;
    for (const method of ['GET','HEAD']) {
      const response = await request(path, {method});
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('Content-Type'), type+'; charset=utf-8');
      assert.equal(await response.text(), method === 'GET' ? body : '');
    }
    assert.equal((await request(path, {method:'POST'})).status, 405);
    assert.equal((await request('https://other.example'+path)).status, 404);
    assert.equal((await request(origin.replace('https:', 'http:')+path)).status, 404);
    const fixedPath = name === 'OPENAI_APPS_CHALLENGE';
    assert.equal((await request(fixedPath ? path+'/' : path.replace(/[12]/, '9'))).status, 404);
    for (const page of paths) assert.ok(!(await (await request(page)).text()).includes(value), page);
    env[name] = fixedPath ? value+'\nsecond' : value.replace(/[12]/, 'X');
    assert.equal((await request(path.replace(value, env[name]))).status, 404);
    delete env[name];
  }
});

test('public HTML prevents edge script injection and keeps its cache and script policies', async t => {
  const {request} = homeApp(t);
  for (const method of ['GET', 'HEAD']) {
    for (const path of ['/', demo, mallorn, '/docs/mcp']) {
      const {headers} = await request(path, {method});
      const policy = path === '/' ? 'private, no-store' : 'public, max-age=300';
      assert.equal(headers.get('Cache-Control'), policy+', no-transform', method+' '+path);
      assert.equal(headers.get('Vary'), path === '/' ? 'Cookie' : null);
      assert.match(headers.get('Content-Security-Policy'), /script-src 'self';/);
    }
    for (const path of ['/robots.txt', '/sitemap.xml', '/llms.txt']) {
      assert.equal((await request(path, {method})).headers.get('Cache-Control'), 'public, max-age=300');
    }
  }
});

test('signed-out landing pages explain Turnkey before JavaScript or login', async t => {
  const {request} = homeApp(t);
  for (const path of ['/', '/?utm_source=sample-campaign']) {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('Cache-Control'), /no-store/);
    assert.match(response.headers.get('Vary'), /Cookie/i);
    assert.doesNotMatch(response.headers.get('X-Robots-Tag') ?? '', /noindex/i);
    const html = await response.text();
    assert.match(html, /<title>3D Renovation Planner · turnkey\.place<\/title>/);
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
    assert.match(html, projectLink);
    assert.doesNotMatch(html, /sample-campaign|noindex/i);
  }
  const creation = await request('/new');
  assert.equal(creation.headers.get('X-Robots-Tag'), 'noindex');
  assert.match(await creation.text(), /href="\/auth\/google\?returnTo=%2F"/);
});

test('the public home and guide share the same logo and theme-aware tab icons', async t => {
  const {request} = homeApp(t);
  for (const path of ['/', demo, '/docs/mcp']) {
    const html = await (await request(path)).text();
    assert.ok(html.includes('href="/app/brand.css"'));
    assert.ok(html.includes('src="/app/brand/lockup.svg"'));
    assert.equal(html.match(/alt="turnkey"/g)?.length, 2);
    assert.doesNotMatch(html, /alt="turnkey\.place"|srcset="\/app\/brand\/mark\.svg"/);
    for (const scheme of ['light', 'dark']) {
      assert.ok(html.includes(`href="/app/brand/icon-${scheme}.svg" media="(prefers-color-scheme: ${scheme})"`));
    }
  }
});

test('the public demo, project, guide and discovery files are session-independent and preserve home routes', async t => {
  const {directory, login, request} = homeApp(t);
  const owner = {headers:{Cookie:await login('owner')}};
  const created = await request('/api/homes', {method:'POST',
    headers:{...owner.headers, Origin:origin, 'Content-Type':'application/json'},
    body:JSON.stringify({name:'Hidden Cove', slug:'docs', requestId:'cove-1'})});
  assert.equal(created.status, 200);
  const {id} = directory.projectBySlug('docs');
  for (const path of ['/', '/?utm_source=sample']) {
    const signedIn = await request(path, owner);
    assert.equal(signedIn.status, 302, path);
    assert.equal(signedIn.headers.get('Location'), '/docs', path);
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
  assert.match(pages[demo], /id="demo"/);
  assert.match(pages[demo], /Mallorn House/);
  assert.match(pages[demo], /Table for eight/);
  assert.match(pages[demo], projectLink);
  assert.match(pages['/llms.txt'], /Mallorn House/);
  assert.ok(pages[demo].includes('rel="canonical" href="'+origin+'/"'));
  const guide = pages['/docs/mcp'];
  assert.ok(guide.includes('rel="canonical" href="'+origin+'/docs/mcp"'));
  assert.ok(guide.includes(origin+'/mcp'));
  assert.match(guide, /list_homes/);
  assert.match(guide, /create_home/);
  assert.match(guide, /prepare_delete_home.*wait for the owner.*delete_home/);
  for (const path of [demo, mallorn, '/docs/mcp']) {
    const trailing = await request(path+'/');
    assert.equal(trailing.status, 308);
    assert.equal(trailing.headers.get('Location'), origin+path);
  }
  assert.ok(pages['/robots.txt'].includes('Sitemap: '+origin+'/sitemap.xml'));
  const links = [...pages['/sitemap.xml'].matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => match[1]);
  assert.deepEqual(links.sort(), [origin+'/', origin+'/docs/mcp', origin+mallorn]);
  assert.ok(pages['/llms.txt'].includes(origin+demo));
  assert.ok(pages['/llms.txt'].includes(origin+mallorn));
  assert.ok(pages['/llms.txt'].includes(origin+'/docs/mcp'));
});

test('Mallorn House opens as its own public project without taking over a private home slug', async t => {
  const {login, request} = homeApp(t);
  const owner = {headers:{Cookie:await login('owner')}};
  const created = await request('/api/homes', {method:'POST',
    headers:{...owner.headers, Origin:origin, 'Content-Type':'application/json'},
    body:JSON.stringify({name:'Private Cottage', slug:'projects', requestId:'cottage-1'})});
  assert.equal(created.status, 200);
  assert.equal((await request('/projects')).status, 404);
  assert.match(await (await request('/projects', owner)).text(), /Private Cottage/);

  const path = mallorn+'?layout=table-for-eight&scope=level/main&view=plan';
  const response = await request(path);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.equal(await (await request(path, owner)).text(), html);
  assert.match(html, /<title>Mallorn House · turnkey\.place<\/title>/);
  assert.ok(html.includes('rel="canonical" href="'+origin+mallorn+'"'));
  assert.ok(html.includes('property="og:url" content="'+origin+mallorn+'"'));
  assert.doesNotMatch(html, /Private Cottage|data-project-id=|\/api\/projects\/|One room to seat them all|Continue with Google/);
  assert.equal((await request('/projects/private-cottage', owner)).status, 404);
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

test('the transparent public wordmark reads turnkey and fits the shortened lettering', async () => {
  const svg=await readFile(new URL('../preview/brand/lockup.svg',import.meta.url),'utf8');
  assert.match(svg,/<title>turnkey<\/title>/);
  assert.match(svg,/<text [^>]*>turnkey<\/text>/);
  assert.match(svg,/viewBox="0 0 132 32"/);
  assert.doesNotMatch(svg,/turnkey\.place|<rect/);
});

test('policy pages require configured publication and never interpolate private home data or HTML', async t => {
  const {request,env,login} = homeApp(t);
  const cookie = await login('private-user');
  const pages = ['/docs/privacy','/docs/terms'];
  for (const path of pages) assert.equal((await request(path)).status,404);
  assert.doesNotMatch(await (await request('/')).text(), /docs\/privacy/);
  assert.doesNotMatch(await (await request('/docs/mcp')).text(), /mailto:|id="support"/);
  env.PUBLIC_POLICIES = {approved:true, operator:'Studio <script>void(0)</script>', contact:'privacy@studio.example',
    support:'help@studio.example', effectiveDate:'2026-11-01', retention:'Sample retention policy.', terms:'Sample terms.'};
  const guide = await (await request('/docs/mcp')).text();
  assert.match(guide, /id="support"/);
  assert.match(guide, /Studio &lt;script&gt;/);
  assert.match(guide, /mailto:help@studio.example/);
  assert.match(guide, /mailto:privacy@studio.example/);
  for (const path of pages) {
    const response = await request(path);
    assert.equal(response.status,200);
    const body = await response.text();
    assert.equal(await (await request(path,{headers:{Cookie:cookie}})).text(),body);
    assert.ok(body.includes('href="'+origin+path+'"'));
    assert.ok(body.includes('Studio &lt;script&gt;'));
    assert.ok(body.includes('mailto:privacy@studio.example'));
    assert.ok(body.includes(path.endsWith('privacy') ? 'href="/auth/delete-account"' : 'mailto:help@studio.example'));
    assert.doesNotMatch(body, /private-user|<script>|For review|Draft/);
    assert.equal((await request(path+'/')).headers.get('Location'),origin+path);
    assert.equal((await request(path,{method:'POST'})).status,405);
    assert.equal((await request('https://elsewhere.example'+path)).status,404);
    assert.equal(await (await request(path,{method:'HEAD'})).text(),'');
    for (const ref of ['/','/docs/mcp']) assert.ok((await (await request(ref)).text()).includes('href="'+path+'"'));
  }
});

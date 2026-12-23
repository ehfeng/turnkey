import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {homeApp, origin} from './fixtures/home-app.mjs';
import registry from '../server.json' with {type:'json'};

test('the directory upload contains only public listing data, the account server and the brand icon', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'turnkey-chatgpt-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const pack = () => execFileSync('python3', ['.github/scripts/pack-chatgpt.py','--output',dir],
    {encoding:'utf8'}).trim().split('\n').at(-1);
  const archive = pack();
  const bytes = await readFile(archive);
  assert.deepEqual(await readFile(pack()), bytes);
  const extract = file => execFileSync('unzip', ['-p',archive,file]);
  assert.deepEqual(execFileSync('unzip',['-Z1',archive],{encoding:'utf8'}).trim().split('\n'),
    ['plugin.json','mcp.json','assets/turnkey.png']);
  const plugin = JSON.parse(extract('plugin.json'));
  assert.equal(plugin.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  assert.equal(plugin.name, 'turnkey');
  assert.ok(archive.endsWith('turnkey-'+plugin.version+'.zip') || archive.endsWith('turnkey-'+plugin.version+'-draft.zip'));
  const {interface:listing, review, publication} = plugin.extensions['com.openai'];
  assert.ok(listing.developerName.trim());
  assert.equal(review.commerce, false);
  assert.deepEqual(publication.countries, []);
  assert.equal(listing.displayName, 'Turnkey');
  assert.equal(listing.category, 'Creativity');
  assert.ok(listing.shortDescription.trim() && listing.shortDescription.length <= 30);
  assert.ok(listing.longDescription.trim() && listing.longDescription.length <= 4000);
  assert.ok(listing.defaultPrompt.length > 0 && listing.defaultPrompt.length <= 3);
  assert.equal(new Set(listing.defaultPrompt.map(p => p.trim().replace(/\s+/g,' '))).size, listing.defaultPrompt.length);
  for (const prompt of listing.defaultPrompt) assert.match(prompt, /^[^@\r\n]{1,128}$/);
  for (const key of ['websiteURL','supportURL','privacyPolicyURL','termsOfServiceURL']) {
    if (listing[key] === undefined && archive.endsWith('-draft.zip')) continue;
    const url = new URL(listing[key]);
    assert.equal(url.protocol,'https:');
    assert.equal(url.username + url.password,'');
  }
  assert.equal(listing.logo,'./assets/turnkey.png');
  assert.equal(listing.composerIcon,listing.logo);
  const png = extract('assets/turnkey.png');
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16),png.readUInt32BE(20));
  assert.ok(png.readUInt32BE(16) >= 256 && png.length <= 5 * 1024 * 1024);
  assert.equal(review.test_cases.positive.length,5);
  assert.equal(review.test_cases.negative.length,3);
  for (const c of [...review.test_cases.positive,...review.test_cases.negative])
    assert.ok(c.prompt.trim() && c.description.trim());
  for (const c of review.test_cases.positive) assert.ok(c.tools_triggered.trim() && c.expected_behavior.trim());

  // OpenAI requires explicit registration and token endpoints even with discovery.
  // https://developers.openai.com/plugins/deploy/submission#configure-authentication-for-submission
  const {request,env} = homeApp(t);
  // Exercise the exact public URLs from the archive on a signed-out fixture.
  // The app serves these routes only after the operator enables the pages.
  env.PUBLIC_POLICIES = {approved:true, operator:listing.developerName, contact:'privacy@studio.example',
    support:'help@studio.example', effectiveDate:'2026-12-22', retention:'Example retention.', terms:'Example terms.'};
  for (const [key,expected] of [
    ['websiteURL','id="mcp-url"'],['supportURL','mailto:help@studio.example'],
    ['privacyPolicyURL','mailto:privacy@studio.example'],['termsOfServiceURL','Terms of use'],
  ]) {
    const link = new URL(listing[key]);
    assert.equal(link.origin,new URL(registry.remotes[0].url).origin);
    const response = await request(link.pathname + link.search);
    assert.equal(response.status,200);
    const html = await response.text();
    assert.ok(html.includes(expected),key);
    assert.ok(html.includes(listing.developerName),key);
    if (link.hash) assert.ok(html.includes('id="'+link.hash.slice(1)+'"'),key);
  }
  const metadata = await (await request('/.well-known/oauth-authorization-server/oauth/account')).json();
  // Connect uses the packaged OAuth settings. Pin the resource and issuer to
  // the same values advertised by account discovery, including both paths.
  // https://developers.openai.com/plugins/build/plugins#oauth-configuration-reference
  // https://developers.openai.com/plugins/build/auth#echo-the-resource-parameter-throughout-the-oauth-flow
  const protectedResource = await (await request('/.well-known/oauth-protected-resource/mcp')).json();
  assert.deepEqual(protectedResource.authorization_servers,[metadata.issuer]);
  const mcp = JSON.parse(extract('mcp.json'));
  const [{type, url}] = registry.remotes;
  const resource = protectedResource.resource.replace(origin,new URL(url).origin);
  const authorizationServerBase = metadata.issuer.replace(origin,new URL(url).origin);
  assert.equal(resource,'https://turnkey.place/mcp');
  assert.equal(authorizationServerBase,'https://turnkey.place/oauth/account');
  const endpoint = name => metadata[name+'_endpoint'].replace(origin, new URL(url).origin);
  assert.deepEqual(mcp, {
    $schema:'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers:{turnkey:{type, url, extensions:{'com.openai':{auth:{
      type:'oauth', client:{mode:'dcr'}, resource, authorizationServerBase,
      baseScopes:['turnkey:read'], defaultScopes:['turnkey:read','turnkey:write'],
      authorizationUrl:endpoint('authorization'), tokenUrl:endpoint('token'), registrationUrl:endpoint('registration'),
    }}}}},
  });
});

test('publication checks reject missing facts and private configuration but accept explicit worldwide availability', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'turnkey-publication-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  for (const folder of ['.github/scripts','plugins/turnkey','preview/brand'])
    await mkdir(join(dir,folder),{recursive:true});
  for (const file of ['.github/scripts/pack-chatgpt.py','server.json','preview/brand/icon-1024.png','plugins/turnkey/mcp.json'])
    await copyFile(file,join(dir,file));
  const plugin = JSON.parse(await readFile('plugins/turnkey/plugin.json'));
  const {interface:listing, review, publication} = plugin.extensions['com.openai'];
  const save = () => writeFile(join(dir,'plugins/turnkey/plugin.json'), JSON.stringify(plugin));
  const pack = () => execFileSync('python3', ['.github/scripts/pack-chatgpt.py','--require-metadata'],
    {cwd:dir,encoding:'utf8',stdio:'pipe'});
  Object.assign(listing, {developerName:'Example', privacyPolicyURL:'https://studio.example/privacy',
    termsOfServiceURL:'https://studio.example/terms'});
  review.commerce = false;
  review.demo_recording_url = 'https://studio.example/demo';
  delete publication.countries;
  await save();
  assert.throws(pack, /publication.countries/);
  publication.countries = [];
  await save();
  assert.ok(pack().trim().endsWith('turnkey-'+plugin.version+'.zip'));
  const serverFile = join(dir,'plugins/turnkey/mcp.json');
  const server = JSON.parse(await readFile(serverFile));
  const auth = server.mcpServers.turnkey.extensions['com.openai'].auth;
  for (const [field,wrong] of [['resource','https://turnkey.place/api/mcp'],
    ['authorizationServerBase','https://turnkey.place/oauth']]) {
    const saved = auth[field];
    auth[field] = wrong;
    await writeFile(serverFile,JSON.stringify(server));
    assert.throws(pack,/OAuth resource and issuer must match/,field);
    auth[field] = saved;
  }
  await writeFile(serverFile,JSON.stringify(server));
  plugin.extensions['com.openai'].apps = './.app.json';
  await save();
  assert.throws(pack, /Private app bindings/);
});

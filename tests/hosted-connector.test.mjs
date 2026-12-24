import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createProjectOAuth} from '../server/project-oauth.mjs';
import {handleProjectMcpRequest} from '../server/project-mcp.mjs';
import {fetchProject} from '../hosted/worker.mjs';
import {homePath} from '../shared/project-links.mjs';
import {connectAgent, homeApp, origin} from './fixtures/home-app.mjs';

test('account grants never work on a project-only connector regardless of browser preferences', async t => {
  const {directory, request, login, env} = homeApp(t);
  const owner = await login('member');
  for (const id of ['original', 'harbor']) {
    env.PROJECTS.get(env.PROJECTS.idFromName(id)).provisionProject({id, slug:id});
    directory.registerHome({id, name:id, slug:id, publicBranches:[], members:[{subject:'member', role:'owner'}]});
  }
  await directory.changeHome('member', 'select', {id:'harbor'});
  assert.equal((await request('/mcp', {headers:{'Sec-Fetch-Mode':'navigate'}})).status, 401);
  const agent = await connectAgent(request, 'original', owner, '/mcp');
  const response = await agent('get_model_documentation', {});
  assert.equal(response.status, 200);
  assert.equal((await response.json()).result.isError, false);
  assert.equal((await agent('get_model_documentation', {}, 'harbor')).status, 401);
  assert.equal((await request('/mcp?projectId=harbor')).status, 404);
  const scoped = await connectAgent(request, 'original', owner);
  assert.equal((await scoped('get_model_documentation', {})).status, 200);
});

// Use the pre-upgrade issuer contract. Only the original URL and its discovery
// document exist behind the service binding, even for a new /mcp connection.
function fixedHost(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const projectId = 'ivy';
  const issuer = createProjectOAuth({...nodeDesignStorage(db), origin, projectId, resourcePath:'/api/mcp',
    getEditor:req => req.headers.get('Cookie') === 'session=owner' ? {subject:'owner'} : null,
    isMember:subject => subject === 'owner', signInUrl:() => '/edit'});
  const service = {
    authenticate:(req, action) => issuer.authorize(req, {projectId, action}),
    async execute(name, args, req) {
      assert.equal(name, 'get_model_documentation');
      assert.equal(args.projectId, projectId);
      return (await this.authenticate(req, 'read')).actor;
    },
  };
  const identity = {fetch(req) {
    return new URL(req.url).pathname === '/api/mcp' ? handleProjectMcpRequest(req, service) : issuer.handle(req);
  }};
  const env = {PROJECT_ID:projectId, IDENTITY_ORIGIN:origin, SESSION_DIRECTORY:{idFromName:id=>id, get:()=>identity}};
  return (path, init) => fetchProject(new Request(new URL(path, origin), init), env);
}

test('the fixed project accepts new and old connectors through the retained OAuth authority', async t => {
  const request = fixedHost(t);
  const usage = [];
  t.mock.method(console, 'info', entry => {
    if (entry?.event === 'mcp_tool_call') usage.push(entry);
  });
  for (const path of ['/api/mcp', '/mcp']) {
    const agent = await connectAgent(request, 'ivy', 'session=owner', path);
    const response = await agent('get_model_documentation', {});
    assert.equal(response.status, 200);
    assert.equal((await response.json()).result.isError, false);
    assert.equal((await request('https://elsewhere.example'+path)).status, 404);
    const metadata = '/.well-known/oauth-protected-resource'+path;
    assert.equal((await request('https://elsewhere.example'+metadata)).status, 404);
    assert.equal((await request(metadata, {method:'HEAD'})).status, 200);
  }
  assert.deepEqual(usage.map(({tool, scope, outcome}) => ({tool, scope, outcome})),
    Array(2).fill({tool:'get_model_documentation', scope:'project', outcome:'success'}));
  const large = new URLSearchParams({resource:origin+'/mcp', extra:'x'.repeat(16384)});
  assert.equal((await request('/oauth/token', {method:'POST', body:large})).status, 413);
});

test('an existing home with slug mcp keeps its browser links', async t => {
  const {directory, request, env, login} = homeApp(t);
  const cookie = await login('member');
  const home = {id:'harbor', name:'Harbor', slug:'mcp', publicBranches:[]};
  assert.equal(homePath(home, 'first'), '/?projectId=harbor&revision=first');
  // Simulate a directory row created before this slug was reserved.
  directory.registerHome({...home, slug:'harbor', members:[{subject:'member', role:'owner'}]});
  t.mock.method(directory, 'projectBySlug', slug => slug === 'mcp' ? home : null);
  env.PROJECTS = {...env.PROJECTS, get:() => ({
    browserSelection:() => null, firstModelStatus:() => ({state:'empty'}),
  })};
  for (const path of ['/mcp', homePath(home)]) {
    const result = await request(path, {headers:{Cookie:cookie, 'Sec-Fetch-Mode':'navigate'}});
    assert.equal(result.headers.get('X-Turnkey-Model'), 'empty');
    assert.ok((await result.text()).includes('<code>'+origin+'/mcp</code>'));
  }
});

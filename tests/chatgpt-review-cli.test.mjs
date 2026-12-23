import assert from 'node:assert/strict';
import test from 'node:test';
import {reviewHome} from '../.github/scripts/seed-chatgpt-review.mjs';
import {connectRpc, homeApp, origin} from './fixtures/home-app.mjs';

const url = origin + '/mcp';
const create = ['--seed-empty-account','maple-review'];
const verify = ['--verify','maple-review'];

test('reviewer setup requires explicit intent, a dedicated token and a canonical account URL', async () => {
  const env = {TURNKEY_REVIEW_MCP_URL:url, TURNKEY_MCP_TOKEN:'unrelated'};
  const noRequest = () => assert.fail('No requests expected');
  await assert.rejects(reviewHome(create,env,noRequest), /TURNKEY_REVIEW_TOKEN/);
  env.TURNKEY_REVIEW_TOKEN = 'test';
  for (const args of [[], ['--seed'], [...create, 'extra'], ['--seed-empty-account','../path']])
    await assert.rejects(reviewHome(args, env, noRequest), /Usage/);
  for (const bad of ['http://homes.example/mcp','https://user@homes.example/mcp', url+'?a', url+'#x', origin+'/api/projects/x/mcp'])
    await assert.rejects(reviewHome(create,{...env,TURNKEY_REVIEW_MCP_URL:bad},noRequest), /TURNKEY_REVIEW_MCP_URL/);
});

test('seed a new account only once, verify read-only and protect archived homes', async t => {
  const {request, login, settle, directory} = homeApp(t);
  const env = {TURNKEY_REVIEW_MCP_URL:url};
  // Use only the fixture's in-memory authorization server and generated token.
  const rpc = await connectRpc(async (path, init) => {
    const response = await request(path, init);
    if (path === origin+'/oauth/account/token') env.TURNKEY_REVIEW_TOKEN = (await response.clone().json()).access_token;
    return response;
  }, await login('reviewer'));
  const calls = [];
  const send = (endpoint, init) => {
    assert.equal(endpoint, url);
    assert.equal(init.redirect, 'error');
    const {method,params} = JSON.parse(init.body);
    calls.push(params.name ?? method);
    return request(endpoint, init);
  };
  await assert.rejects(reviewHome(verify,env,send), /Verification failed/);
  assert.deepEqual(calls.splice(0), ['tools/list','list_homes']);
  assert.match(await reviewHome(create,env,send), /maple-review.*18 m²/);
  await settle();
  calls.length = 0;
  assert.match(await reviewHome(verify,env,send), /Verified Maple House/);
  assert.deepEqual(calls.splice(0), ['tools/list','list_homes','list_branches',
    'find_model_objects','find_model_objects','measure_geometry','list_project_history']);
  await assert.rejects(reviewHome(create,env,send), /empty account/);
  assert.deepEqual(calls.splice(0), ['list_homes']);
  const {id:projectId} = directory.projectBySlug('maple-review');
  const archive = await rpc('tools/call', {name:'archive_home', arguments:{projectId}});
  assert.equal((await archive.json()).result.isError,false);
  await assert.rejects(reviewHome(create,env,send), /empty account/);
  assert.deepEqual(calls, ['list_homes']);
  assert.deepEqual(directory.homes('reviewer'), []);
});

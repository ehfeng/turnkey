import assert from 'node:assert/strict';
import test from 'node:test';
import {connectRpc, homeApp, origin} from './fixtures/home-app.mjs';
import {mapleHouse, verifyMapleHouse} from './fixtures/maple-house.mjs';

test('ChatGPT review workflows use the account MCP catalog and saved Maple House design', async t => {
  const {request, login, settle, env} = homeApp(t);
  const cookie = await login('reviewer');
  const fixture = await mapleHouse(await connectRpc(request, cookie));
  await settle();

  // Include the optional design and rendering tools in the annotation check.
  env.DESIGN_REQUEST_PROJECTS = [fixture.projectId];
  env.BROWSER = {};
  const rpc = await connectRpc(request, cookie);
  const {catalog, projectId, head, previous} = await verifyMapleHouse(rpc, origin, 'maple');
  assert.ok(catalog.has('publish_design'));
  assert.ok(catalog.has('render_view'));
  assert.deepEqual({projectId, head, previous}, fixture);
});

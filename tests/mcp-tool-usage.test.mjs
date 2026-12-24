import assert from 'node:assert/strict';
import test from 'node:test';
import {observeMcpToolCall} from '../server/mcp-usage.mjs';
import {connectRpc, homeApp} from './fixtures/home-app.mjs';
import {pngBase64, setupArguments} from './fixtures/native-home.mjs';

const modernVersion = '2026-07-28';

async function call(rpc, name, args = {}) {
  const response = await rpc('tools/call', {name, arguments:args});
  assert.equal(response.status, 200);
  const {result} = await response.json();
  assert.equal(result.isError, false);
  return result.structuredContent;
}

test('hosted MCP records each external call once with its public scope and outcome', async t => {
  const {directory, request, login} = homeApp(t);
  const cookie = await login('usage-editor');
  const {project} = await directory.changeHome('usage-editor', 'create', {
    name:'Telemetry Fixture', slug:'telemetry-fixture', requestId:'fixture-home',
  });
  const projectId = project.id;
  const account = await connectRpc(request, cookie);
  const projectPath = '/api/projects/'+projectId+'/mcp';
  const scoped = await connectRpc(request, cookie, projectPath, 'turnkey:read');
  const asset = await call(account, 'upload_project_image', {projectId, imageBase64:pngBase64});
  const roomId = 'pine-alcove';
  const {revisionId} = await call(account, 'initialize_project', {
    projectId, ...setupArguments(asset.id, {roomId, levelId:'upper-loft'}),
  });

  const events = [];
  t.mock.method(console, 'info', entry => {
    if (entry?.event === 'mcp_tool_call') events.push(entry);
  });
  const {result:catalog} = await (await account('tools/list')).json();
  assert.ok(catalog.tools.some(tool => tool.name === 'get_room_context'));
  assert.deepEqual(events, []);

  await call(account, 'list_homes');
  await call(account, 'get_room_context', {projectId, revisionId, roomId});
  const unavailable = await account('tools/call', {
    name:'get_room_context', arguments:{projectId, revisionId, roomId:'missing-alcove'},
  });
  assert.equal(unavailable.status, 200);
  assert.equal((await unavailable.json()).result.isError, true);

  const modern = await scoped('tools/call', {
    name:'list_branches', arguments:{projectId},
    _meta:{'io.modelcontextprotocol/protocolVersion':modernVersion, 'io.modelcontextprotocol/clientCapabilities':{}},
  }, projectPath, {'MCP-Protocol-Version':modernVersion, 'Mcp-Method':'tools/call', 'Mcp-Name':'list_branches'});
  assert.equal((await modern.json()).result.resultType, 'complete');

  const denied = await scoped('tools/call', {name:'upload_project_image', arguments:{projectId, imageBase64:pngBase64}});
  assert.equal(denied.status, 403);
  assert.match(denied.headers.get('WWW-Authenticate'), /insufficient_scope/);
  const malformed = await account('tools/call', {name:'list_homes', arguments:[]});
  assert.equal((await malformed.json()).error.code, -32602);
  const unknown = 'private_input_should_never_be_a_log_dimension';
  const rejected = await account('tools/call', {name:unknown, arguments:{projectId}});
  assert.equal(rejected.status, 200);
  assert.equal((await rejected.json()).result.isError, true);

  assert.deepEqual(events.map(({tool, scope, outcome, protocolVersion}) => [tool, scope, outcome, protocolVersion]), [
    ['list_homes', 'account', 'success', '2025-03-26'],
    ['get_room_context', 'account', 'success', '2025-03-26'],
    ['get_room_context', 'account', 'tool_error', '2025-03-26'],
    ['list_branches', 'project', 'success', modernVersion],
    ['upload_project_image', 'project', 'http_error', '2025-03-26'],
    ['list_homes', 'account', 'rpc_error', '2025-03-26'],
    ['unknown', 'account', 'tool_error', '2025-03-26'],
  ]);
  for (const entry of events) {
    assert.equal(entry.version, catalog._meta['turnkey.place/catalog'].version);
    assert.equal(entry.reviewer, false);
    assert.ok(Number.isFinite(entry.durationMs) && entry.durationMs >= 0);
  }
  const logged = JSON.stringify(events);
  for (const privateValue of [projectId, revisionId, roomId, 'missing-alcove', 'usage-editor', pngBase64, unknown]) {
    assert.ok(!logged.includes(privateValue), 'Usage logs contain only safe dimensions.');
  }
});

test('background logging observes a forwarded JSON result with a late request body', async t => {
  let input;
  const body = new ReadableStream({start: controller => { input = controller; }});
  const request = new Request('https://homes.example/mcp', {
    method:'POST', body, duplex:'half', headers:{'Content-Type':'application/json'},
  });
  const background = [];
  const ctx = {waitUntil: task => background.push(task)};
  const events = [];
  t.mock.method(console, 'info', entry => events.push(entry));
  const result = {jsonrpc:'2.0', id:1, result:{isError:true}};
  const delivery = observeMcpToolCall(request, () => Response.json(result), {scope:'account',ctx})
    .then(response => response.json());
  await new Promise(resolve => setImmediate(resolve));
  input.enqueue(new TextEncoder().encode(JSON.stringify({
    jsonrpc:'2.0', id:1, method:'tools/call', params:{name:'get_room_context'},
  })));
  input.close();

  assert.deepEqual(await delivery, result);
  await Promise.all(background);
  assert.deepEqual(events.map(({tool,outcome}) => ({tool,outcome})),
    [{tool:'get_room_context', outcome:'tool_error'}]);
});

test('usage logging preserves forwarded responses beyond its inspection budget', async t => {
  const request = new Request('https://homes.example/mcp', {
    method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0', id:1, method:'tools/call', params:{name:'render_room'}}),
  });
  const events = [];
  t.mock.method(console, 'info', entry => events.push(entry));
  const result = {jsonrpc:'2.0', id:1, result:{isError:false, content:[{type:'text', text:'x'.repeat(512*1024)}]}};
  const reply = await observeMcpToolCall(request, () => Response.json(result), {scope:'project'});
  assert.deepEqual(await reply.json(), result);
  assert.deepEqual(events.map(({tool,outcome}) => ({tool,outcome})),
    [{tool:'render_room', outcome:'unclassified'}]);
});

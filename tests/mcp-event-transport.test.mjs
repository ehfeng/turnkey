import assert from 'node:assert/strict';
import test from 'node:test';
import { createProjectService } from '../server/project-api.mjs';
import { handleProjectMcpRequest } from '../server/project-mcp.mjs';

// https://modelcontextprotocol.org/specification/2026-07-28/server/discover
// https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx
const version = '2026-07-28';
const metadata = { 'io.modelcontextprotocol/protocolVersion':version, 'io.modelcontextprotocol/clientCapabilities':{} };
const event = { name:'sample.changed', arguments:{projectId:'orchard'}, cursor:null };
const webhook = { ...event, delivery:{mode:'webhook', url:'https://receiver.example/events', secret:'whsec_'+btoa('x'.repeat(32))} };

function rpc(method, params = {}, {legacy = false, id = 0} = {}) {
  const headers = new Headers({
    'Content-Type':'application/json', Accept:'application/json, text/event-stream', Authorization:'Bearer test',
    'MCP-Protocol-Version':legacy ? '2025-06-18' : version,
  });
  if (!legacy) {
    headers.set('Mcp-Method', method);
    if (params.name) headers.set('Mcp-Name', params.name);
    params = {_meta:metadata, ...params};
  }
  return new Request('https://orchard.example/mcp', {
    method:'POST', headers, body:JSON.stringify({jsonrpc:'2.0', ...(id === false ? {} : {id}), method, params}),
  });
}

function fixture() {
  const calls = [];
  const service = createProjectService({
    store:{projectId:'orchard', listBranches:() => [{name:'main',headRevisionId:'r1'}]},
    authorize:request => request.headers.get('Authorization') === 'Bearer test' ? {actor:'test-reader'} : null,
  });
  const events = {
    webhook:true,
    async list({legacy}) {
      return {events:[{name:event.name, delivery:legacy ? ['webhook'] : ['poll','push','webhook']}]};
    },
    async call(input) {
      calls.push(input);
      return {accepted:true};
    },
  };
  const send = request => handleProjectMcpRequest(request, {...service, events});
  const invoke = async (...args) => (await send(rpc(...args))).json();
  return { service, events, calls, send, invoke };
}

test('per-request discovery, tool catalogs and calls work without initialize or optional clientInfo', async () => {
  const {service, invoke} = fixture();
  const {result} = await invoke('server/discover');
  assert.equal(result.resultType, 'complete');
  assert.ok(result.supportedVersions.includes(version));
  assert.deepEqual(result.capabilities, {tools:{}, events:{}, extensions:{'io.modelcontextprotocol/events':{}}});
  const {result:list} = await invoke('tools/list');
  assert.equal(list.ttlMs, 0);
  assert.equal(list.cacheScope, 'private');
  assert.equal(list._meta['turnkey.place/catalog'].toolCount, list.tools.length);
  assert.deepEqual(list._meta['io.modelcontextprotocol/serverInfo'], result._meta['io.modelcontextprotocol/serverInfo']);
  const {result:call} = await invoke('tools/call', {name:'list_branches', arguments:{projectId:'orchard'}});
  assert.equal(call.resultType, 'complete');
  assert.equal(call.isError, false);
  assert.match(call.content[0].text, /"r1"/);
  const withoutEvents = await (await handleProjectMcpRequest(rpc('server/discover'), service)).json();
  assert.deepEqual(withoutEvents.result.capabilities, {tools:{}});
  const missing = await handleProjectMcpRequest(rpc('events/list'), service);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.code, -32601);
});

test('modern account relay adds result metadata to legacy project JSON and preserves OAuth challenges', async () => {
  const {service} = fixture();
  const params = {name:'list_branches', arguments:{projectId:'orchard'}};
  const legacy = await handleProjectMcpRequest(rpc('tools/call', params, {legacy:true}), service);
  const original = await legacy.clone().json();
  const relay = response => handleProjectMcpRequest(rpc('tools/call', params), {...service, execute:async () => response});
  const {result} = await (await relay(legacy)).json();
  assert.equal(result.resultType, 'complete');
  assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].name, 'turnkey-projects');
  assert.deepEqual(result.content, original.result.content);
  assert.deepEqual(result.structuredContent, original.result.structuredContent);
  const challenge = new Response(null, {status:403, headers:{'WWW-Authenticate':'Bearer scope="write"'}});
  assert.equal(await relay(challenge), challenge);
});

// https://developers.openai.com/plugins/build/mcp-events#advertise-event-support
test('initialize exposes only configured webhook delivery, preserving the legacy envelope', async () => {
  const {events, invoke, calls} = fixture();
  const legacy = {legacy:true};
  const initialize = () => invoke('initialize', {protocolVersion:version, clientInfo:{name:'example',version:'1'}, capabilities:{}}, legacy);
  const {result} = await initialize();
  assert.equal(result.protocolVersion, '2025-06-18');
  assert.deepEqual(result.capabilities, {tools:{},events:{}});
  assert.equal(result.resultType, undefined);
  assert.deepEqual((await invoke('events/list', {}, legacy)).result.events[0].delivery, ['webhook']);
  assert.deepEqual((await invoke('events/subscribe', webhook, legacy)).result, {accepted:true});
  assert.equal(calls[0].legacy, true);
  assert.equal((await invoke('events/stream', event, legacy)).error.code, -32601);
  events.webhook = false;
  assert.deepEqual((await initialize()).result.capabilities, {tools:{}});
  assert.equal((await invoke('events/list', {}, legacy)).error.code, -32601);
  assert.deepEqual((await invoke('server/discover')).result.capabilities, {tools:{},extensions:{'io.modelcontextprotocol/events':{}}});
});

test('event dispatch preserves authorization, request IDs, stream bodies and extension errors', async () => {
  const {events, invoke, send, calls} = fixture();
  const unauthenticated = rpc('events/subscribe', webhook);
  unauthenticated.headers.delete('Authorization');
  assert.equal((await send(unauthenticated)).status, 401);
  assert.equal((await send(rpc('events/subscribe', webhook, {id:false}))).status, 202);
  assert.deepEqual(calls, []);
  assert.deepEqual((await invoke('events/list')).result.events[0].delivery, ['poll','push','webhook']);
  const request = rpc('events/poll', event);
  request.headers.set('Mcp-Name', '=?base64?'+btoa(event.name)+'?=');
  assert.equal((await (await send(request)).json()).result.resultType, 'complete');
  assert.equal(calls[0].request, request);
  assert.equal(calls[0].grant.actor, 'test-reader');
  assert.equal(calls[0].id, 0);
  assert.equal(calls[0].legacy, false);
  const stream = new Response('data: {}\n\n', {headers:{'Content-Type':'text/event-stream'}});
  events.call = async ({id}) => { assert.equal(id, 'stream:1'); return stream; };
  assert.equal(await send(rpc('events/stream', event, {id:'stream:1'})), stream);
  const data = {kind:'event'};
  events.call = async () => { throw Object.assign(Error('Unknown event.'), {rpcCode:-32023, data}); };
  assert.deepEqual((await invoke('events/poll', event)).error, {code:-32023, message:'Unknown event.', data});
});

test('modern metadata, version and named method checks precede any event handling', async () => {
  const {calls, send} = fixture();
  for (const method of ['events/subscribe','events/unsubscribe','events/stream','events/poll','tools/call']) {
    const request = rpc(method, event);
    request.headers.delete('Mcp-Name');
    const response = await send(request);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, -32020);
  }
  for (const header of ['Mcp-Method', 'Mcp-Name', 'MCP-Protocol-Version']) {
    const request = rpc('events/poll', event);
    request.headers.set(header, 'mismatch');
    assert.equal((await (await send(request)).json()).error.code, -32020);
  }
  const missing = await send(rpc('events/poll', {...event, _meta:{'io.modelcontextprotocol/protocolVersion':version}}));
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).error.code, -32602);
  const badStream = rpc('events/stream', event);
  badStream.headers.set('Accept','application/json');
  assert.equal((await send(badStream)).status, 406);
  const future = rpc('server/discover', {_meta:{...metadata, 'io.modelcontextprotocol/protocolVersion':'2099-01-01'}});
  future.headers.set('MCP-Protocol-Version', '2099-01-01');
  const {error} = await (await send(future)).json();
  assert.equal(error.code, -32022);
  assert.ok(error.data.supported.includes(version));
  assert.deepEqual(calls, []);
});

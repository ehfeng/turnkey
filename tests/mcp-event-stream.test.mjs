import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setImmediate} from 'node:timers/promises';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createDesignEventLog} from '../server/design-request-events.mjs';
import {createEventStreams} from '../server/mcp-event-stream.mjs';

// https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx#push-based-delivery
const name = 'design_request.reviewed';
const projectId = 'observatory';
const subject = 'designer';
const meta = id => ({'io.modelcontextprotocol/subscriptionId':id});
const notice = (id, kind, fields) => ({jsonrpc:'2.0', method:'notifications/events/'+kind, params:{...fields, _meta:meta(id)}});

async function frame(reader) {
  const {value, done} = await reader.read();
  assert.equal(done, false);
  const text = new TextDecoder().decode(value);
  assert.match(text, /^data: \{[^\n]+\}\n\n$/);
  return JSON.parse(text.slice(6));
}

function fixture(t) {
  t.mock.timers.enable({apis:['Date', 'setTimeout'], now:Date.UTC(2026, 2, 1)});
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const {sql} = nodeDesignStorage(db);
  sql.exec('CREATE TABLE design_requests (project TEXT, id TEXT, author TEXT)');
  sql.exec('INSERT INTO design_requests VALUES (?,?,?),(?,?,?)', projectId, 'mine', subject, projectId, 'hidden', 'elsewhere');
  const log = createDesignEventLog({sql, projectId});
  const authorize = t.mock.fn(async () => ({subject, owner:false}));
  const {open, notify} = createEventStreams({log, authorize});
  function stream(id, {heartbeatMs, requestId, signal, after = 0, truncated = false} = {}) {
    const response = open({identity:{subject}, id, params:{name, arguments:{projectId, requestId}, heartbeatMs}, after, truncated, signal});
    assert.equal(response.headers.get('Content-Type'), 'text/event-stream');
    assert.match(response.headers.get('Cache-Control'), /no-store/);
    const reader = response.body.getReader();
    t.after(() => reader.cancel());
    return reader;
  }
  function comment(requestId = 'mine') {
    log.append('comment', {requestId, version:1, status:'open'});
    notify();
  }
  return {log, authorize, stream, comment, notify};
}

test('confirmation precedes durable replay, with one fresh access check per requested event', async t => {
  const {log, authorize, stream, comment} = fixture(t);
  comment();
  const first = log.latest();
  comment('hidden');
  const reader = stream(0, {after:first, truncated:true});
  assert.deepEqual(await frame(reader), notice(0, 'active', {cursor:log.cursor(first), truncated:true, heartbeatMs:30_000}));
  comment();
  comment();
  await setImmediate();
  assert.equal(authorize.mock.callCount(), 0);
  const events = log.read({subject, name, after:first});
  assert.equal(events.length, 2);
  for (const [i, {ordinal, ...event}] of events.entries()) {
    assert.deepEqual(await frame(reader), notice(0, 'event', {...event, cursor:log.cursor(ordinal)}));
    assert.equal(authorize.mock.callCount(), i+1);
  }
});

test('a matching write wakes the reader, unrelated traffic never delays the heartbeat or reveals a new position', async t => {
  const {log, stream, comment} = fixture(t);
  const reader = stream('abc', {heartbeatMs:1});
  const cursor = log.cursor(0);
  assert.deepEqual(await frame(reader), notice('abc', 'active', {cursor, truncated:false, heartbeatMs:1000}));
  const heartbeat = frame(reader);
  await setImmediate();
  t.mock.timers.tick(500);
  comment('hidden');
  await setImmediate();
  t.mock.timers.tick(500);
  assert.deepEqual(await heartbeat, notice('abc', 'heartbeat', {cursor}));
  const pending = frame(reader);
  await setImmediate();
  comment();
  const event = await pending;
  assert.equal(event.method, 'notifications/events/event');
  assert.equal(event.params.cursor, log.cursor(log.latest()));
  assert.equal(event.params.data.requestId, 'mine');
});

test('a transient error stays private and leaves the cursor available for retry', async t => {
  const {stream, authorize, comment, log} = fixture(t);
  const reader = stream(7, {heartbeatMs:3000});
  await frame(reader);
  comment();
  authorize.mock.mockImplementationOnce(async () => {throw Error('Private directory details');});
  assert.deepEqual(await frame(reader), notice(7, 'error', {error:{code:-32603, message:'UpstreamError'}}));
  const retry = frame(reader);
  await setImmediate();
  assert.equal(authorize.mock.callCount(), 1);
  t.mock.timers.tick(3000);
  assert.equal((await retry).params.cursor, log.cursor(log.latest()));
});

test('revocation while idle ends delivery with a termination notice and a final result', async t => {
  const {stream, authorize} = fixture(t);
  const reader = stream(2, {heartbeatMs:2000});
  await frame(reader);
  const next = frame(reader);
  await setImmediate();
  authorize.mock.mockImplementation(async () => null);
  t.mock.timers.tick(2000);
  assert.deepEqual(await next, notice(2, 'terminated', {error:{code:-32024, message:'Forbidden', data:{reason:'Access revoked'}}}));
  assert.deepEqual(await frame(reader), {jsonrpc:'2.0', id:2, result:{resultType:'complete', _meta:meta(2)}});
  assert.equal((await reader.read()).done, true);
});

test('reader cancellation and HTTP abort release only their own waiting streams', async t => {
  const {stream, authorize, comment} = fixture(t);
  const controller = new AbortController();
  const a = stream('a', {signal:controller.signal}), b = stream('b'), c = stream('c');
  await Promise.all([a,b,c].map(frame));
  const pending = [a.read(), b.read()], remaining = frame(c);
  await setImmediate();
  controller.abort();
  await b.cancel();
  assert.deepEqual((await Promise.all(pending)).map(result => result.done), [true, true]);
  const count = authorize.mock.callCount();
  comment();
  assert.deepEqual((await remaining).params._meta, meta('c'));
  t.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(authorize.mock.callCount(), count+1);
  assert.equal((await stream('aborted', {signal:controller.signal}).read()).done, true);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac, randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {nodeDesignStorage} from '../server/design-plugin.mjs';
import {createEventWebhooks, validateWebhookOrigins} from '../server/mcp-event-webhooks.mjs';

// https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx#webhook-based-delivery
// https://developers.openai.com/plugins/build/mcp-events
// https://developers.cloudflare.com/workers/runtime-apis/fetch/#outbound-fetch-ip-protections
const secret = () => 'whsec_' + randomBytes(32).toString('base64');
const origin = 'https://receiver.example', projectId = 'garden', name = 'design_request.reviewed';
const identity = {subject:'gardener', account:true, grantId:'g1'};
const sign = (secret, {message, time, body}) => 'v1,' + createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
  .update([message, time, body].join('.')).digest('base64');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const {sql} = nodeDesignStorage(db);
  const params = {name, arguments:{projectId, requestId:'r1'}, cursor:null,
    delivery:{mode:'webhook', url:origin + '/events', secret:secret()}};
  const events = [], calls = [], scheduled = [];
  let clock = Date.parse('2026-11-27T19:00:00Z');
  const now = () => clock;
  const f = {events, calls, scheduled, params, now, tick(ms) { clock += ms; },
    reply(payload) { return payload.type === 'verification' ? Response.json({challenge:payload.challenge}) : new Response(null, {status:204}); },
    authorize(actor) { return {subject:actor.subject, owner:false}; },
    add(requestId = 'r1', eventName = name) {
      const ordinal = events.length + 1;
      events.push({ordinal, eventId:'event_' + ordinal, name:eventName, timestamp:new Date(now()).toISOString(), data:{requestId}});
    },
    subscribe(input = {}) { return f.hooks.subscribe({identity, params, after:events.length, ...input}); },
    unsubscribe(input = {}) {
      const delivery = {url:params.delivery.url, ...(input.legacy && {mode:'webhook'})};
      return f.hooks.unsubscribe({identity, params:{name, arguments:params.arguments, delivery}, ...input});
    },
    restart(origins = [origin]) {
      f.hooks = createEventWebhooks({sql, origins, projectId, now, latest:() => events.length, encode:n => 'cursor-' + n,
        schedule:async at => scheduled.push(at), authorize:actor => f.authorize(actor),
        read:({name, requestId, after, limit, owner}) => events.filter(e => e.name === name && e.ordinal > after &&
          (owner || e.data.requestId !== 'owner-only') &&
          (!requestId || e.data.requestId === requestId)).slice(0, limit),
        async send(request) {
          const {headers} = request, body = await request.text(), payload = JSON.parse(body);
          calls.push({body, payload, method:request.method, redirect:request.redirect, url:request.url,
            time:headers.get('webhook-timestamp'), message:headers.get('webhook-id'), id:headers.get('x-mcp-subscription-id'),
            signature:headers.get('webhook-signature')});
          return f.reply(payload);
        }});
    }};
  f.restart();
  return f;
}

test('signed verification, immutable filters, replay during verification and across restarts', async t => {
  const f = fixture(t), {params, calls} = f;
  assert.equal(f.hooks.nextDeadline(), null);
  f.add();
  f.reply = payload => {
    if (!payload.type) return new Response(null, {status:204});
    f.add('other');
    f.add();
    return Response.json({challenge:payload.challenge});
  };
  const result = await f.subscribe();
  assert.equal(result.cursor, 'cursor-1');
  assert.equal(f.scheduled.at(-1), f.now());
  assert.equal(calls.length, 1);
  assert.match(calls[0].message, /^msg_verification_/);
  assert.equal(calls[0].payload.type, 'verification');
  f.restart();
  await f.hooks.dispatch();
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.url, params.delivery.url);
    assert.equal(call.id, result.id);
    assert.equal(call.time, String(Math.floor(f.now() / 1000)));
    assert.equal(call.method, 'POST');
    assert.equal(call.redirect, 'manual');
    assert.equal(call.signature, sign(params.delivery.secret, call));
  }
  assert.notEqual(calls[1].message, calls[1].payload.eventId);
  assert.deepEqual(calls[1].payload, {eventId:'event_3', name, data:{requestId:'r1'}, timestamp:f.events[2].timestamp, cursor:'cursor-3'});
  assert.equal(f.hooks.nextDeadline(), Date.parse(result.refreshBefore));
  f.add('r1', 'design_request.submitted');
  await f.hooks.dispatch();
  assert.equal(calls.length, 2);
  assert.deepEqual(f.unsubscribe(), {});
  assert.equal(f.hooks.nextDeadline(), null);
  assert.throws(() => f.unsubscribe(), {rpcCode:-32023});
});

test('refresh retains the last visible cursor when unrelated activity advances the internal scan', async t => {
  const f = fixture(t);
  const start = await f.subscribe();
  f.add('other');
  await f.hooks.dispatch();
  assert.equal(f.hooks.nextDeadline(), Date.parse(start.refreshBefore));
  assert.equal((await f.subscribe()).cursor, start.cursor);
  assert.equal(f.calls.length, 1);
  f.add();
  await f.hooks.dispatch();
  const visible = f.calls.at(-1).payload.cursor;
  assert.notEqual(visible, start.cursor);
  f.add('r1', 'design_request.merged');
  f.add('other');
  await f.hooks.dispatch();
  assert.equal(f.calls.length, 2);
  f.restart();
  assert.equal((await f.subscribe()).cursor, visible);
  assert.equal(f.hooks.nextDeadline(), Date.parse(start.refreshBefore));
});

test('a contributor watch stays narrow after promotion and a new OAuth grant', async t => {
  const f = fixture(t);
  delete f.params.arguments.requestId;
  const start = await f.subscribe({identity:{...identity, owner:false}});
  f.add('owner-only');
  const elevated = {...identity, owner:true, grantId:'new'};
  const refreshed = await f.subscribe({identity:elevated});
  assert.equal(refreshed.cursor, start.cursor);
  assert.equal(refreshed.id, start.id);
  f.restart();
  let bound;
  f.authorize = actor => (bound = actor);
  await f.hooks.dispatch();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(bound, {...elevated, owner:false});
  f.add();
  await f.hooks.dispatch();
  assert.equal(f.calls.at(-1).payload.data.requestId, 'r1');
});

test('a former owner cannot refresh a privileged watch or inherit its cursor and pending delivery', async t => {
  const f = fixture(t);
  delete f.params.arguments.requestId;
  f.authorize = actor => actor;
  const owner = {...identity, owner:true};
  await f.subscribe({identity:owner});
  f.add('owner-only');
  await f.hooks.dispatch();
  assert.equal(f.calls.at(-1).payload.cursor, 'cursor-1');
  f.add('owner-only');
  f.reply = () => new Response(null, {status:503});
  await f.hooks.dispatch();
  const demoted = {...identity, owner:false, grantId:'new'};
  await assert.rejects(f.subscribe({identity:demoted, after:0}), {rpcCode:-32024, data:undefined});
  assert.equal(f.hooks.nextDeadline(), null);
  assert.equal((await f.subscribe({identity:demoted, after:0})).cursor, 'cursor-0');
  f.tick(5000);
  await f.hooks.dispatch();
  assert.equal(f.calls.length, 3);
});

test('legacy event ID, authenticated refresh, rotation, expiry, scoped unsubscribe', async t => {
  const f = fixture(t), {params, calls} = f;
  const {id} = await f.subscribe({legacy:true});
  const original = params.delivery.secret;
  params.arguments = {requestId:'r1', projectId};
  params.delivery.secret = secret();
  params.ttlMs = 20_000;
  f.add();
  const refresh = await f.subscribe({legacy:true});
  assert.equal(refresh.id, id);
  assert.equal(refresh.cursor, 'cursor-0');
  assert.equal(Date.parse(refresh.refreshBefore), f.now() + params.ttlMs);
  assert.equal(calls.length, 1);
  for (const other of [{subject:'other'}, {...identity, account:false}]) {
    assert.deepEqual(f.unsubscribe({identity:other, legacy:true}), {});
  }
  await f.hooks.dispatch();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].message, calls[1].payload.eventId);
  assert.equal(calls[1].signature, [params.delivery.secret, original].map(s => sign(s, calls[1])).join(' '));
  f.tick(20_000);
  f.add();
  await f.hooks.dispatch();
  assert.equal(calls.length, 2);
  assert.equal(f.hooks.nextDeadline(), null);
  assert.deepEqual(f.unsubscribe({legacy:true}), {});
  const renewed = await f.subscribe({legacy:true, after:1, truncated:true});
  assert.equal(renewed.id, id);
  assert.equal(renewed.truncated, true);
  await f.hooks.dispatch();
  assert.equal(calls.at(-1).payload.eventId, 'event_2');
});

test('only exact configured HTTPS origins and valid client secrets reach transport', async t => {
  const f = fixture(t), {params} = f;
  for (const url of ['http://receiver.example', 'https://localhost', 'https://site.local', 'https://127.1',
    'https://[::1]', 'https://0x7f000001', origin + '/wrong', 'https://*.example']) {
    assert.throws(() => validateWebhookOrigins([url]));
  }
  for (const delivery of [
    ...['https://other.example', origin + '.evil.example', origin + ':444', origin + '/#hash',
      'https://x@receiver.example', 'https://127.1', 'http://receiver.example'].map(url => ({url})),
    ...[secret().slice(6), 'whsec_x', 'whsec_' + 'a'.repeat(88), null].map(secret => ({secret})),
    {mode:'poll'}, {headers:{authorization:'token'}},
  ]) {
    await assert.rejects(f.subscribe({params:{...params, delivery:{...params.delivery, ...delivery}}}), {rpcCode:-32602});
  }
  await assert.rejects(f.subscribe({identity:null}), {rpcCode:-32024});
  await assert.rejects(f.subscribe({params:{...params, ttlMs:-1}}), {rpcCode:-32602});
  assert.throws(() => f.unsubscribe({params}), {rpcCode:-32602});
  assert.equal(f.calls.length, 0);
  f.restart([]);
  await assert.rejects(f.subscribe(), {rpcCode:-32602});
  assert.equal(f.calls.length, 0);
});

test('failed verification never leaks response details or creates a subscription', async t => {
  const f = fixture(t);
  for (const [reply, reason] of [
    [() => Response.json({challenge:'wrong'}), 'challenge_failed'],
    [() => Response.redirect(origin + '/other'), 'challenge_failed'],
    [() => new Response('private error', {status:500}), 'http_5xx'],
    [() => { throw new Error('sensitive network error'); }, 'connection_refused'],
  ]) {
    f.reply = reply;
    for (const legacy of [true, false]) {
      await assert.rejects(f.subscribe({legacy}), {rpcCode:legacy ? -32015 : -32027, data:{reason}, message:'Callback verification failed.'});
    }
    assert.equal(f.hooks.nextDeadline(), null);
  }
});

test('retry IDs survive restart, backoff and refresh never skip pending deliveries', async t => {
  const f = fixture(t);
  await f.subscribe();
  f.add();
  f.add();
  f.reply = () => new Response(null, {status:503});
  await Promise.all([f.hooks.dispatch(), f.hooks.dispatch()]);
  assert.equal(f.calls.length, 2);
  const before = f.calls.at(-1);
  assert.equal((await f.subscribe()).cursor, 'cursor-0');
  f.restart();
  assert.equal(f.hooks.nextDeadline(), f.now() + 5000);
  await f.hooks.dispatch();
  assert.equal(f.calls.length, 2);
  f.tick(5000);
  f.reply = () => new Response(null, {status:202});
  await f.hooks.dispatch();
  const after = f.calls.at(-1);
  assert.equal(after.message, before.message);
  assert.equal(after.body, before.body);
  assert.notEqual(after.signature, before.signature);
  assert.equal(f.hooks.nextDeadline(), f.now());
  await f.hooks.dispatch();
  assert.equal(f.calls.at(-1).payload.eventId, 'event_2');
  assert.equal(f.calls.length, 4);
});

test('410 and 413 abandon only the rejected event, persistent failures are bounded', async t => {
  const f = fixture(t);
  await f.subscribe();
  for (const code of [410,413]) {
    f.add();
    f.reply = () => new Response(null, {status:code});
    await f.hooks.dispatch();
    assert.equal(f.hooks.nextDeadline(), f.now() + 86400_000);
  }
  f.add();
  f.reply = () => { throw Error('network'); };
  for (let n = 0; n < 6; ++n) {
    await f.hooks.dispatch();
    f.tick(60_000);
  }
  assert.equal(f.calls.length, 8);
  assert.equal(new Set(f.calls.slice(3).map(call => call.message)).size, 1);
});

test('rechecks authorization and destinations at dispatch, including pending retries', async t => {
  const f = fixture(t);
  await f.subscribe();
  f.add();
  f.authorize = () => { throw Error('transient'); };
  await f.hooks.dispatch();
  assert.equal(f.calls.length, 1);
  f.tick(30_000);
  f.authorize = () => null;
  await f.hooks.dispatch();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls.at(-1).payload.type, 'terminated');
  assert.equal(f.calls.at(-1).payload.data, undefined);
  assert.equal(f.hooks.nextDeadline(), null);
  await f.subscribe({legacy:true});
  f.add();
  f.restart([]);
  await f.hooks.dispatch();
  assert.equal(f.calls.length, 2);
  assert.equal(f.hooks.nextDeadline(), null);
});

test('unsubscribe while awaiting authorization prevents stale sends', async t => {
  const f = fixture(t);
  await f.subscribe();
  f.add();
  f.authorize = actor => { f.unsubscribe(); return actor; };
  await f.hooks.dispatch();
  assert.equal(f.calls.length, 1);
  assert.equal(f.hooks.nextDeadline(), null);
});

test('accepts explicit webhook mode on unsubscribe in both profiles', async t => {
  const f = fixture(t);
  for (const legacy of [true, false]) {
    await f.subscribe({legacy});
    const params = {...f.params, delivery:{url:f.params.delivery.url, mode:'push'}};
    delete params.cursor;
    assert.throws(() => f.unsubscribe({params, legacy}), {rpcCode:-32602});
    params.delivery.mode = 'webhook';
    assert.deepEqual(f.unsubscribe({params, legacy}), {});
    assert.equal(f.hooks.nextDeadline(), null);
  }
});

test('an unsubscribe during callback verification wins over an in-flight refresh', async t => {
  const f = fixture(t);
  await f.subscribe();
  f.restart();
  f.reply = ({challenge}) => {
    f.unsubscribe();
    return Response.json({challenge});
  };
  await assert.rejects(f.subscribe(), {rpcCode:-32023});
  assert.equal(f.hooks.nextDeadline(), null);
});

test('bounded delivery batches drain with immediate deadlines, deduplicating callback challenges', async t => {
  const f = fixture(t);
  for (let i = 0; i < 16; i++) {
    f.params.arguments.requestId = 'watch-' + i;
    await f.subscribe();
  }
  f.params.arguments.requestId = 'overflow';
  await assert.rejects(f.subscribe(), {rpcCode:-32025});
  assert.equal(f.calls.length, 1);
  for (let i = 0; i < 16; i++) f.add('watch-' + i);
  await f.hooks.dispatch();
  assert.equal(f.calls.length, 13);
  assert.equal(f.hooks.nextDeadline(), f.now());
  await f.hooks.dispatch();
  assert.equal(f.calls.length, 17);
  assert.equal(new Set(f.calls.slice(1).map(c => c.id)).size, 16);
  await f.hooks.dispatch();
  assert.equal(f.hooks.nextDeadline(), f.now() + 86400_000);
});

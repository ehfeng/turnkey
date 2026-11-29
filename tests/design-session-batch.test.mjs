import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDesignSession } from '../preview/design-session.mjs';

const chair = (id, xMm = 0) => ({ id, roomId: 'studio', assetRevision: 'chair-v1', xMm, yMm: 0, zMm: 0, yawDeg: 0 });
const base = { schemaVersion: 1, geometryRevision: 'survey-1', instances: [chair('a')] };
function fixture(extra = {}) {
  const data = new Map(), requests = [];
  let writes = 0;
  const storage = { getItem: key => data.get(key), setItem: (key, value) => { writes++; data.set(key, value); } };
  const session = createDesignSession({ projectId: 'example', branch: 'main', head: 'first', snapshot: base, storage,
    tabStorage: { getItem: () => 'tab', setItem() {} }, fetchImpl: async (url, options) => {
      requests.push({ url, body: options.body && JSON.parse(options.body) });
      return Response.json({ head: 'saved', branch: 'main', sequence: requests.at(-1).body.sequence });
    }, ...extra });
  return { session, storage, requests, data, get writes() { return writes; } };
}
const baseline = session => structuredClone(session.getState());
const changes = [{ before: chair('a'), after: chair('a', 10) }, { before: null, after: chair('b', 20) }];

test('reviewed batch installs one recoverable local journal and saves only on explicit Save', async () => {
  const f = fixture(), original = baseline(f.session), notifications = [];
  f.session.subscribe(state => notifications.push(structuredClone(state)));
  const expectedSnapshot = { ...base, instances: [chair('a', 10), chair('b', 20)] };
  let cleared = 0;
  const result = await f.session.applyBatch(changes, { expectedState: original, expectedSnapshot, beforeApply() {
    assert.deepEqual(f.session.getState(), original); cleared++;
  } });
  assert.equal(cleared, 1); assert.equal(result.count, 2); assert.equal(result.sequence, 2);
  assert.equal(f.writes, 1); assert.equal(notifications.length, 2); assert.equal(f.requests.length, 0);
  assert.deepEqual(f.session.getState().snapshot, expectedSnapshot); assert.equal(f.session.getState().dirty, true);
  const restored = fixture({ storage: f.storage }).session;
  assert.deepEqual(restored.getState().snapshot, expectedSnapshot);
  await f.session.save();
  assert.equal(f.requests.length, 1); assert.equal(f.requests[0].body.expectedHead, 'first');
  assert.deepEqual(f.requests[0].body.snapshot, expectedSnapshot);
});

test('a later invalid change leaves snapshot, journal, storage and observers untouched', async () => {
  for (const validateChange of [undefined, (_change, next) => { if (next.instances.length > 1) throw Error('outside room'); },
    (_change, next) => next.instances.length < 2, (_change, next) => ({ valid: next.instances.length < 2 })]) {
    const f = fixture({ validateChange }), original = baseline(f.session);
    let notices = 0, clears = 0; f.session.subscribe(() => notices++);
    const batch = validateChange ? changes : [...changes, { before: chair('missing'), after: null }];
    await assert.rejects(f.session.applyBatch(batch, { expectedState: original, beforeApply: () => clears++ }));
    assert.deepEqual(f.session.getState(), original); assert.equal(f.writes, 0); assert.equal(notices, 1); assert.equal(clears, 0); assert.equal(f.requests.length, 0);
  }
});

test('async validators and expected-preview mismatch reject before local staging', async () => {
  const f = fixture({ validateChange: async () => true }), original = baseline(f.session);
  await assert.rejects(f.session.applyBatch(changes, { expectedState: original }), /synchronously/);
  assert.deepEqual(f.session.getState(), original); assert.equal(f.writes, 0);
  const other = fixture();
  await assert.rejects(other.session.applyBatch(changes, { expectedState: baseline(other.session), expectedSnapshot: base }), /reviewed preview/);
  assert.equal(other.writes, 0);
});

test('stale identity, same-head changed draft and historical/shared sessions reject', async () => {
  for (const field of ['projectId', 'branch', 'head', 'sessionId', 'sequence', 'snapshot']) {
    const f = fixture(), expected = baseline(f.session);
    expected[field] = field === 'snapshot' ? { ...base, instances: [] } : field === 'sequence' ? 1 : 'other';
    await assert.rejects(f.session.applyBatch(changes, { expectedState: expected }), /draft changed/);
    assert.equal(f.writes, 0);
  }
  const dirty = fixture(), expected = baseline(dirty.session);
  await dirty.session.apply(changes[0]); const after = baseline(dirty.session);
  await assert.rejects(dirty.session.applyBatch(changes, { expectedState: expected }), /clean/);
  assert.deepEqual(dirty.session.getState(), after);
  const historical = fixture({ historical: true });
  await assert.rejects(historical.session.applyBatch(changes, { expectedState: baseline(historical.session) }), /personal draft/);
  const shared = fixture(), old = baseline(shared.session);
  shared.session.connect({ design: { projectId: 'example', sessionId: 'shared', branch: 'main', head: 'first' } }, true);
  await assert.rejects(shared.session.applyBatch(changes, { expectedState: old }), /personal draft/);
  shared.session.disconnect();
});

test('in-flight and unresolved saves cannot accept a preview', async () => {
  let release;
  const f = fixture({ fetchImpl: () => new Promise(resolve => { release = resolve; }) }), original = baseline(f.session);
  const save = f.session.save();
  await assert.rejects(f.session.applyBatch(changes, { expectedState: original }), /personal draft/);
  release(Response.json({ head: 'second', branch: 'main', sequence: 0 })); await save;
  const pending = fixture({ fetchImpl: async () => { throw Error('offline'); } }), before = baseline(pending.session);
  await assert.rejects(pending.session.save(), /offline/);
  assert.equal(pending.session.getState().saving, false); assert.equal(pending.session.getState().dirty, false);
  await assert.rejects(pending.session.applyBatch(changes, { expectedState: before }), /personal draft/);
});

test('reentrant validation changing the host is detected before installing the batch', async () => {
  let session, changed = false;
  ({ session } = fixture({ validateChange() {
    if (!changed) { changed = true; session.checkout({ head: 'second', branch: 'other', snapshot: base }); }
  } }));
  await assert.rejects(session.applyBatch(changes, { expectedState: baseline(session) }), /draft changed/);
  assert.equal(session.getState().head, 'second'); assert.equal(session.getState().dirty, false);
  assert.deepEqual(session.getState().snapshot, base);
});

test('observer failure reports the accepted batch and still notifies remaining observers', async () => {
  const f = fixture(), original = baseline(f.session), received = [];
  f.session.subscribe(state => { if (state.dirty) throw Error('view failed'); });
  f.session.subscribe(state => received.push(structuredClone(state)));
  const result = await f.session.applyBatch(changes, { expectedState: original });
  assert.deepEqual(result.observerErrors, ['view failed']);
  assert.equal(result.count, 2); assert.equal(result.sequence, 2);
  assert.deepEqual(result.snapshot, f.session.getState().snapshot);
  assert.equal(received.length, 2); assert.equal(received[1].sequence, 2);
  assert.equal(received[1].dirty, true); assert.equal(f.writes, 1); assert.equal(f.requests.length, 0);
  assert.deepEqual(fixture({ storage: f.storage }).session.getState().snapshot, result.snapshot);
});

test('local recovery failure remains explicit after accepting the in-memory batch', async () => {
  const f = fixture({ storage: { getItem() {}, setItem() { throw Error('quota'); } } });
  const result = await f.session.applyBatch(changes, { expectedState: baseline(f.session) });
  assert.match(result.recoveryError, /recovery is unavailable/);
  assert.equal(f.session.getState().error, result.recoveryError);
  assert.equal(f.session.getState().sequence, 2); assert.deepEqual(result.snapshot, f.session.getState().snapshot);
});

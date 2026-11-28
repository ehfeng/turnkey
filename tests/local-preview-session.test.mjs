import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalPreviewSession } from '../preview/local-preview-session.mjs';

const clone = value => structuredClone(value);
const chair = { id: 'seat-1', roomId: 'studio', assetRevision: 'chair-v1', xMm: 100, yMm: 200, zMm: 0, yawDeg: 0 };
const design = { schemaVersion: 1, geometryRevision: 'geometry-1', instances: [chair] };
const move = xMm => ({ type: 'move', id: 'seat-1', pose: { xMm } });
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

function fixture(options = {}) {
  const host = {
    contextId: 'studio:head-1', baseRevisionId: 'head-1', snapshot: clone(design), editable: true,
    resources: { rooms: [{ id: 'studio' }], assets: [{ revision: 'chair-v1' }] },
  };
  const renders = [];
  const frames = [];
  let projected = clone(design);
  const controller = {
    read: () => clone(host),
    validate(candidate) {
      return {
        valid: candidate.instances.every(row => row.roomId === 'studio' && row.assetRevision === 'chair-v1' && row.xMm >= 0 && row.xMm <= 5000),
      };
    },
    async render(snapshot, { revision, signal }) {
      signal.throwIfAborted();
      renders.push({ snapshot: clone(snapshot), revision });
      projected = clone(snapshot);
    },
    async waitForFrame({ revision, signal }) {
      signal.throwIfAborted();
      frames.push(revision);
      return { frameNumber: frames.length };
    },
    async capture({ revision, signal }) {
      signal.throwIfAborted();
      return { mimeType: 'image/png', dataUrl: 'data:image/png;base64,synthetic', width: 640, height: 480, revision };
    },
    ...options.controller,
  };
  const session = createLocalPreviewSession({ controller, makeId: () => 'preview', ...options.session });
  return { session, controller, host, renders, frames, projected: () => clone(projected) };
}

async function apply(session, operations) {
  const state = await session.read();
  return session.apply({ expectedRevision: state.revision, operations });
}

test('batches are validated and rendered once without changing the host design; undo restores the whole batch', async () => {
  const f = fixture();
  const states = [];
  f.session.subscribe(state => states.push(state));
  const next = await apply(f.session, [move(700), { type: 'place', instance: { ...chair, id: 'seat-2', xMm: 900 } }]);
  assert.equal(next.revision, 'preview:1');
  assert.equal(next.renderedRevision, next.revision);
  assert.equal(next.design.instances.length, 2);
  assert.equal(next.dirty, true);
  assert.deepEqual(f.host.snapshot, design);
  assert.equal(f.renders.length, 1);
  assert.equal(f.frames.length, 1);
  assert.equal(next.capabilities.walls, false);
  assert.equal(next.capabilities.persistence, false);
  assert.equal(next.persisted, false);
  assert.equal(states.at(-1).revision, next.revision);
  const undone = await f.session.undo({ expectedRevision: next.revision });
  assert.deepEqual(undone.design, design);
  assert.equal(undone.dirty, false);
  assert.equal(undone.canUndo, false);
  assert.equal(undone.revision, 'preview:2');
  await f.session.dispose();
});

test('a rejected member or out-of-bounds batch has no partial projection or journal effect', async () => {
  const f = fixture();
  for (const edits of [[move(700), { type: 'remove', id: 'missing' }], [move(6000)], [{ type: 'wall', id: 'wall-1' }]]) {
    await assert.rejects(apply(f.session, edits));
  }
  assert.deepEqual((await f.session.read()).design, design);
  assert.equal((await f.session.read()).canUndo, false);
  assert.equal(f.renders.length, 0);
});

test('explicit inputs reject unsupported keys, nonfinite poses, duplicate IDs and untyped edits', async () => {
  const f = fixture();
  const { revision } = await f.session.read();
  const invalidInputs = [
    { expectedRevision: revision, operations: [move(400)], script: 'ignored' },
    { expectedRevision: revision, operations: [move(NaN)] },
    { expectedRevision: revision, operations: [{ type: 'move', id: 'seat-1', pose: {} }] },
    { expectedRevision: revision, operations: [{ type: 'place', instance: chair }] },
    { expectedRevision: revision, operations: [{ type: 'place', instance: { ...chair, id: 'seat-2', url: 'https://invalid.test' } }] },
    { expectedRevision: revision, operations: [] },
    { expectedRevision: revision, operations: new Array(101).fill(move(200)) },
  ];
  for (const input of invalidInputs) await assert.rejects(f.session.apply(input));
  await assert.rejects(f.session.capture({ expectedRevision: revision, arbitrary: true }), { code: 'invalid_edit' });
  assert.equal(f.renders.length, 0);
});

test('edit acknowledgment waits for a real host frame and the following concurrent request is stale', async () => {
  const barrier = deferred();
  const frameEntered = deferred();
  const f = fixture({ controller: { waitForFrame: () => { frameEntered.resolve(); return barrier.promise; } } });
  const { revision } = await f.session.read();
  let acknowledged = false;
  const first = f.session.apply({ expectedRevision: revision, operations: [move(800)] }).then(value => { acknowledged = true; return value; });
  const second = f.session.apply({ expectedRevision: revision, operations: [move(900)] });
  const rejection = assert.rejects(second, { code: 'stale_preview' });
  await frameEntered.promise;
  assert.equal(acknowledged, false);
  barrier.resolve({ frameNumber: 4 });
  const result = await first;
  await rejection;
  assert.equal(result.frame.acknowledgement.frameNumber, 4);
  assert.equal(result.design.instances[0].xMm, 800);
});

test('queued input and state outputs are isolated from caller mutation', async () => {
  const f = fixture();
  const state = await f.session.read();
  state.design.instances[0].xMm = 0;
  const request = { expectedRevision: state.revision, operations: [move(800)] };
  const pending = f.session.apply(request);
  request.operations[0].pose.xMm = 3000;
  const applied = await pending;
  assert.equal(applied.design.instances[0].xMm, 800);
  assert.equal(f.host.snapshot.instances[0].xMm, 100);
});

test('read-only contexts and explicit unsupported capabilities cannot invoke preview mutations', async () => {
  const f = fixture();
  f.host.editable = false;
  const state = await f.session.read();
  assert.deepEqual(state.capabilities.operations, []);
  await assert.rejects(f.session.apply({ expectedRevision: state.revision, operations: [move(400)] }), { code: 'preview_read_only' });
  assert.equal(f.renders.length, 0);
  const readOnly = fixture({ controller: { operations: [], validate: undefined } });
  const readOnlyState = await readOnly.session.read();
  await assert.rejects(readOnly.session.reset({ expectedRevision: readOnlyState.revision }), { code: 'preview_read_only' });
});

test('a permission change during render rolls back without acknowledging the edit', async () => {
  const f = fixture();
  const original = f.controller.waitForFrame;
  let first = true;
  f.controller.waitForFrame = options => {
    if (first) { first = false; f.host.editable = false; }
    return original(options);
  };
  await assert.rejects(apply(f.session, [move(800)]), { code: 'preview_read_only' });
  const state = await f.session.read();
  assert.equal(state.revision, 'preview:0');
  assert.deepEqual(state.design, design);
  assert.deepEqual(f.projected(), design);
  assert.equal(f.renders.length, 2);
});

test('changing the scene, draft or underlying head invalidates the session instead of rebasing', async () => {
  for (const mutate of [
    host => { host.contextId = 'new-room'; },
    host => { host.snapshot.instances[0].xMm = 999; },
    host => { host.baseRevisionId = 'head-2'; },
  ]) {
    const f = fixture();
    const state = await apply(f.session, [move(800)]);
    mutate(f.host);
    await assert.rejects(f.session.reset({ expectedRevision: state.revision }), { code: 'stale_context' });
    await assert.rejects(f.session.read(), { code: 'stale_context' });
    await f.session.dispose();
    assert.equal(f.renders.length, 1, 'must not restore an overlay into a changed context');
  }
});

test('context changes during validation or a rendered frame prevent commit and stale rollback', async () => {
  for (const phase of ['validate', 'waitForFrame']) {
    const f = fixture();
    const original = f.controller[phase];
    f.controller[phase] = (...args) => {
      f.host.contextId = 'new-scene';
      return original(...args);
    };
    await assert.rejects(apply(f.session, [move(800)]), { code: 'stale_context' });
    await f.session.dispose();
    assert.equal(f.renders.length, phase === 'validate' ? 0 : 1);
  }
});

test('render failure rolls back and leaves the original revision usable', async () => {
  const f = fixture();
  const original = f.controller.waitForFrame;
  let first = true;
  f.controller.waitForFrame = options => {
    if (first) { first = false; throw new Error('GPU failure'); }
    return original(options);
  };
  await assert.rejects(apply(f.session, [move(800)]), /GPU failure/);
  const current = await f.session.read();
  assert.equal(current.revision, 'preview:0');
  assert.deepEqual(current.design, design);
  assert.deepEqual(f.projected(), design);
  assert.equal((await apply(f.session, [move(900)])).revision, 'preview:1');
});

test('uncloneable renderer acknowledgement cannot advance logical state', async () => {
  const f = fixture();
  let first = true;
  f.controller.waitForFrame = () => first ? (first = false, { invalid() {} }) : { frameNumber: 2 };
  await assert.rejects(apply(f.session, [move(800)]));
  const current = await f.session.read();
  assert.equal(current.revision, 'preview:0');
  assert.deepEqual(current.design, design);
  assert.deepEqual(f.projected(), design);
});

test('frame timeout aborts the unfinished frame and restores the last acknowledged draft', async () => {
  const f = fixture({ session: { frameTimeoutMs: 25 } });
  let first = true;
  let firstSignal;
  f.controller.waitForFrame = ({ signal }) => {
    if (first) {
      first = false;
      firstSignal = signal;
      return new Promise(() => {});
    }
    return { frameNumber: 2 };
  };
  await assert.rejects(apply(f.session, [move(800)]), { code: 'render_timeout' });
  assert.equal(firstSignal.aborted, true);
  assert.equal((await f.session.read()).revision, 'preview:0');
  assert.deepEqual(f.projected(), design);
});

test('failed rollback invalidates the session, requiring a new preview', async () => {
  const f = fixture({ controller: { waitForFrame: () => { throw new Error('renderer unavailable'); } } });
  await assert.rejects(apply(f.session, [move(800)]), error => error.rollbackError === 'renderer unavailable');
  await assert.rejects(f.session.read(), { code: 'stale_context' });
});

test('dispose aborts in-flight rendering, restores baseline once, and rejects queued edits', async () => {
  const entered = deferred();
  const f = fixture();
  let signal;
  let first = true;
  f.controller.waitForFrame = options => {
    if (first) {
      first = false;
      signal = options.signal;
      entered.resolve();
      return new Promise(() => {});
    }
    return { frameNumber: 2 };
  };
  const pending = apply(f.session, [move(800)]);
  const rejection = assert.rejects(pending, { code: 'preview_closed' });
  await entered.promise;
  const closing = f.session.dispose();
  assert.equal(f.session.dispose(), closing);
  await rejection;
  await closing;
  assert.equal(signal.aborted, true);
  assert.deepEqual(f.projected(), design);
  assert.equal(f.renders.length, 2);
  await assert.rejects(f.session.read(), { code: 'preview_closed' });
});

test('reset discards bounded undo history and restores the original state', async () => {
  const f = fixture({ session: { maxUndo: 1 } });
  await apply(f.session, [move(800)]);
  const second = await apply(f.session, [move(900)]);
  const undone = await f.session.undo({ expectedRevision: second.revision });
  assert.equal(undone.design.instances[0].xMm, 800);
  assert.equal(undone.canUndo, false);
  const reset = await f.session.reset({ expectedRevision: undone.revision });
  assert.deepEqual(reset.design, design);
  assert.equal(reset.canUndo, false);
  assert.equal(reset.dirty, false);
});

test('capture binds image metadata to an acknowledged revision and never claims persistence', async () => {
  const f = fixture();
  const { revision } = await f.session.read();
  const result = await f.session.capture({ expectedRevision: revision });
  assert.equal(result.renderedRevision, revision);
  assert.equal(result.image.revision, revision);
  assert.equal(result.image.width, 640);
  assert.equal(result.persisted, false);
  assert.equal(result.localOnly, true);
  assert.equal(f.frames.length, 1);
  await f.session.capture({ expectedRevision: revision });
  assert.equal(f.frames.length, 1, 'capture can reuse the last acknowledged design frame');
  await apply(f.session, [move(800)]);
  await assert.rejects(f.session.capture({ expectedRevision: revision }), { code: 'stale_preview' });
});

test('capture rejects a changed host context after its asynchronous image work', async () => {
  const f = fixture();
  f.controller.capture = async () => {
    f.host.baseRevisionId = 'new-head';
    return { mimeType: 'image/png', dataUrl: 'synthetic' };
  };
  const { revision } = await f.session.read();
  await assert.rejects(f.session.capture({ expectedRevision: revision }), { code: 'stale_context' });
  await f.session.dispose();
  assert.equal(f.renders.length, 1);
});

test('an observer failure cannot roll back a successful edit', async () => {
  const f = fixture();
  f.session.subscribe(() => { throw new Error('unrelated panel failure'); });
  const state = await apply(f.session, [move(800)]);
  assert.equal(state.revision, 'preview:1');
  assert.equal(state.design.instances[0].xMm, 800);
});

test('editable hosts require placement validation and unsupported controllers fail explicitly', () => {
  assert.throws(() => fixture({ controller: { validate: undefined } }), /placement validator/);
  assert.throws(() => fixture({ controller: { operations: ['wall'] } }), /subset/);
  assert.throws(() => fixture({ controller: { operations: 'move' } }), /subset/);
});

test('cancelling an active invocation aborts projection, restores the old preview and keeps the session usable', async () => {
  const entered = deferred();
  const f = fixture();
  let renderSignal;
  let first = true;
  f.controller.waitForFrame = ({ signal }) => {
    if (first) {
      first = false;
      renderSignal = signal;
      entered.resolve();
      return new Promise(() => {});
    }
    return { frameNumber: 2 };
  };
  const cancellation = new AbortController();
  const { revision } = await f.session.read();
  const pending = f.session.apply({ expectedRevision: revision, operations: [move(900)] }, { signal: cancellation.signal });
  const rejection = assert.rejects(pending, { code: 'preview_cancelled' });
  await entered.promise;
  cancellation.abort();
  await rejection;
  assert.equal(renderSignal.aborted, true);
  assert.deepEqual(f.projected(), design);
  assert.equal((await f.session.read()).revision, revision);
  assert.equal((await apply(f.session, [move(700)])).design.instances[0].xMm, 700);
});

test('a cancelled queued invocation never reaches its validator or renderer', async () => {
  const entered = deferred();
  const barrier = deferred();
  const f = fixture();
  let calls = 0;
  f.controller.waitForFrame = () => { entered.resolve(); return barrier.promise; };
  f.controller.validate = () => { calls += 1; return true; };
  const { revision } = await f.session.read();
  const first = f.session.apply({ expectedRevision: revision, operations: [move(800)] });
  const cancellation = new AbortController();
  const second = f.session.apply({ expectedRevision: revision, operations: [move(900)] }, { signal: cancellation.signal });
  const rejection = assert.rejects(second, { code: 'preview_cancelled' });
  await entered.promise;
  cancellation.abort();
  barrier.resolve({ frameNumber: 1 });
  await first;
  await rejection;
  assert.equal(calls, 1);
  assert.equal(f.renders.length, 1);
});

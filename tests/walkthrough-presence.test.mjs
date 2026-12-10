import assert from 'node:assert/strict';
import test from 'node:test';
import { attachWalkthroughPresence } from '../preview/walkthrough-presence.mjs';

test('walkthrough hit testing samples the latest pointer only when publishing to a connected peer', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  t.mock.method(performance, 'now', () => Date.now());
  class Element extends EventTarget {
    style = {};
    append() {}
    remove() {}
    setAttribute() {}
    getBoundingClientRect() { return { left: 0, right: 100, top: 0, bottom: 100 }; }
  }
  const doc = Object.assign(new EventTarget(), { createElement: () => new Element(), body: new Element() });
  const element = Object.assign(new Element(), { ownerDocument: doc });
  let connection, signal, frame, elevation = 2, poseReads = 0;
  const hits = [], samples = [];
  class Peer { constructor() { connection = this; } close() {} }
  const oldPeer = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
  Object.defineProperty(globalThis, 'RTCPeerConnection', { configurable: true, value: Peer });
  t.after(() => {
    if (oldPeer) Object.defineProperty(globalThis, 'RTCPeerConnection', oldPeer);
    else delete globalThis.RTCPeerConnection;
  });
  const session = { walkthroughPresence: {
    subscribe(listener) { signal = listener; return () => {}; }, join() {}, signal() {},
  } };
  const stage = {
    readPose() { poseReads++; return { position: [0, elevation, 0], target: [0, 0, 0] }; },
    onFrame(listener) { frame = listener; return () => {}; },
    raycast(x, y) { const point = [x, elevation, y]; hits.push(point); return point; },
  };
  const view = attachWalkthroughPresence({
    element, controlsElement: new Element(), stage, getSession: () => session, getScope: () => ({ roomId: 'atrium' }),
  });
  t.after(() => view.dispose());
  const move = x => element.dispatchEvent(Object.assign(new Event('pointermove'), { clientX: x, clientY: 10 }));
  function connect() {
    signal({ type: 'presence-self', room: 'atrium', id: 'z' });
    signal({ type: 'presence-peer', room: 'atrium', peer: 'a', name: 'Other' });
    for (const kind of ['state', 'motion']) {
      const channel = { label: 'walkthrough-' + kind, readyState: 'open', send(data) { samples.push(JSON.parse(data).sample); } };
      connection.ondatachannel({ channel });
      channel.onopen();
    }
  }

  for (let i = 0; i < 100; i++) move(i);
  elevation++; frame();
  assert.equal(hits.length, 0);
  assert.equal(poseReads, 0);
  connect();
  assert.deepEqual(samples.at(-1).point, [99, 3, 10]);
  assert.deepEqual(samples.at(-1).pose.position, [0, 3, 0]);
  assert.equal(poseReads, 1);
  assert.equal(hits.length, 1);

  for (let i = 0; i < 100; i++) move(i + 100);
  elevation++; frame();
  assert.equal(hits.length, 1);
  t.mock.timers.tick(50);
  assert.deepEqual(samples.at(-1).point, [199, 4, 10]);
  assert.deepEqual(samples.at(-1).pose.position, [0, 4, 0]);
  assert.equal(hits.length, 2);
  move(20);
  element.dispatchEvent(new Event('pointerleave'));
  assert.equal(samples.at(-1).point, null);
  t.mock.timers.tick(50);
  assert.equal(hits.length, 2);

  signal({ type: 'presence-disconnect' });
  move(30);
  elevation++; frame();
  t.mock.timers.tick(100);
  assert.equal(hits.length, 2);
  assert.equal(poseReads, 2);
  connect();
  assert.deepEqual(samples.at(-1).point, [30, 5, 10]);
  assert.deepEqual(samples.at(-1).pose.position, [0, 5, 0]);
  assert.equal(poseReads, 3);
  assert.equal(hits.length, 3);
});

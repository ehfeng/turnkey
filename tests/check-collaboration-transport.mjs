import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COLLABORATION_PROTOCOL_VERSION } from '../shared/collaboration-protocol.mjs';
import { createCollaboration } from '../preview/collaboration-transport.mjs';

function setup(t, options = {}, joined = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const receiver = { cursors: [], views: [], design: [] };
  const channels = new Map();
  let socket, channel;
  class TestSocket {
    static OPEN = 1;
    readyState = TestSocket.OPEN;
    bufferedAmount = 0;
    sent = [];
    constructor(url) { this.url = url; socket = this; }
    send(data) { this.sent.push(JSON.parse(data)); }
    receive(message) { this.onmessage({ data: JSON.stringify(message) }); }
    close() { this.readyState = 3; }
  }
  class TestPeer {
    createDataChannel(label, config) {
      channel = {
        readyState: 'open', bufferedAmount: 0, sent: [],
        send(data) { this.sent.push(JSON.parse(data)); },
        receive(message) { this.onmessage({ data: JSON.stringify(message) }); },
        close() { this.readyState = 'closed'; }
      };
      channels.set(label, { channel, config });
      return channel;
    }
    async createOffer() { return { type: 'offer' }; }
    async setLocalDescription(description) { this.localDescription = description; }
    close() {}
  }
  const originalSocket = globalThis.WebSocket, originalPeer = globalThis.RTCPeerConnection;
  globalThis.WebSocket = TestSocket;
  globalThis.RTCPeerConnection = TestPeer;
  const session = createCollaboration({
    ...options, signalingUrl: 'wss://example.test/ws', room: 'example',
    onDesign: (data, from) => receiver.design.push({ data, from }),
    onCursor: cursor => receiver.cursors.push(cursor), onSnapshot: view => receiver.views.push(view)
  });
  session.start();
  socket.onopen();
  socket.receive({ type: 'joined', peerId: 'a', name: 'Pat', peers: [{ peerId: 'b' }], ...joined });
  t.after(() => {
    session.stop();
    globalThis.WebSocket = originalSocket;
    globalThis.RTCPeerConnection = originalPeer;
  });
  return { receiver, socket, channel, channels, session };
}

test('a lost final cursor converges, and a late RTC sample cannot undo a reliable hide', t => {
  const { session, channel, socket, receiver } = setup(t);
  session.sendCursor({ x: 0.4, y: 0.6, visible: true });
  t.mock.timers.tick(200);
  const resting = socket.sent.find(message => message.type === 'cursor');
  assert.deepEqual(resting, channel.sent[0]);
  socket.receive({ ...resting, from: 'b' });
  channel.receive(resting);
  session.sendCursor({ visible: false });
  const hidden = socket.sent.at(-1);
  assert.equal(hidden.cursor.visible, false);
  socket.receive({ ...hidden, from: 'b' });
  channel.receive(resting);
  assert.deepEqual(receiver.cursors, [resting.cursor, hidden.cursor]);
});

test('congested camera updates coalesce and the last pose precedes lease release', t => {
  const { session, socket, channel } = setup(t);
  socket.receive({ type: 'lease', lease: { peerId: 'a', epoch: 'gesture' } });
  socket.bufferedAmount = 1000000;
  channel.bufferedAmount = 1000000;
  for (let frame = 0; frame <= 40; frame++) session.sendSnapshot({ frame });
  t.mock.timers.tick(100);
  assert.equal(socket.sent.filter(message => message.type === 'view').length, 0);
  assert.deepEqual(channel.sent, []);
  session.releaseControl();
  assert.deepEqual(socket.sent.slice(-2).map(message => message.type), ['view', 'lease-release']);
  assert.equal(socket.sent.at(-2).view.frame, 40);
  t.mock.timers.tick(200);
  assert.equal(socket.sent.at(-1).type, 'lease-release');
});

test('a delayed camera sample cannot rewind a view or cross a steering handoff', t => {
  const { receiver, socket, channel } = setup(t);
  socket.receive({ type: 'lease', lease: { peerId: 'b', epoch: 'first' } });
  const sample = seq => ({ type: 'view', epoch: 'first', seq, from: 'b', view: { frame: seq } });
  channel.receive(sample(2));
  socket.receive(sample(1));
  socket.receive(sample(2));
  socket.receive({ type: 'lease', lease: null });
  channel.receive(sample(3));
  assert.deepEqual(receiver.views, [{ frame: 2 }]);
});

test('join advertises the protocol and receives cursors from an older viewer', t => {
  const { receiver, socket, channel } = setup(t);
  assert.equal(socket.sent[0].type, 'join');
  assert.equal(socket.sent[0].protocolVersion, COLLABORATION_PROTOCOL_VERSION);

  const move = { visible: true, x: 0.2, y: 0.7 };
  const hide = { visible: false };
  const message = cursor => ({ type: 'cursor', from: 'b', cursor });
  channel.receive(message(move));
  socket.receive(message(hide));
  const numbered = { ...move, seq: 0 };
  channel.receive(message(numbered));
  socket.receive(message(hide));
  assert.deepEqual(receiver.cursors, [move, hide, numbered]);
});

test('rooms negotiate live icon changes while retaining the current peer and lease', t => {
  let state;
  const lease = {peerId:'a', epoch:'active'};
  const {session, socket} = setup(t, {icon:'cat', onState:next => { state = next; }}, {
    lease, supportsIconUpdates:true,
  });
  assert.equal(socket.sent[0].icon, 'cat');
  session.setIcon('fox');
  assert.deepEqual(socket.sent.at(-1), {type:'set-icon', icon:'fox'});
  assert.equal(state.icon, 'fox');
  assert.equal(state.peerId, 'a');
  assert.deepEqual(state.lease, lease);
  socket.receive({type:'peer-joined', peer:{peerId:'b', icon:'owl'}});
  assert.equal(state.peers[0].icon, 'owl');
});

test('older rooms use the saved icon on join without receiving a new message type', t => {
  let state;
  const {session, socket} = setup(t, {icon:'cat', onState:next => { state = next; }});
  assert.equal(socket.sent[0].icon, 'cat');
  session.setIcon('fox');
  assert.equal(state.icon, 'fox');
  assert.equal(socket.sent.some(message => message.type === 'set-icon'), false);
});

test('design messages use a separately ordered peer channel and reassemble across the relay', t => {
  const { session, socket, channels, receiver } = setup(t, { design: { sessionId: 'session', head: 'root' } });
  const { channel, config } = channels.get('design');
  assert.deepEqual(config, { ordered: true });
  assert.deepEqual(socket.sent[0].design, { sessionId: 'session', head: 'root' });
  const short = { kind: 'accepted', sequence: 20 };
  assert.equal(session.sendDesign('b', short), true);
  channel.receive(channel.sent[0]);
  const long = { kind: 'draft', data: '家具'.repeat(14000) };
  channel.bufferedAmount = 100000;
  assert.equal(session.sendDesign('b', long), true);
  for (let i = 0; i < 10; i++) t.mock.timers.tick(10);
  const chunks = socket.sent.filter(message => message.type === 'relay');
  assert.ok(chunks.length > 2);
  for (const chunk of chunks.reverse()) {
    assert.ok(JSON.stringify(chunk.data).length < 16000);
    socket.receive({ ...chunk, from: 'b' });
  }
  assert.equal(receiver.design.length, 2);
  assert.deepEqual(receiver.design[0], { data: short, from: 'b' });
  assert.equal(receiver.design[1].from, 'b');
  assert.equal(receiver.design[1].data.data === long.data, true);
});

test('following selects just one camera, discards late replies and never steers the room', t => {
  const cameras = [];
  let state;
  const { session, socket } = setup(t, {
    onState: next => { state = next; },
    onCamera: (camera, from) => cameras.push([camera, from])
  });
  socket.receive({ type: 'peer-joined', peer: { peerId: 'c' } });
  socket.receive({ type: 'lease', lease: { peerId: 'a', epoch: 'one' } });
  assert.equal(session.followCamera('unknown'), false);
  assert.equal(session.followCamera('a'), false);
  assert.equal(session.followCamera('b'), true);
  assert.equal(state.following, 'b');
  assert.equal(socket.sent.at(-2).type, 'lease-release');
  assert.equal(socket.sent.at(-1).to, 'b');
  assert.equal(session.requestControl(), false);
  assert.equal(session.sendSnapshot({}), false);
  socket.receive({ type: 'lease', lease: null });
  const first = socket.sent.at(-1).data.request;
  const pose = (from, request) => socket.receive({ type: 'relay', from, data: { type: 'camera', request, camera: { zoom: 2 } } });
  pose('c', first);
  pose('b', first);
  session.followCamera('c');
  assert.deepEqual(socket.sent.at(-2), { type: 'relay', to: 'b', data: { type: 'camera-stop', request: first } });
  session.followCamera('b');
  const second = socket.sent.at(-1).data.request;
  pose('b', first);
  pose('b', second);
  t.mock.timers.tick(6000);
  assert.equal(state.following, 'b');
  socket.receive({ type: 'peer-left', peerId: 'b' });
  assert.equal(state.following, null);
  pose('b', second);
  assert.deepEqual(cameras, [[{ zoom: 2 }, 'b'], [{ zoom: 2 }, 'b']]);
});

test('only subscribers receive camera changes, including a final pose after congestion', t => {
  let frame = 0;
  const { socket, session } = setup(t, { readCamera: () => ({ frame }) });
  const follow = (from, request) => socket.receive({ type: 'relay', from, data: { type: 'camera-follow', request } });
  follow('unknown', 2);
  session.publishCamera();
  t.mock.timers.tick(50);
  const packets = () => socket.sent.filter(message => message.type === 'relay');
  assert.deepEqual(packets(), []);
  follow('b', 1);
  t.mock.timers.tick(50);
  assert.deepEqual(packets(), [{ type: 'relay', to: 'b', data: { type: 'camera', request: 1, camera: { frame: 0 } } }]);
  socket.bufferedAmount = 100000;
  for (frame = 1; frame < 30; frame++) session.publishCamera();
  t.mock.timers.tick(100);
  assert.equal(packets().length, 1);
  socket.bufferedAmount = 0;
  t.mock.timers.tick(50);
  assert.equal(packets().at(-1).data.camera.frame, 30);
  session.publishCamera();
  t.mock.timers.tick(50);
  assert.equal(packets().length, 2);
  socket.receive({ type: 'relay', from: 'b', data: { type: 'camera-stop', request: 1 } });
  frame++;
  session.publishCamera();
  t.mock.timers.tick(50);
  assert.equal(packets().length, 2);
});

test('follow loops, draft payloads and unsupported cameras are unavailable', t => {
  const errors = [], cameras = [];
  let state;
  const { session, socket } = setup(t, {
    readCamera: () => ({ draft: 'private' }), onCamera: camera => cameras.push(camera),
    onState: next => { state = next; }, onStatus: event => { if (event.status === 'error') errors.push(event); }
  });
  const subscribe = () => socket.receive({ type: 'relay', from: 'b', data: { type: 'camera-follow', request: 10 } });
  subscribe();
  t.mock.timers.tick(50);
  assert.equal(socket.sent.at(-1).data.camera, null);
  session.followCamera('b');
  const request = socket.sent.at(-1).data.request;
  subscribe();
  assert.equal(socket.sent.at(-1).data.camera, null);
  socket.receive({ type: 'relay', from: 'b', data: { type: 'camera', request, camera: { draft: {} } } });
  assert.deepEqual(cameras, []);
  assert.equal(state.following, null);
  session.followCamera('b');
  t.mock.timers.tick(5000);
  assert.equal(state.following, null);
  assert.equal(errors.length, 2);
  assert.equal(socket.sent.at(-1).data.type, 'camera-stop');
});

test('project presence connects without an invitation and exposes only camera following', t => {
  let state;
  const cameras = [];
  const { socket, channels, session, receiver } = setup(t, {
    presenceOnly:true, onState:next => { state = next; }, onCamera:camera => cameras.push(camera)
  });
  assert.equal(socket.url.href, 'wss://example.test/ws');
  assert.equal(state.name, 'Pat');
  socket.receive({type:'profile-updated',peerId:'a',name:'Pat',icon:'owl'});
  assert.equal(state.icon, 'owl');
  assert.deepEqual(state.peers.map(peer => peer.id), ['b']);
  socket.receive({type:'profile-updated',peerId:'a',name:'Pat'});
  assert.equal(state.icon, '');
  assert.deepEqual(Object.keys(session).sort(), ['followCamera','publishCamera','start','stop']);
  socket.receive({type:'peer-joined',peer:{peerId:'c',name:'Dana',disabled:true}});
  assert.equal(state.peers.find(p => p.id === 'c').disabled, true);
  assert.equal(session.followCamera('c'), false);
  assert.equal(channels.size, 0);
  socket.receive({type:'lease',lease:{peerId:'a',epoch:1}});
  socket.receive({type:'cursor',from:'b',cursor:{visible:true}});
  t.mock.timers.tick(6000);
  assert.deepEqual(socket.sent, []);
  assert.deepEqual(receiver, {cursors:[],views:[],design:[]});
  assert.equal(session.followCamera('b'), true);
  const [packet] = socket.sent;
  assert.equal(packet.data.type, 'camera-follow');
  const data = {type:'camera',request:packet.data.request,camera:{zoom:2}};
  for (const from of ['other-tab','c','b']) socket.receive({type:'relay',from,data});
  assert.deepEqual(cameras, [{zoom:2}]);
  socket.onclose();
  assert.equal(state.following, null);
  assert.deepEqual(state.peers, []);
});

test('the project hub can relay a follow from another tab behind a single bubble', t => {
  let frame = 0;
  const { session, socket } = setup(t, {presenceOnly:true, readCamera:() => ({frame})});
  const request = (from, type) => socket.receive({type:'relay',from,data:{type,request:2}});
  socket.receive({type:'peer-joined',peer:{peerId:'c',disabled:true}});
  request('c','camera-follow');
  request('second-tab','camera-follow');
  t.mock.timers.tick(40);
  assert.deepEqual(socket.sent, [{type:'relay',to:'second-tab',data:{type:'camera',request:2,camera:{frame:0}}}]);
  request('second-tab','camera-stop');
  frame++;
  session.publishCamera();
  t.mock.timers.tick(40);
  assert.equal(socket.sent.length, 1);
});

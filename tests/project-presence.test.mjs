import test from 'node:test';
import assert from 'node:assert/strict';
import {createProjectPresence} from '../hosted/project-presence.mjs';

class Socket extends EventTarget {
  messages = [];
  send(raw) { this.messages.push(JSON.parse(raw)); }
  close(code) { this.closed = code; this.dispatchEvent(new Event('close')); }
  read() { return this.messages.splice(0); }
  write(data) { this.dispatchEvent(new MessageEvent('message',{data})); }
  relay(to,type,request,camera) {
    this.write(JSON.stringify({type:'relay',to:to.id,from:'spoof',data:{type,request,camera}}));
  }
}
function open(hub,account,revision='r1',name='Member',icon) {
  const socket = new Socket();
  hub.attach(socket,{account,name,revision,icon});
  socket.id = socket.messages[0]?.peerId;
  return socket;
}

test('presence advertises one matching tab per account and keeps other revisions visible', () => {
  const hub = createProjectPresence();
  const a = open(hub,'private-1','r1','Avery');
  const b = open(hub,'private-2','r2','Mira');
  assert.deepEqual(a.read(),[
    {type:'joined',peerId:a.id,name:'Avery',peers:[]},
    {type:'peer-joined',peer:{peerId:b.id,name:'Mira',disabled:true}},
  ]);
  assert.deepEqual(b.read(),[{type:'joined',peerId:b.id,name:'Mira',
    peers:[{peerId:a.id,name:'Avery',disabled:true}]}]);
  b.relay(a,'camera-follow',1);
  assert.deepEqual(a.read(),[]);
  const b2 = open(hub,'private-2','r1','Mira');
  assert.deepEqual(a.read(),[
    {type:'peer-left',peerId:b.id},
    {type:'peer-joined',peer:{peerId:b2.id,name:'Mira',disabled:false}},
  ]);
  assert.deepEqual(b.read(),[]);
  assert.deepEqual(b2.read()[0].peers,[{peerId:a.id,name:'Avery',disabled:false}]);
  b2.close();
  assert.deepEqual(a.read(),[
    {type:'peer-left',peerId:b2.id},
    {type:'peer-joined',peer:{peerId:b.id,name:'Mira',disabled:true}},
  ]);
  b.close();
  assert.deepEqual(a.read(),[{type:'peer-left',peerId:b.id}]);
  a.close();
});

test('unnamed accounts get distinct temporary labels without disclosing account identifiers', () => {
  const hub = createProjectPresence();
  const a = open(hub,'private-a','r1',''), b = open(hub,'private-b','r1','');
  const second = open(hub,'private-a','r1','');
  assert.equal(a.read()[0].name,'Member 1');
  assert.equal(b.read()[0].name,'Member 2');
  assert.equal(second.read()[0].name,'Member 1');
  a.close(); b.close(); second.close();
});

test('authenticated icon changes update the existing presence badge across tabs', () => {
  const hub = createProjectPresence();
  const a = open(hub,'A','r1',''), b = open(hub,'B','r1','','owl');
  assert.equal(b.read()[0].icon,'owl');
  assert.equal(a.read()[1].peer.icon,'owl');

  b.write(JSON.stringify({type:'set-icon',icon:'cat'}));
  assert.deepEqual(a.read(),[]);
  const saved = open(hub,'B','r1','','fox');
  assert.equal(saved.read()[0].icon,'fox');
  assert.deepEqual(a.read(),[{type:'peer-joined',peer:{peerId:b.id,name:'Member 2',icon:'fox',disabled:false}}]);
  assert.deepEqual(b.read(),[{type:'profile-updated',peerId:b.id,name:'Member 2',icon:'fox'}]);

  const cleared = open(hub,'B','r1','','');
  assert.equal(cleared.read()[0].icon,undefined);
  assert.deepEqual(a.read(),[{type:'peer-joined',peer:{peerId:b.id,name:'Member 2',disabled:false}}]);
  assert.deepEqual(saved.read(),[{type:'profile-updated',peerId:saved.id,name:'Member 2'}]);

  const invalid = open(hub,'C','r1','','<svg/>');
  assert.equal(invalid.read()[0].icon,undefined);
  assert.equal(a.read()[0].peer.icon,undefined);
  a.close(); b.close(); saved.close(); cleared.close(); invalid.close();
});

const pose = {position:[1,2,3],target:[0,0,0],zoom:1};
const camera = {revision:'r1',scope:'house',plan:false,pose,sheetView:null};
const plan = {...camera,plan:true,sheetView:{mode:'plan',scope:'house',boxes:[{id:'garden',box:[-21,32,150,320]}]}};
const wall = {...camera,scope:'wall/fern/left',sheetView:{scope:'wall/fern/left',mode:'wall',boxes:[{id:'wall',box:[5,12,1200,300]}]}};
test('only the selected camera can relay valid camera samples to an active follower', () => {
  const hub = createProjectPresence();
  const a = open(hub,'A'), b = open(hub,'B'), c = open(hub,'C');
  a.read(); b.read(); c.read();
  a.relay(b,'camera',1,camera);
  a.relay(b,'design-message',1,camera);
  a.write(JSON.stringify({type:'lease-request'}));
  a.write(JSON.stringify({type:'view',view:camera}));
  a.write(JSON.stringify({type:'cursor',cursor:{x:2,y:3}}));
  a.write('{');
  a.write(null);
  assert.deepEqual(b.read(),[]);
  b.relay(a,'camera-follow',1);
  assert.deepEqual(a.read(),[{type:'relay',from:b.id,data:{type:'camera-follow',request:1}}]);
  c.relay(b,'camera',1,camera);
  a.relay(b,'camera',2,camera);
  for (const invalid of [
    {...camera,scope:'https://example.test/'}, {...camera,revision:'r2'}, {...camera,draft:{}}, {...camera,query:'?name=one'},
    {...camera,pose:{...pose,zoom:0}}, {...camera,pose:{...pose,position:[1,2]}},
    {...camera,pose:{...pose,design:{}}}, {...plan,sheetView:{...plan.sheetView,boxes:[{id:'i',box:[0,0,-5,4]}]}},
    {...plan,sheetView:{...plan.sheetView,boxes:Array(500).fill(plan.sheetView.boxes[0])}},
  ]) a.relay(b,'camera',1,invalid);
  assert.deepEqual(b.read(),[]);
  for (const sample of [camera,plan,wall]) {
    a.relay(b,'camera',1,sample);
    assert.deepEqual(b.read(),[{type:'relay',from:a.id,data:{type:'camera',request:1,camera:sample}}]);
  }
  assert.deepEqual(c.read(),[]);
  b.relay(c,'camera-follow',2);
  assert.deepEqual(a.read(),[{type:'relay',from:b.id,data:{type:'camera-stop',request:1}}]);
  assert.deepEqual(c.read(),[{type:'relay',from:b.id,data:{type:'camera-follow',request:2}}]);
  a.relay(b,'camera',1,camera);
  c.relay(b,'camera',2,null);
  c.relay(b,'camera',2,camera);
  assert.deepEqual(b.read(),[{type:'relay',from:c.id,data:{type:'camera',request:2,camera:null}}]);
  a.close(); b.close(); c.close();
});

test('a second tab can follow independently and disconnect without leaving a stale subscription', () => {
  const hub = createProjectPresence();
  const a = open(hub,'A'), b = open(hub,'B'), b2 = open(hub,'B');
  assert.equal(a.read().length,2);
  for (const follower of [b,b2]) {
    assert.deepEqual(follower.read()[0].peers,[{peerId:a.id,name:'Member',disabled:false}]);
    follower.relay(a,'camera-follow',1);
    assert.deepEqual(a.read(),[{type:'relay',from:follower.id,data:{type:'camera-follow',request:1}}]);
  }
  b2.dispatchEvent(new Event('error'));
  b2.close();
  b2.relay(a,'camera-follow',2);
  assert.deepEqual(a.read(),[{type:'relay',from:b2.id,data:{type:'camera-stop',request:1}}]);
  a.relay(b,'camera',1,camera);
  assert.equal(b.read()[0].data.camera.revision,'r1');
  b.relay(a,'camera-stop',1);
  assert.deepEqual(a.read(),[{type:'relay',from:b.id,data:{type:'camera-stop',request:1}}]);
  a.relay(b,'camera',1,camera);
  assert.deepEqual(b.read(),[]);
  a.close(); b.close();
});

test('the hub bounds concurrent sessions and expires old sockets for reauthorization', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const hub = createProjectPresence({maxSessions:2,lifetimeMs:80});
  const a = open(hub,'A');
  t.mock.timers.tick(50);
  const b = open(hub,'B');
  b.read();
  const c = open(hub,'C');
  assert.equal(c.closed,4004);
  assert.deepEqual(c.read(),[]);
  t.mock.timers.tick(30);
  assert.equal(a.closed,4001);
  assert.deepEqual(b.read(),[{type:'peer-left',peerId:a.id}]);
  const d = open(hub,'D');
  assert.ok(d.id);
  d.close(); b.close();
});

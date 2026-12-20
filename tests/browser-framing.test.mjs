import assert from 'node:assert/strict';
import test from 'node:test';
import {createFramingCache} from '../hosted/browser-framing.mjs';

const origin = 'https://viewer.test', outputId = 'a'.repeat(64);
const path = '/api/public/orchard/preview/'+outputId+'/';
const sphere = {center:[2,3,-4],radius:7};
const frame = {...sphere,fadedWalls:['east']};

function fixture(t) {
  const state = {model:{walls:[{id:'east'},{id:'south'}]},design:{instances:[]}};
  const rows = new Map();
  const storage = {getItem:key=>rows.get(key),setItem:(key,value)=>rows.set(key,value)};
  for (const [name,value] of [['location',new URL(origin)],['localStorage',storage]]) {
    const original = Object.getOwnPropertyDescriptor(globalThis,name);
    Object.defineProperty(globalThis,name,{configurable:true,value});
    t.after(()=>{
      if (original) Object.defineProperty(globalThis,name,original);
      else delete globalThis[name];
    });
  }
  const open = (url=path)=>createFramingCache(new URL(url,origin),state);
  return {state,rows,storage,open};
}

test('public framing is pinned to project, output and scope, wall visibility to viewport aspect', t=>{
  const {open,rows} = fixture(t);
  const cache = open();
  cache.set(null,null,1,{...sphere,fadedWalls:['east','cabinet','east'],position:[1,1,1],zoom:2});
  cache.set(null,'garden',1,{...sphere,radius:5,fadedWalls:[]});
  cache.set('garden',null,1,{...sphere,radius:3});
  const next = open();
  assert.deepEqual(next.get(null,null,1),frame);
  assert.deepEqual(next.get(null,null,1.01),sphere);
  assert.deepEqual(next.get(null,'garden',1),{...sphere,radius:5,fadedWalls:[]});
  assert.deepEqual(next.get('garden',null,1),{...sphere,radius:3});
  assert.equal(next.get('kitchen',null,1),null);
  assert.equal(open(path.replace('orchard','arbor')).get(null,null,1),null);
  assert.equal(open(path.replace(outputId,'b'.repeat(64))).get(null,null,1),null);
  assert.doesNotMatch([...rows.values()][0],/cabinet|position|zoom/);
});

test('private, cross-origin, mutable and draft views do not access persistent storage', t=>{
  const {open,state,storage} = fixture(t);
  let accesses = 0;
  storage.getItem = storage.setItem = ()=>{accesses++;};
  const draft = open();
  state.design = {instances:[{id:'chair'}]};
  for (const cache of [draft,open('/api/projects/orchard/review-model/r1/'+outputId+'/'),
    open('/api/review-model/r1/'+outputId+'/'),open('https://elsewhere.test'+path),
    open(path.replace(outputId,'latest')),open(path+'?draft=1')]) {
    cache.set(null,null,1,frame);
    assert.equal(cache.get(null,null,1),null);
  }
  assert.equal(accesses,0);
});

test('new entries replace old views, evict excess history and expire after 90 days', t=>{
  const {open,rows} = fixture(t);
  let now = Date.now();
  t.mock.method(Date,'now',()=>now);
  const cache = open();
  for (let i=0;i<33;i++) cache.set('room-'+i,null,1,frame);
  cache.set('room-32',null,2,sphere);
  assert.equal(rows.size,1);
  assert.equal(cache.get('room-0',null,1),null);
  assert.deepEqual(cache.get('room-1',null,1),frame);
  assert.deepEqual(cache.get('room-32',null,1),sphere);
  now += 90*24*60*60*1000;
  assert.equal(open().get('room-32',null,2),null);
});

test('unavailable storage, write failures and corrupted data fall back to a fresh fit', t=>{
  const {open,storage,rows} = fixture(t);
  const cache = open();
  const read = ()=>cache.get(null,null,1);
  const save = ()=>cache.set(null,null,1,frame);
  save();
  const [[key,json]] = rows;
  for (const broken of ['{','{}',json.replace('2,3,-4','2,3,null'),json.replace('"radius":7','"radius":-1')]) {
    rows.set(key,broken);
    assert.equal(read(),null);
  }
  save();
  assert.deepEqual(read(),frame);
  storage.setItem = ()=>{throw Error('Quota full');};
  assert.doesNotThrow(save);
  Object.defineProperty(globalThis,'localStorage',{get(){throw Error('Storage blocked');}});
  assert.equal(read(),null);
  assert.doesNotThrow(save);
});

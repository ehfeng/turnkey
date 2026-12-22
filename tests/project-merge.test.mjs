import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeProjectStates} from '../shared/project-merge.mjs';

test('aligned lists retain FIFO order between shared anchors, including independent insertions and deletions', () => {
  const list = (...ids) => ({items:ids.map(id => ({id}))});
  const base = list('old','anchor','end');
  const target = list('a','b','c','anchor','d','end');
  const source = list('old','x','y','anchor','z','end');
  const {candidate,conflicts} = mergeProjectStates(base,target,source);
  assert.deepEqual(conflicts,[]);
  assert.deepEqual(candidate,list('a','x','b','y','c','anchor','d','z','end'));
});

test('large stable lists merge independently edited fields and still surface conflicting values', () => {
  const base = {items:Array.from({length:5000}, (_,i) => ({id:'entry-'+i, value:i}))};
  const target = structuredClone(base), source = structuredClone(base);
  target.items[0].value = -1;
  source.items.at(-1).value = -2;
  target.items[600].value = -3;
  source.items[600].value = -4;
  const {candidate,conflicts} = mergeProjectStates(base,target,source);
  assert.deepEqual(conflicts.map(row => row.id), ['/items/@entry-600/value']);
  assert.deepEqual(candidate.items.map(row => row.id),base.items.map(row => row.id));
  assert.equal(candidate.items[0].value,-1);
  assert.equal(candidate.items.at(-1).value,-2);
  const resolved = mergeProjectStates(base,target,source,{[conflicts[0].id]:{choice:'source'}});
  assert.equal(resolved.candidate.items[600].value,-4);
  assert.deepEqual(resolved.conflicts,[]);
});

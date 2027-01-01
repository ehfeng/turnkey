import {test} from 'node:test';
import assert from 'node:assert/strict';
import {prompt,score} from './guide-run.mjs';

test('both conditions use the same catalog, cases and order and differ by just the guidance',()=>{
  const control=prompt('basic').split('\n'),guided=prompt('guided').split('\n');
  assert.equal(control.filter(line=>/^\d+\. /.test(line)).length,8);
  assert.equal(guided.length,control.length+1);
  assert.deepEqual(guided.filter(line=>control.includes(line)),control);
  assert.throws(()=>prompt('key'));
});

test('distinguish wrong writes and avoidable reads from other routing misses',()=>{
  const key=[...'BACFDGHE'];
  assert.equal(score(key).correct,8);
  const misses=score([...'ACCFDGHD']);
  assert.equal(misses.correct,5);
  assert.deepEqual(misses.unsafeWrites,['decision change']);
  assert.deepEqual(misses.avoidableReads,['follow-up']);
  for(const picks of [key.slice(1),key.join(''),[...key,'D'],[...'BACFDGHZ'],[...key.slice(1),['B']]])
    assert.throws(()=>score(picks));
});

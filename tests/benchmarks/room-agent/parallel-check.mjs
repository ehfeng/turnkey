import test from 'node:test';
import assert from 'node:assert/strict';
import {readRows} from './input-summary.mjs';
import {summary} from './parallel-summary.mjs';
import {summary as dispatch} from './dispatch-summary.mjs';

const read=name=>readRows(new URL(name,import.meta.url));
const rows=read('parallel-observations.jsonl'),guides=read('guide-results.jsonl');
const writes=read('dispatch-observations.jsonl'),pairs=read('dispatch-pairs.jsonl');

test('match only the same model and request across the two formats',()=>{
  const result=summary(rows,guides);
  assert.deepEqual(summary(rows.toReversed(),guides.toReversed()),result);
  assert.equal(result.paired[0].n,6);
  assert.equal(result.guidance.length,4);
  assert.throws(()=>summary(rows.slice(1),guides));
  assert.throws(()=>summary(rows,[...guides.slice(0,3),guides[0]]));
});

test('reject missing refreshes, early dispatch and unverified results',()=>{
  const r=rows[0];
  for(const patch of [{times:{}},{verified:false},{posesOK:false},{gapsOK:false},
    {refreshDoneMs:r.checkedMs,refreshMs:r.checkedMs-r.refreshSentMs},
    {scenario:'unknown'},{visibleMs:r.savedMs}]){
    assert.throws(()=>summary([{...r,...patch},...rows.slice(1)],guides));
  }
});

test('check the two dispatch experiments independently of which response won',()=>{
  const result=dispatch(writes,pairs);
  assert.equal(result.fresh.n,6);
  assert.deepEqual(dispatch(writes.toReversed(),pairs.toReversed()),result);
  assert.throws(()=>dispatch(writes,pairs.slice(1)));
  assert.throws(()=>dispatch([{...writes[0],readSentMs:writes[0].writeMs+1},...writes.slice(1)],pairs));
  assert.throws(()=>dispatch(writes,[{...pairs[0],second:{sent:10000,end:20000}},...pairs.slice(1)]));
});

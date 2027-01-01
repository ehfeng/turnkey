import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {readRows} from './input-summary.mjs';
import {summary} from './save-summary.mjs';

const load=name=>readRows(new URL(name,import.meta.url));
const agents=load('save-observations.jsonl'),controls=load('save-controls.jsonl');

test('report counts whole matched blocks and separates interrupted runs and blocked edits',()=>{
  const {control,excluded,blocked,paired,pipeline}=summary(agents,controls);
  assert.equal(control[0].n,8);
  assert.equal(excluded.length,2);
  assert.equal(blocked.length,2);
  assert.equal(pipeline.n,18);
  for(const pair of paired)assert.equal(pair.n,pair.model==='both'?6:3);
  const shuffled=summary(agents.toReversed(),controls.toReversed());
  assert.deepEqual(shuffled.paired,paired);
  assert.deepEqual(shuffled.pipeline,pipeline);
});

test('reject missing checks, early confirmations, unverified writes and duplicate matches',()=>{
  const current=agents.find(r=>!r.excluded&&r.writeMs);
  for(const patch of [{verified:false},{gapsOK:false},{savedMs:current.resultMs-1},
    {checkSentMs:current.checkedMs},{writeSentMs:current.resultMs},{scenario:'unknown'}]){
    assert.throws(()=>summary(agents.map(r=>r===current?{...r,...patch}:r),controls));
  }
  const rejected=agents.find(r=>r.status==='blocked');
  assert.throws(()=>summary(agents.map(r=>r===rejected?{...r,writeMs:1}:r),controls));
  assert.throws(()=>summary([...agents,current],controls));
});

test('seed study contains one correct submission per model, request and preload',()=>{
  execFileSync(process.execPath,[fileURLToPath(new URL('seed-run.mjs',import.meta.url)),'summary']);
});

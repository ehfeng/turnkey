import assert from 'node:assert/strict';
import test from 'node:test';
import {scenarios} from './client-study.mjs';
import {submissions,replayClient} from './client-replay.mjs';
import {readRows} from './input-summary.mjs';

test('pair every first submission with a control and retain the failed attempt',()=>{
  assert.equal(submissions.length,Object.keys(scenarios).length*4);
  const counts=readRows(new URL('./client-counts.jsonl',import.meta.url));
  assert.equal(submissions.length,counts.length);
  for(const arm of ['client','full'])for(const scenario of Object.keys(scenarios)){
    const pair=submissions.filter(r=>r.arm===arm&&r.scenario===scenario);
    assert.deepEqual(pair.map(r=>r.model).sort(),['sol','terra']);
    for(const row of pair){
      const metrics=counts.find(r=>r.arm===arm&&r.scenario===scenario&&r.model===row.model);
      assert.equal(metrics.outputs,row.retry?2:1);
      assert.equal(metrics.extra>0,!!row.firstAnswer);
    }
  }
});
for(const row of submissions)test([row.arm,row.model,row.scenario].join(' '),()=>replayClient(row));

// Compare a fixed mix with the same client-side validation in both arms.
// Usage: node client-summary.mjs [client-counts.jsonl]
import {fileURLToPath} from 'node:url';
import {readRows,median} from './input-summary.mjs';
import {scenarios,priorNames} from './client-study.mjs';
import {submissions,replayClient} from './client-replay.mjs';
import assert from 'node:assert/strict';

export async function score(rows){
  const scores=[];
  assert.equal(rows.length,submissions.length);
  assert.equal(rows.length,4*Object.keys(scenarios).length);
  for(const arm of ['full','client']){
    const trials=rows.filter(r=>r.arm===arm);
    for(const model of ['sol','terra'])for(const scenario of Object.keys(scenarios)){
      const matches=r=>r.arm===arm&&r.model===model&&r.scenario===scenario;
      const pair=trials.filter(matches),samples=submissions.filter(matches);
      assert.equal(pair.length,1);
      assert.equal(samples.length,1);
      const [row]=pair,[sample]=samples;
      assert.equal(row.outputs,sample.retry?2:1);
      assert.equal(row.extra>0,!!sample.firstAnswer);
      assert.equal(row.newTokens,row.prompt+row.command+row.extra);
      // Stop the comparison on any incorrect edit, missed guard, incorrect
      // answer or unrelated write. Never discard a failed path from the mix.
      await replayClient(sample);
    }
    const sum=fn=>trials.reduce((n,r)=>n+fn(r),0);
    const complete=sum(r=>r.newTokens);
    const conversation=new Set(['afterPreview',...priorNames('afterPreview')]);
    const saves=trials.filter(r=>scenarios[r.scenario].outcome==='saved'&&!priorNames(r.scenario).length);
    scores.push({arm,correct:trials.length,firstPass:sum(r=>Number(r.outputs===1)),
      outputs:sum(r=>r.outputs),newTokens:complete,perRequest:complete/trials.length,
      withoutRetry:sum(r=>r.prompt+r.command),replayTokens:sum(r=>r.replayTokens),
      perConversation:sum(r=>conversation.has(r.scenario)?r.newTokens:0)/2,
      medianInitialSave:median(saves.map(r=>r.newTokens)),
      direct:sum(r=>r.args+r.result),receiptOnly:sum(r=>r.shortArgs+r.receipt)});
  }
  return scores;
}

if(fileURLToPath(import.meta.url)===process.argv[1]){
  const rows=readRows(process.argv[2]??new URL('./client-counts.jsonl',import.meta.url));
  console.table(await score(rows));
}

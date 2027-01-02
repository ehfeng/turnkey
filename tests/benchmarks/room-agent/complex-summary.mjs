// Summarize both passes in recorded order, including every strict grading failure.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const file=process.argv[2]??new URL('./complex-observations.jsonl',import.meta.url);
const rows=readFileSync(file,'utf8').trim().split('\n').map(line=>JSON.parse(line));
const models=rows.every(r=>r.model==='sol')?['sol']:['sol','terra'], cases=['arrange','diagonal','study'], arms=['baseline','preload','prototype'];
const passSize=models.length*cases.length*arms.length;
assert.equal(rows.length,2*passSize);
assert.equal(new Set(rows.map(r=>r.id)).size,rows.length);
for(const [index,r] of rows.entries()){
  r.pass=Math.floor(index/passSize);
  r.replyMs=r.ms-r.receiptMs;
  assert.ok(r.prepareMs<=r.receiptMs&&r.receiptMs<=r.ms,r.id);
  assert.equal(r.correct,Object.values(r.checks).every(Boolean),r.id);
}
function median(values){
  assert.ok(values.length&&values.every(Number.isFinite));
  const sorted=values.toSorted((a,b)=>a-b),middle=Math.floor(values.length/2);
  return values.length%2?sorted[middle]:(sorted[middle-1]+sorted[middle])/2;
}
const keys=['receiptMs','ms','replyMs','steps','mcpCalls','handlerMs','toolOutputBytes','agentInputBytes'];
console.table([...(models.length===1?[]:['all']),...models,...cases].flatMap(group=>arms.map(arm=>{
  const runs=rows.filter(r=>r.arm===arm&&(group==='all'||r.model===group||r.scenario===group));
  const strict=runs.filter(r=>r.correct).length+'/'+runs.length;
  return {group,arm,strict,...Object.fromEntries(keys.map(k=>[k,+median(runs.map(r=>r[k])).toFixed(2)]))};
})));
const matched=[];
for(const pass of [0,1])for(const model of models)for(const scenario of cases){
  const runs=rows.filter(r=>r.pass===pass&&r.model===model&&r.scenario===scenario);
  assert.deepEqual(runs.map(r=>r.arm).sort(),arms);
  matched.push({scenario,...Object.fromEntries(runs.map(r=>[r.arm,r.ms]))});
}
console.table([['baseline','preload'],['baseline','prototype'],['preload','prototype']].flatMap(
  ([from,to])=>['all',...cases].map(group=>{
    const elapsed=matched.filter(r=>group==='all'||r.scenario===group).map(r=>r[from]-r[to]);
    return {from,to,group,faster:elapsed.filter(t=>t>0).length+'/'+elapsed.length,medianSavedMs:median(elapsed)};
  })));
for(const r of rows.filter(r=>!r.correct)){
  const failed=Object.keys(r.checks).filter(k=>!r.checks[k]);
  console.log(r.id,failed.join(','),r.outcome,r.reply);
}

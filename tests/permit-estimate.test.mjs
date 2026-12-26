import test from 'node:test';
import assert from 'node:assert/strict';
import {estimatePermit,validPermitGroup} from '../shared/permit-history.mjs';

const asOf='2030-06-28';
function estimate(rows,elapsedDays,homes) {
  const bins=rows.map(([days,completed,pending=0])=>({days,completed,pending}));
  const homeCount=homes ?? bins.reduce((n,b)=>n+b.completed+b.pending,0);
  return estimatePermit({bins,homeCount,asOf,elapsedDays});
}

test('an independent query can count same-day responses and conditions later waits on no response yet',()=>{
  const cases=[[0,2],[7,2],[9,2],[11,1],[13,2]];
  const result=estimate(cases);
  assert.deepEqual(result,{status:'estimated',activity:'first_response',elapsedDays:0,method:'kaplan_meier',
    sampleCount:9,completed:9,pending:0,asOf,remainingDays:{p10:0,p50:9,p90:13}});
  assert.deepEqual(estimate(cases,7).remainingDays,{p10:2,p50:4,p90:6});
  assert.equal(estimate(cases,7).sampleCount,5);
});

test('open cases stay at risk only through the last confirmed wait, including ties',()=>{
  const result=estimate([[24,0,3],[1,1,2],[10,3],[13,1]]);
  // Survival after the three response dates: 9/10, 36/70, 27/70.
  assert.deepEqual(result.remainingDays,{p10:1,p50:13,p90:null});
  assert.equal(result.pending,5);
  assert.equal(result.completed,5);
  const early=estimate([[1,0,5],[10,3],[13,2]]);
  assert.deepEqual(early.remainingDays,{p10:10,p50:10,p90:13});
});

test('small groups and thin conditional tails all return the same result as an empty group',()=>{
  assert.deepEqual(estimate([[6,5]],0,1),estimate([]));
  assert.deepEqual(estimate([[6,4,9]]),estimate([]));
  assert.deepEqual(estimate([[2,12],[3,4,12]],2),estimate([],2));
  for (const bad of [-1,0.5,36501,'2']) assert.throws(()=>estimate([],bad),RangeError);
});

test('only canonical group labels are accepted',()=>{
  const group={jurisdiction:'example-county',permitType:'residential',pathway:'standard'};
  assert.equal(validPermitGroup(group),true);
  for(const value of ['a'.repeat(65),'x--y','US','a/b','ab@c.de','-','',null,undefined,2])
    assert.equal(validPermitGroup({...group,pathway:value}),false);
});

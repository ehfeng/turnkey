import assert from 'node:assert/strict';
import {setImmediate as flush} from 'node:timers/promises';
import test from 'node:test';
import {roomEditContext} from '../../../server/room-edit-context.mjs';
import {evaluateTypedBatch,furnitureEditTypes} from '../../../server/project-edits.mjs';
import {spatialReport} from '../../../server/spatial-report.mjs';
import {roomId} from './complex-fixture.mjs';
import {hostedFixture} from './hosted-fixture.mjs';
import {inputCases} from './input-cases.mjs';
import {runProposal} from './spec-session.mjs';

const review='toward sofa table 450, turn bench 90, toward chair bench 600, gap sofa table 1250, gap bench chair 1800';
const types=new Map(Object.entries(furnitureEditTypes));

async function fixture(){
  const projectId='fixture',branch='draft',operationId='test-op';
  const revision={projectId,id:'seed',state:{...hostedFixture(),boards:{},viewer:{}}};
  const context=await roomEditContext({projectId,listBranches:()=>[{name:branch,headRevisionId:revision.id}],
    getRevision:()=>revision,relatedDecisions:()=>[]},{branch,roomId},{writer:true,names:new Set(['apply_project_edits'])});
  const events=[],checks=[],writes=[];
  const display=Object.fromEntries(['speculate','push','confirm','rollback'].map(name=>[name,()=>events.push(name)]));
  const evaluate=op=>{
    checks.push(op);
    const {state,issues,affectedObjectIds}=evaluateTypedBatch(types,revision.state,op,projectId);
    return {projectId,branch,baseRevisionId:revision.id,affectedObjectIds,
      ...spatialReport(state,op.queries,issues,revision.state)};
  };
  const save=op=>{
    writes.push(op);
    return {projectId,branch,revisionId:'saved',headRevisionId:'saved',affectedObjectIds:op.edits.map(e=>e.id)};
  };
  const run=options=>runProposal({revision,context,request:inputCases.arrange.request,agent:review,
    display,evaluate,save,operationId,isCurrent:()=>true,...options});
  return {run,revision,context,display,events,checks,writes,evaluate,save};
}

test('local rendering and hosted evaluation start together, then an independent review gates the pinned save',async()=>{
  const {events,checks,writes,run,display,evaluate,revision}=await fixture();
  const drawing=Promise.withResolvers(),host=Promise.withResolvers(),agent=Promise.withResolvers();
  const initial=structuredClone(revision.state);
  const result=run({agent:agent.promise,
    display:{...display,speculate:()=>{display.speculate();return drawing.promise;}},
    evaluate:async op=>{const response=evaluate(op);await host.promise;return response;}});
  await flush();
  assert.equal(checks.length,1);
  assert.deepEqual(events,['speculate']);
  host.resolve();
  await flush();
  assert.deepEqual(events,['speculate']);
  drawing.resolve();
  await flush();
  assert.deepEqual(events,['speculate','push']);
  assert.equal(writes.length,0);
  agent.resolve(review);
  const saved=await result;
  assert.equal(saved.saved,true);
  assert.equal(saved.context.revisionId,'saved');
  assert.deepEqual(events,['speculate','push','confirm']);
  const {queries,...batch}=checks[0];
  assert.equal(queries.length,2);
  assert.deepEqual(writes,[{...batch,operationId:'test-op',expectedHeadRevisionId:'seed'}]);
  assert.deepEqual(revision.state,initial);
});

test('a missed minimum blocks speculation and saving, while preview-only calls never write',async()=>{
  const {run,events,writes}=await fixture();
  const blocked=await run({request:inputCases.arrange.request.replace('1.25 m','1.351 m'),agent:review.replace('1250','1351')});
  assert.equal(blocked.status,'blocked');
  assert.equal(blocked.clearances[0].met,false);
  assert.deepEqual(events,[]);
  const preview=await run({save:undefined});
  assert.equal(preview.saved,false);
  assert.equal(preview.displayMode,'preview');
  assert.deepEqual(events,['speculate','push']);
  assert.deepEqual(writes,[]);
});

test('ambiguous request and empty review produce no proposal or service call',async()=>{
  const {run,events,checks,writes}=await fixture();
  const result=await run({request:'Move it over a little.',agent:null});
  assert.equal(result.status,'clarify');
  assert.deepEqual([events,checks,writes],[[],[],[]]);
});

test('disagreement, cancellation and losing freshness during review retract the checked preview',async()=>{
  for(const reason of ['disagreement','cancelled','stale']){
    const {run,events,writes}=await fixture();
    const agent=Promise.withResolvers();
    let current=true;
    const result=run({agent:agent.promise,isCurrent:()=>current});
    await flush();
    assert.deepEqual(events,['speculate','push']);
    if(reason==='cancelled'){
      agent.reject(Error('cancelled'));
      await assert.rejects(result,/cancelled/);
    }else{
      current=reason!=='stale';
      agent.resolve(reason==='disagreement'?review.replace('450','451'):review);
      assert.equal((await result).status,reason);
    }
    assert.deepEqual(events,['speculate','push','rollback']);
    assert.deepEqual(writes,[]);
  }
});

test('wrong scope, affected objects or clearance pairs cannot authorize a write',async()=>{
  for(const patch of [{projectId:'elsewhere'},{branch:'other'},{baseRevisionId:'moved'},{affectedObjectIds:['sofa']},{results:[]}]){
    const {run,evaluate,events,writes}=await fixture();
    await assert.rejects(run({evaluate:op=>({...evaluate(op),...patch})}));
    assert.deepEqual(events,['speculate','rollback']);
    assert.deepEqual(writes,[]);
  }
});

test('unknown, truncated and inconsistent clearance results retract speculation',async()=>{
  for(const change of [r=>{r.results[0].status='unknown';},r=>{r.truncated=true;},r=>{r.results[0].distanceMm++;},
    r=>{r.units='cm';},r=>{r.warnings.push({kind:'unknown'});},r=>{r.counts.issues=1;}]){
    const {run,evaluate,events,writes}=await fixture();
    const result=await run({evaluate:op=>{const response=evaluate(op);change(response);return response;}});
    assert.equal(result.saved,false);
    assert.deepEqual(events,['speculate','rollback']);
    assert.deepEqual(writes,[]);
  }
});

test('mutating a displayed snapshot cannot change the approved batch or saved result',async()=>{
  const {run,context,checks,writes}=await fixture();
  function mutate(value){
    value.edits[0].pose.xMm=999;
    value.context.furniture[0].xMm=888;
    value.context.revisionId='changed';
  }
  const saved=await run({display:{speculate:mutate,push:mutate,confirm:mutate}});
  assert.deepEqual(writes[0].edits,checks[0].edits);
  assert.equal(saved.context.revisionId,'saved');
  assert.equal(saved.context.furniture[0].xMm,1750);
  assert.equal(saved.edits[0].pose.xMm,1750);
  assert.equal(context.furniture[0].xMm,1300);
});

test('a stale revision fails before evaluating and a superseded receipt cannot replace a newer view',async()=>{
  const {run,revision,checks,events,save,writes}=await fixture();
  await assert.rejects(run({revision:{...revision,id:'older'}}));
  await assert.rejects(run({isCurrent:async()=>false}));
  assert.deepEqual([events,checks,writes],[[],[],[]]);
  let current=true;
  const late=await run({isCurrent:()=>current,save:op=>{current=false;return save(op);}});
  assert.equal(late.status,'superseded');
  assert.equal(writes.length,1);
  assert.deepEqual(events,['speculate','push']);
});

test('a lost response or inconsistent write receipt never confirms, retries or claims a rollback',async()=>{
  for(const fail of [true,false]){
    const {run,save,writes,events}=await fixture();
    await assert.rejects(run({save:op=>{
      const receipt=save(op);
      if(fail)throw Error('lost reply');
      return {...receipt,headRevisionId:'unrelated'};
    }}));
    assert.equal(writes.length,1);
    assert.deepEqual(events,['speculate','push']);
  }
});

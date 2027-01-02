import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {arms,sequence,replay} from './mixed-study.mjs';
import {openFixture} from './fixture.mjs';
import {mixedHome,dispatch,checkHosted} from './mixed-home.mjs';
const count=process.argv.includes('--tokens');
const enc=count?createRequire(import.meta.url)('js-tiktoken').getEncoding('o200k_base'):null;
const tokens=value=>enc?.encode(JSON.stringify(value)).length;
const rows=readFileSync(new URL('mixed-proposals.jsonl',import.meta.url),'utf8').trim().split('\n').map(s=>JSON.parse(s));
assert.equal(rows.length,arms.length*sequence.length*2);
for(const arm of arms) {
  const results=[];
  for(const scenario of sequence)for(const model of ['sol','terra']) {
    const row=rows.find(r=>r.arm===arm&&r.model===model&&r.scenario===scenario);
    assert.ok(row);
    const {input,...data}=await replay(row);
    const missed=arm==='intent'&&model==='terra'&&scenario==='add';
    assert.equal(data.passed,!missed,JSON.stringify({arm,model,scenario,...data}));
    assert.equal(data.saved,!missed&&scenario!=='tight');
    assert.equal(data.dispatched,data.saved);
    if(missed)assert.match(data.issue,/too wide.*650/);
    results.push({scenario,model,...data,prompt:tokens(input),command:tokens(row.proposal)});
  }
  const sum=(rows,k)=>rows.reduce((n,r)=>n+Number(r[k]),0);
  const total=rs=>sum(rs,'prompt')+sum(rs,'command');
  const errors=results.filter(r=>!r.passed);
  console.log(JSON.stringify({arm,correct:sum(results,'passed'),saves:sum(results,'saved'),
    dispatches:sum(results,'dispatched'),errors,...count&&{prompt:sum(results,'prompt'),command:sum(results,'command'),
      total:total(results),breakdown:sequence.map(s=>{
        const rs=results.filter(r=>r.scenario===s);
        return [s,total(rs),sum(rs,'command')];
      })}}));
}

// Offline replay of actual pilot proposals. A nudge starts on the revision
// returned by add. Other cases start from the common, unmodified home.
const pilot=readFileSync(new URL('mixed-pilot.jsonl',import.meta.url),'utf8').trim().split('\n').map(s=>JSON.parse(s));
assert.equal(pilot.length,sequence.length*2);
const seed=mixedHome();
let saves=0;
for(const model of ['sol','terra'])for(const task of sequence.filter(s=>s!=='tweak')){
  const env=openFixture(':memory:','oak',state=>{
    Object.assign(state,structuredClone(seed));
    delete state.records;
  });
  try {
    for(const scenario of task==='add'?['add','tweak']:[task]){
      const {proposal}=pilot.find(r=>r.model===model&&r.scenario===scenario);
      const before=env.state(),baseRevisionId=env.head();
      const command=dispatch(scenario,proposal,before);
      if(command){
        const result=await env.call(command.name,{...command.args,branch:'main',baseRevisionId,
          ...(scenario==='tweak'?{}:{expectedHeadRevisionId:baseRevisionId}),operationId:scenario});
        assert.equal(env.head(),result.revisionId);
        assert.deepEqual(env.revision().parentRevisionIds,[baseRevisionId]);
        if(scenario==='tweak')assert.deepEqual(result.clearances.map(r=>r.distanceMm),[150,150]);
        saves++;
      } else assert.equal(env.head(),baseRevisionId);
      checkHosted(scenario,before,env.state());
    }
  } finally {env.db.close();}
}
assert.equal(saves,10);
console.log(JSON.stringify({pilotReplay:pilot.length,saves,refused:pilot.length-saves}));

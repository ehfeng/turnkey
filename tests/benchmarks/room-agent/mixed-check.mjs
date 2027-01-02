import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {arms,sequence,replay} from './mixed-study.mjs';
import {openFixture} from './fixture.mjs';
import {mixedHome,dispatch,checkHosted} from './mixed-home.mjs';
import {join} from 'node:path';
import {parseArgs} from 'node:util';
import {requireSol} from './participant.mjs';

const {values:{tokens:count,archive,dir,arm:selected}}=parseArgs({options:{
  tokens:{type:'boolean'},archive:{type:'boolean'},dir:{type:'string'},arm:{type:'string'},
}});
assert.ok(!archive||!dir,'Archive replay uses the checked-in observations.');
assert.ok(!selected||(dir&&arms.includes(selected)),'Select a valid arm with --dir.');
const models=archive?['sol','terra']:['sol'];
const workflows=selected?[selected]:arms;
function observations(name){
  return readFileSync(new URL(name+'.jsonl',import.meta.url),'utf8').trim().split('\n')
    .map(s=>JSON.parse(s)).filter(r=>models.includes(r.model));
}
function readSolTrial(arm,scenario,index) {
  const path=join(dir,arm+'-sol-'+index+'.json');
  const row=JSON.parse(readFileSync(path,'utf8'));
  row.packet=JSON.parse(readFileSync(path+'.input','utf8'));
  requireSol(row.model);
  assert.equal(row.arm,arm);
  assert.equal(row.scenario,scenario);
  return row;
}
const enc=count?createRequire(import.meta.url)('js-tiktoken').getEncoding('o200k_base'):null;
const tokens=value=>enc?.encode(JSON.stringify(value)).length;
const rows=dir?workflows.flatMap(arm=>sequence.map((s,i)=>readSolTrial(arm,s,i))):observations(archive?'mixed-proposals':'sol-proposals');
assert.equal(rows.length,workflows.length*sequence.length*models.length);
for(const arm of workflows) {
  const results=[];
  for(const scenario of sequence)for(const model of models) {
    const row=rows.find(r=>r.arm===arm&&r.model===model&&r.scenario===scenario);
    assert.ok(row);
    const {input,...data}=await replay(row);
    if(dir){
      // Require the original, model-facing packet for fresh trials. Ignore
      // only the random ID generated when reopening a new in-memory seed.
      if(arm==='full')row.packet.room.revisionId=input.room.revisionId;
      assert.equal(JSON.stringify(row.packet),JSON.stringify(input),'The recorded task differs from the replay.');
    }
    if(dir){
      // Every new attempt is scored against the full oracle, including wrong saves.
      if(!data.passed)process.exitCode=1;
    }else{
      // Preserve the observed failures in the two immutable datasets.
      const rejected=archive&&arm==='intent'&&model==='terra'&&scenario==='add';
      const wrongSave=!archive&&arm==='compact'&&scenario==='add';
      assert.equal(data.passed,!rejected&&!wrongSave,JSON.stringify({arm,model,scenario,...data}));
      assert.equal(data.saved,!rejected&&scenario!=='tight');
      assert.equal(data.dispatched,data.saved);
      if(rejected)assert.match(data.issue,/too wide.*650/);
      if(wrongSave)assert.match(data.issue,/got 100\/100 mm/);
    }
    results.push({scenario,model,...data,prompt:tokens(input),command:tokens(row.proposal)});
  }
  const sum=(rows,k)=>rows.reduce((n,r)=>n+Number(r[k]),0);
  const total=rs=>sum(rs,'prompt')+sum(rs,'command');
  const errors=results.filter(r=>!r.passed);
  console.log(JSON.stringify({models,arm,correct:sum(results,'passed'),saves:sum(results,'saved'),
    dispatches:sum(results,'dispatched'),wrongSaves:sum(errors,'saved'),errors,...count&&{prompt:sum(results,'prompt'),command:sum(results,'command'),
      total:total(results),breakdown:sequence.map(s=>{
        const rs=results.filter(r=>r.scenario===s);
        return [s,total(rs),sum(rs,'command')];
      })}}));
}

// Offline replay of actual pilot proposals. A nudge starts on the revision
// returned by add. Other cases start from the common, unmodified home.
if(!dir) await checkPilot();
async function checkPilot(){
  const pilot=observations('mixed-pilot');
  assert.equal(pilot.length,sequence.length*models.length);
  const seed=mixedHome();
  let saves=0;
  for(const model of models)for(const task of sequence.filter(s=>s!=='tweak')){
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
  assert.equal(saves,models.length*(sequence.length-1));
  console.log(JSON.stringify({models,pilotReplay:pilot.length,saves,refused:pilot.length-saves}));
}

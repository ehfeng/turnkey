// node turn-counts.mjs [--json]
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {readRows} from './input-summary.mjs';

const models=['sol','terra'], scenarios=['arrange','diagonal','study'];
const arms=['baseline','preload','prototype'];
const editChecks=['historyOK','stateOK','poseOK','gapsOK','decisionOK'];

export function summary(rows){
  const passSize=models.length*scenarios.length*arms.length;
  assert.equal(rows.length,2*passSize);
  assert.equal(new Set(rows.map(r=>r.id)).size,rows.length,'Duplicate trial');
  // Each recorded pass has one of each workflow per model and scenario.
  for(let i=0;i<rows.length;i+=passSize){
    const pass=rows.slice(i,i+passSize);
    for(const model of models)for(const scenario of scenarios){
      const block=pass.filter(r=>r.model===model&&r.scenario===scenario);
      assert.deepEqual(block.map(r=>r.arm).sort(),arms,model+'/'+scenario);
    }
  }
  for(const r of rows){
    assert.ok(r.id&&r.reply.trim(),r.id);
    const tools=r.commands.split(' ').slice(1,-1);
    const edit=r.arm==='prototype'
      ?[r.scenario==='study'?'evaluate_room_edit':'apply_room_edit']
      :['evaluate_project_edits',...(r.scenario==='arrange'?['apply_project_edits']:[])];
    const reads=r.arm==='baseline'?['list_branches','read_room']:[];
    assert.equal(r.commands,['begin',...reads,...edit,'finish'].join(' '),r.id);
    assert.equal(tools.length,r.steps,r.id);
    // read_room joins two calls. Preloaded arms fetch one packet during begin.
    const calls=tools.reduce((n,tool)=>n+(tool==='read_room'?2:1),r.arm==='baseline'?0:1);
    assert.equal(calls,r.mcpCalls,r.id);
    for(const key of [...editChecks,'replyOK'])assert.equal(typeof r.checks[key],'boolean',r.id);
    assert.equal(r.correct,editChecks.every(k=>r.checks[k])&&r.checks.replyOK,r.id);
  }
  return ['all',...scenarios].flatMap(scenario=>arms.map(arm=>{
    const group=rows.filter(r=>r.arm===arm&&(scenario==='all'||r.scenario===scenario));
    const sum=k=>group.reduce((n,r)=>n+r[k],0);
    const toolSteps=sum('steps'),replies=group.length;
    return {scenario,arm,requests:group.length,toolSteps,replies,taskOutputs:toolSteps+replies,
      mcpCalls:sum('mcpCalls'),editsCorrect:group.filter(r=>editChecks.every(k=>r.checks[k])).length,
      strictCorrect:group.filter(r=>r.correct).length};
  }));
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  const report=summary(readRows(new URL('./complex-observations.jsonl',import.meta.url)));
  if(process.argv.includes('--json'))console.log(JSON.stringify(report));
  else{
    console.log('Task outputs count agent tool steps and one recorded reply per request. Excludes harness setup.');
    console.log('MCP calls include host reads. Strict correctness also requires the exact reply label and gap format.');
    console.table(report);
  }
}

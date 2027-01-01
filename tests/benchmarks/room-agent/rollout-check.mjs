import assert from 'node:assert/strict';
import test from 'node:test';
import {homeApp,connectRpc} from '../../fixtures/home-app.mjs';
import {hostedFixture} from './hosted-fixture.mjs';
import {submissions} from './client-replay.mjs';
import {advancePilot} from './rollout-run.mjs';

test('pilot relay checks approved branches through the account MCP route and refuses a changed transcript',async t=>{
  const {directory,env,login,request,settle}=homeApp(t);
  const cookie=await login('owner');
  const {project:{id:projectId}}=await directory.changeHome('owner','create',{name:'Room pilot',slug:'room-pilot',requestId:'seed'});
  env.ROOM_EDIT_PROJECTS=[projectId];
  const rpc=await connectRpc(request,cookie);
  async function call(name,args){
    const {result,error}=await(await rpc('tools/call',{name,arguments:{projectId,...args}})).json();
    assert.equal(error,undefined);
    assert.ok(!result.isError,result.content[0]?.text);
    return result.structuredContent;
  }
  const {revisionId:seed}=await call('initialize_project',{branch:'main',operationId:'seed',state:hostedFixture()});
  for(const model of ['sol','terra']){
    const branch='pilot-'+model;
    await call('create_branch',{name:branch,fromRevisionId:seed,operationId:'create-'+branch});
    const replies=[],input={projectId,branch,seed,model,replies};
    const scenarios=['blocked','arrange','follow','afterPreview'];
    const edits=[],reads=[];
    await assert.rejects(advancePilot({...input,branch:'main'}),/non-main/);
    for(;;){
      const step=await advancePilot(input);
      if(step.type==='done'){
        assert.deepEqual(step.results.map(r=>r.stage),scenarios);
        assert.deepEqual(step.results.map(r=>r.outcome),['unchanged','saved','preview','saved']);
        break;
      }
      if(step.type==='prompt'){
        assert.ok(!JSON.stringify(step.packet).includes(projectId));
        const scenario=scenarios[step.index-1];
        const {command}=submissions.find(r=>r.arm==='client'&&r.model===model&&r.scenario===scenario);
        replies.push(command);
      }else{
        assert.equal(step.type,'tool');
        assert.equal(step.args.projectId,projectId);
        if(step.name==='apply_room_edit'){
          assert.equal(step.args.branch,branch);
          edits.push(step.args);
        }
        if(step.name==='get_project_revision')reads.push(replies.length);
        replies.push(await call(step.name,step.args));
      }
    }
    assert.equal(edits.length,6);
    for(const i of [0,2,4])assert.deepEqual(edits[i+1],{...edits[i],receiptOnly:true});
    assert.equal(reads.length,3);

    const copy=structuredClone(input);
    copy.replies[reads[0]].state.design.instances[0].xMm++;
    await assert.rejects(advancePilot(copy),/seed/);
    const forged=structuredClone(input);
    forged.replies[reads.at(-1)].parentRevisionIds=[seed];
    await assert.rejects(advancePilot(forged),/revision/);
    const invalid=structuredClone(input);
    invalid.replies.find(row=>row.do).do[0].deg++;
    await assert.rejects(advancePilot(invalid),/authorized test case/);
  }
  await settle();
});

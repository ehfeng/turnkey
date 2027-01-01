import assert from 'node:assert/strict';
import {projectRoomContext} from 'turnkey/room-agent';
import {readRows} from './input-summary.mjs';
import {studyClient,scenarios,expected,priorNames} from './client-study.mjs';

export const submissions=readRows(new URL('client-submissions.jsonl',import.meta.url));

function checkReceipt(name,before,after,receipt,confirmation){
  const {poses,gaps,outcome}=scenarios[name];
  assert.equal(receipt.displayMode,outcome);
  assert.equal(receipt.saved,outcome==='saved');
  assert.equal(receipt.status,outcome==='unchanged'?'blocked':'pass');
  assert.deepEqual(receipt.edits.map(e=>[e.id,e.pose]),Object.entries(poses));
  const values=receipt.clearances.map(c=>[...c.instanceIds,c.minimumMm??null,c.distanceMm]);
  assert.deepEqual(values,gaps);
  const message={saved:'Changes saved.',preview:'Preview only. Nothing was saved.',unchanged:'Nothing was saved.'}[outcome];
  const words=gaps.map(([a,b,min,mm])=>a+'–'+b+' '+mm+' mm'+(mm<min?' (below the '+min+' mm minimum)':''));
  assert.equal(confirmation,message+(words.length===1?' The proposed gap was ':' The proposed gaps were ')+words.join(' and ')+'.');
  if(receipt.saved){
    assert.equal(receipt.revisionId,after.id);
    assert.deepEqual(after.parentRevisionIds,[before.id]);
    const state=structuredClone(before.state);
    for(const f of state.design.instances)Object.assign(f,poses[f.id]);
    assert.deepEqual(after.state,state);
  }else assert.deepEqual(after,before);
}

// Repeat each request with its own history. A separate, identical tool replay
// checks receiptOnly. It is deliberately outside the client path and counts.
export async function replayClient({arm,model,scenario,command,firstAnswer}){
  const full=arm==='full';
  const env=studyClient();
  try{
    await env.agent.preload();
    let previous,context=env.calls[0].result;
    for(const name of priorNames(scenario)){
      const row=submissions.find(r=>r.arm===arm&&r.model===model&&r.scenario===name);
      const {turn}=await env.prepare(name,previous,full);
      const before=env.current(),reply=await turn.submit(row.command);
      checkReceipt(name,before,env.current(),reply.result,reply.confirmation);
      previous=turn;
      context=reply.result.context;
    }
    const before=env.current(),n=env.calls.length;
    const {turn,prompt}=await env.prepare(scenario,previous,full);
    if(full)assert.deepEqual(prompt.context,context);
    else if(previous){
      assert.equal(prompt.previousOutcome,scenario==='follow'?'saved':'preview');
      assert.deepEqual(prompt.updatedPoses,scenario==='follow'?
        [{id:'sofa',xMm:1750},{id:'bench',yawDeg:90},{id:'chair',xMm:3700}]:[]);
      assert.equal(prompt.context,undefined);
    }else assert.ok(prompt.context.furniture.rows);
    if(firstAnswer){
      assert.equal(firstAnswer,'echoedPrompt');
      await assert.rejects(turn.submit(prompt),/Expected 1–16 actions/);
      assert.equal(env.calls.length,n);
      assert.deepEqual(env.current(),before);
    }
    const reply=await turn.submit(command);
    assert.equal(env.calls.filter(c=>c.name==='get_room_edit_context').length,1);
    const restart=await env.prepare(scenario);
    assert.ok(restart.prompt.context);
    const prompts={prompt,command};
    if(!expected[scenario]){
      assert.match(reply.question,/how (far|many millimeters).*bench toward the chair\?$/i);
      assert.equal(env.calls.length,n);
      assert.deepEqual(env.current(),before);
      return {...prompts,fresh:prompt};
    }
    assert.equal(env.calls.length,n+1);
    const {name,args,result}=env.calls.at(-1);
    assert.equal(name,scenarios[scenario].outcome==='preview'?'evaluate_room_edit':'apply_room_edit');
    assert.deepEqual({actions:args.actions,clearances:args.clearances},expected[scenario]);
    assert.equal(args.baseRevisionId,before.id);
    const after=env.current();
    checkReceipt(scenario,before,after,reply.result,reply.confirmation);
    const shortArgs={...args,receiptOnly:true};
    const receipt=await env.rpc(name,shortArgs);
    const {context:omitted,...short}=result;
    assert.deepEqual(receipt,result.status==='pass'?short:result);
    assert.deepEqual(env.current(),after);
    // For follow-ups construct the no-history control from the *pre-edit*
    // snapshot. The agent had no access to the control, just the actual prompt.
    const fresh=previous&&!full?{...restart.prompt,context:projectRoomContext(context)}:prompt;
    return {...prompts,fresh,args,shortArgs,result,receipt};
  }finally{env.close();}
}

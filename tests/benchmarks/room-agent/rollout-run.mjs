// Credential-free relay for a new synthetic hosted home. Feed a JSON transcript
// {projectId,seed,branch,model,replies:[]} on stdin. Append one structuredContent
// or agent command per emitted step. Only packet may be sent to participants.
// Never grant participants direct access to the authenticated transport.
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual as same} from 'node:util';
import {createRoomAgent} from 'turnkey/room-agent';
import {hostedFixture} from './hosted-fixture.mjs';
import {scenarios,expected} from './client-study.mjs';
import {requireSol} from './participant.mjs';

const stages=['blocked','arrange','follow','afterPreview'];
function check(ok,message){
  if(!ok)throw Error(message);
}
function verifyReceipt(stage,reply){
  const {outcome,poses,gaps}=scenarios[stage];
  const {result,confirmation}=reply;
  check(result?.displayMode===outcome&&result.saved===(outcome==='saved')&&
    result.status===(stage==='blocked'?'blocked':'pass'),'Incorrect save or preview outcome.');
  check(same(result.edits.map(e=>[e.id,e.pose]),Object.entries(poses)),'Unexpected proposed poses.');
  check(same(result.clearances.map(c=>[...c.instanceIds,c.minimumMm??null,c.distanceMm]),gaps),'Incorrect gap report.');
  const labels=gaps.map(([a,b,min,mm])=>a+'–'+b+' '+mm+' mm'+(mm<min?' (below the '+min+' mm minimum)':''));
  const prefix={saved:'Changes saved.',preview:'Preview only. Nothing was saved.',unchanged:'Nothing was saved.'}[outcome];
  check(confirmation===prefix+(labels.length===1?' The proposed gap was ':' The proposed gaps were ')+labels.join(' and ')+'.',
    'Missing or incorrect host confirmation.');
}

export async function runPilot({projectId,seed,branch,model},relay){
  requireSol(model);
  check([projectId,seed,branch].every(v=>typeof v==='string'&&v.trim().length>0)&&
    branch!=='main','Expected a dedicated test project and a non-main branch.');
  const tool=(name,args)=>relay({type:'tool',name,args:{projectId,...args}});
  const revision=revisionId=>tool('get_project_revision',{revisionId});
  const scope={projectId,branch,roomId:'sunroom'};
  let head=seed;
  async function verifyHead(){
    const result=await tool('list_branches',{includeAccess:true});
    const current=result.branches.find(b=>b.name===branch);
    check(result.projectId===projectId&&result.defaultBranch==='main'&&
      result.branches.find(b=>b.name==='main')?.headRevisionId===seed&&
      current?.headRevisionId===head&&current.canEdit===true,'Unexpected branch, access or head changed.');
  }
  await verifyHead();
  const base=await revision(seed);
  const fixture=hostedFixture();
  check(base.projectId===projectId&&base.id===seed&&base.parentRevisionIds.length===0&&
    Object.keys(fixture).every(k=>same(base.state[k],fixture[k])),'Expected a fresh hostedFixture seed.');
  const persisted=structuredClone(base.state);
  const readRoom=()=>tool('get_room_edit_context',{...scope,revisionId:head});
  const results=[];
  let active,dispatch,currentRoom,previous;
  const agent=createRoomAgent(async(name,args)=>{
    if(name==='get_room_edit_context'){
      currentRoom=await tool(name,args);
      check(currentRoom.relatedDecisions?.length===0&&!currentRoom.recordedDecisions?.length,'Unexpected decision in the test room.');
      return currentRoom;
    }
    // Never relay a model-generated candidate unless it matches this exact
    // synthetic test, including action order, both guards and the current base.
    check(!dispatch&&name===active.name&&same(args,active.args),'Proposal differs from the authorized test case.');
    dispatch={name,args};
    return tool(name,args);
  },()=>({...scope,revisionId:head,actor:'pilot-editor',canEdit:true,live:true,
    accessVersion:'writable',decisionVersion:'empty'}));
  // The test has one writer per branch. The relay polls room facts and access
  // around every command. It never uses the timer as a freshness guarantee.
  await agent.preload();
  for(const stage of stages){
    const {request,outcome,poses}=scenarios[stage];
    const save=outcome!=='preview';
    const intent=save?{operationId:'room-072-'+branch+'-'+model+'-'+stage}:{};
    active={name:save?'apply_room_edit':'evaluate_room_edit',
      args:{...scope,baseRevisionId:head,...intent,...expected[stage]}};
    dispatch=null;
    const turn=await agent.prepare({mode:save?'save':'preview',...intent,previous,
      requiredGaps:expected[stage].clearances});
    if(previous){
      const updates=stage==='follow'?[{id:'sofa',xMm:1750},{id:'bench',yawDeg:90},{id:'chair',xMm:3700}]:[];
      check(same(turn.packet.updatedPoses,updates)&&turn.packet.previousOutcome===(stage==='follow'?'saved':'preview'),
        'Expected persisted poses in a continuing conversation.');
    }else check(!!turn.packet.context,'A fresh conversation must include the room.');
    const packet={request,...turn.packet};
    const command=await relay({type:'prompt',index:results.length+1,packet});
    check(same(await readRoom(),currentRoom),'Context changed before dispatch.');
    const reply=await turn.submit(command);
    check(dispatch,'Missing proposal.');
    verifyReceipt(stage,reply);
    const {result,confirmation}=reply;
    const before=head;
    if(result.saved){
      head=result.revisionId;
      for(const f of persisted.design.instances)Object.assign(f,poses[f.id]);
    }
    // Replay the identical operation with compact presentation, including the
    // refusal. Verify its identity and that each save creates just one revision.
    const receipt=await tool(dispatch.name,{...dispatch.args,receiptOnly:true});
    const {context,...compact}=result;
    check(same(receipt,stage==='blocked'?result:compact),'Incorrect one-off receipt or replay.');
    await verifyHead();
    if(result.saved){
      const after=await revision(head);
      check(after.id===head&&after.projectId===projectId&&after.operationId===intent.operationId&&
        same(after.parentRevisionIds,[before])&&same(after.state,persisted),'Incorrect revision, parent or saved geometry.');
    }
    currentRoom=context;
    previous=stage==='blocked'?undefined:turn;
    results.push({stage,outcome,confirmation});
  }
  return {type:'done',model,results};
}

// Replay the recorded prefix locally. The next step alone is returned to the
// relay, so re-running the controller never repeats an earlier remote write.
export async function advancePilot(input){
  const {replies}=input;
  check(Array.isArray(replies),'Expected a local replies array.');
  let cursor=0,pending;
  try{
    const result=await runPilot(input,step=>{
      if(cursor<replies.length)return replies[cursor++];
      pending=step;
      throw Error('Next step');
    });
    check(cursor===replies.length,'Extra replies after verification.');
    return result;
  }catch(error){
    if(pending)return pending;
    throw error;
  }
}

if(fileURLToPath(import.meta.url)===process.argv[1]){
  const input=JSON.parse(readFileSync(0,'utf8'));
  console.log(JSON.stringify(await advancePilot(input)));
}

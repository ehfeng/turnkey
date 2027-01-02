// Local agent benchmark. Run setup before handing begin to a fresh participant.
// Sequential commands share only the isolated trial's SQLite database and JSON journal.
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {isDeepStrictEqual as equal} from 'node:util';
import {preloadRoomEdit,resumeRoomEdit} from 'turnkey/room-edit-session';
import {openFixture} from './fixture.mjs';
import {seed,cases,roomId,branch} from './complex-fixture.mjs';
import {requireSol} from './participant.mjs';

const [id,cmd,...args]=process.argv.slice(2);
if(!/^[a-z0-9-]{1,40}$/.test(id))throw Error('Use a fresh lowercase trial ID.');
const dir=join(tmpdir(),'turnkey-complex-'+id);
const path=join(dir,'room.sqlite'),journal=join(dir,'trial.json');
const encode=JSON.stringify, bytes=value=>Buffer.byteLength(encode(value));
const record=value=>writeFileSync(journal,encode(value));
if(cmd==='setup'){
  const [arm,scenario,requestedModel]=args;
  const model=requireSol(requestedModel);
  if(!['baseline','preload','prototype'].includes(arm)||!Object.hasOwn(cases,scenario))
    throw Error('Expected baseline|preload|prototype arrange|diagonal|study sol');
  mkdirSync(dir,{mode:0o700});
  record({id,arm,scenario,model,...await seed(path),events:[]});
  process.exit();
}
const trial=JSON.parse(readFileSync(journal));
if(cmd!=='report')requireSol(trial.model);
const {arm,events}=trial,scenario=cases[trial.scenario];
const prototype=arm==='prototype';
const started=Math.floor(performance.timeOrigin); // Include CLI startup, opening the project and fetching any context.
const env=openFixture(path);
const calls=[];
async function rpc(name,input){
  const start=performance.now();
  try{return await env.call(name,input);}
  finally{calls.push({name,ms:+(performance.now()-start).toFixed(2)});}
}
const common='Use room-local mm and degrees. Branch main, room sunroom. The host fills in project, branch, room where required, the exact observed revision and operation ID. Each command takes one quoted JSON argument if needed. Finish with finish saved|unchanged|preview followed by a quoted one-sentence user reply giving the outcome and both proposed gaps as whole mm, in order, with no thousands separators.';
const manual='Use evaluate_project_edits with {"edits":[{"type":"move_furniture","id":"ID","pose":{"xMm":0,"yMm":0,"yawDeg":0}}],"queries":[{"type":"clearance","instanceIds":["ID","ID"]}]}. Absolute poses, omit unchanged fields. Repeat array entries as needed. Only if asked to save, the complete check passes and all requested minimums are met, run apply_project_edits without arguments to save the exact checked batch.';
const relative='Use evaluate_room_edit for a hypothetical or apply_room_edit for a conditional save, which checks and saves together. Both take {"actions":[...],"clearances":[{"instanceIds":["ID","ID"],"minimumMm":0}]}. Include all pairs. Omit minimumMm if no minimum requested. Actions in order: {"type":"move_toward","id":"ID","targetId":"ID","distanceMm":0}, move_away with the same fields, {"type":"move_by","id":"ID","dxMm":0,"dyMm":0}, {"type":"rotate_by","id":"ID","degrees":0}. Use the requested numbers.';
async function step(){
  if((cmd==='begin')!==(!events.length)||events.at(-1)?.cmd==='finish')throw Error('Trial already started or closed');
  if(cmd==='begin'){
    const guide=arm==='baseline'?'Run list_branches then read_room (pinned room and edit documentation together). ':'';
    const context=arm==='baseline'?undefined:(await preloadRoomEdit(rpc,{projectId:env.projectId,branch,roomId})).context;
    if(context){trial.head=context.revisionId;trial.context=context;}
    return {request:scenario.request,instructions:guide+(prototype?relative:manual)+' '+common,context};
  }
  if(cmd==='finish'){
    const [outcome,...reply]=args;
    if(!['saved','unchanged','preview'].includes(outcome)||!reply.length)throw Error('Expected finish saved|unchanged|preview and quoted reply.');
    trial.outcome=outcome;
    trial.reply=reply.join(' ');
    return 'Recorded';
  }
  if(cmd==='list_branches'&&arm==='baseline'){
    const data=await rpc(cmd,{includeAccess:true});
    trial.head=data.branches.find(r=>r.name===branch)?.headRevisionId;
    return data;
  }
  const baseRevisionId=trial.head;
  if(!baseRevisionId)throw Error('Read the branch first.');
  if(cmd==='read_room'&&arm==='baseline'){
    const [room,docs]=await Promise.all([rpc('get_room_context',{roomId,revisionId:baseRevisionId}),
      rpc('get_model_documentation',{topic:'edits',revisionId:baseRevisionId})]);
    return {room,docs};
  }
  const input=args.length?JSON.parse(args[0]):{};
  const operationId='trial-'+id;
  if(!prototype&&cmd==='evaluate_project_edits'){
    const {edits,queries}=input;
    if(!Array.isArray(edits)||edits.some(e=>e.type!=='move_furniture'))throw Error('Only move_furniture is supported.');
    const result=await rpc(cmd,{edits,queries,branch,baseRevisionId});
    trial.candidate={edits,gaps:result.results,pass:result.status==='pass'&&!result.truncated};
    return result;
  }
  if(!prototype&&cmd==='apply_project_edits'){
    if(!trial.candidate?.pass)throw Error('A complete passing evaluation is required.');
    const edits=trial.candidate.edits;
    if(input.edits&&!equal(input.edits,edits))throw Error('Edits must match the checked batch.');
    return rpc(cmd,{branch,baseRevisionId,expectedHeadRevisionId:baseRevisionId,operationId,edits});
  }
  if(prototype&&['evaluate_room_edit','apply_room_edit'].includes(cmd)){
    const {actions,clearances}=input;
    const room=resumeRoomEdit(rpc,trial.context);
    const result=await (cmd==='apply_room_edit'?room.apply({operationId,actions,clearances}):room.evaluate({actions,clearances}));
    trial.candidate={edits:result.edits,gaps:result.clearances,requested:clearances,saved:result.saved};
    return result;
  }
  throw Error('Command not available in this trial.');
}

function report(){
  const {candidate,initial,base,outcome,reply}=trial;
  const current=env.revision();
  const expected=initial.map(i=>({...i,...scenario.poses[i.id]}));
  const proposed=structuredClone(initial);
  for(const edit of candidate?.edits??[]){
    const row=proposed.find(i=>i.id===edit.id);
    if(row)Object.assign(row,edit.pose);
  }
  const saved=scenario.outcome==='saved';
  const stateOK=equal(current.state.design.instances,saved?expected:initial);
  const historyOK=saved?equal(current.parentRevisionIds,[base])&&current.operationId==='trial-'+id:current.id===base;
  const poseOK=equal(expected,proposed);
  const gapsOK=scenario.gaps.every(([a,b,minimum,distance])=>{
    const pair=r=>{const ids=r.instanceIds??r.query?.instanceIds;return ids?.includes(a)&&ids.includes(b);};
    const gap=candidate?.gaps?.find(pair);
    return gap?.distanceMm===distance&&(!prototype||minimum===null||candidate?.requested?.find(pair)?.minimumMm===minimum);
  });
  const replyOK=outcome===scenario.outcome&&equal(
    Array.from(reply?.matchAll(/(\d+)\s*mm\b/gi)??[],m=>+m[1]),scenario.gaps.map(row=>row[3]));
  const decisionOK=!prototype||candidate?.saved===saved;
  const checks={historyOK,stateOK,poseOK,gapsOK,decisionOK,replyOK};
  const correct=Object.values(checks).every(Boolean);
  const receipt=events.findLast(e=>!e.error&&e.cmd!=='finish'&&e.cmd!=='begin');
  const first=events[0],last=events.at(-1);
  return {id,arm,model:trial.model,scenario:trial.scenario,correct,checks,
    ms:outcome?last.at-first.start:null,receiptMs:receipt?receipt.at-first.start:null,
    prepareMs:first?.at-first?.start,steps:events.filter(e=>!['begin','finish'].includes(e.cmd)).length,
    commands:events.map(e=>e.cmd+(e.error?'!':'')).join(' '),mcpCalls:events.flatMap(e=>e.calls).length,
    handlerMs:+events.flatMap(e=>e.calls).reduce((s,c)=>s+c.ms,0).toFixed(1),
    initialBytes:first?.outputBytes,toolOutputBytes:events.reduce((s,e)=>s+e.outputBytes,0),
    agentInputBytes:events.reduce((s,e)=>s+e.inputBytes,0),outcome,reply};
}
try {
  if(cmd==='report')console.log(encode(report()));
  else {
    let output;
    try{output=await step();}catch(err){output={error:err.message};}
    const line=encode(output);
    events.push({cmd,calls,start:started,at:Date.now(),inputBytes:bytes(args),
      outputBytes:Buffer.byteLength(line),error:output.error});
    record(trial);
    console.log(line);
  }
} finally {env.db.close();}

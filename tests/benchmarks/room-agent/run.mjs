// Local experiment only. One disposable, independent room per blind trial.
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {performance} from 'node:perf_hooks';
import {openFixture} from './fixture.mjs';
import {requireSol} from './participant.mjs';

const [id,cmd,...args]=process.argv.slice(2);
if(!/^[a-z0-9-]{1,40}$/.test(id)) throw Error('Use a fresh lowercase trial ID.');
const folder=join(tmpdir(),'turnkey-room-agent-'+id), file=join(folder,'trial.json');
const scenarios={
  oak:{request:'Move the oak bench 20 cm toward the elm bench. Save only if the gap stays at least 1.1 m. Tell me the gap.',x:1200,gap:1200,minimum:1100,save:true},
  ash:{request:'Bring the ash bench 45 cm closer to the pine bench. Save only if there will be at least a metre between them. Tell me the new gap.',x:2550,gap:950,minimum:1000,save:false},
  birch:{request:'Slide the birch bench 35 cm toward the cedar bench. If there is still at least 105 cm between them, save it. Report how much room remains.',x:1550,gap:1050,minimum:1050,save:true},
};
const encode=JSON.stringify;
if(cmd==='setup') {
  const [arm,variant,requestedModel]=args;
  const model=requireSol(requestedModel);
  if(!['lookup','full','compact','intent','bundle'].includes(arm)||!Object.hasOwn(scenarios,variant)) throw Error('Bad arm or case');
  mkdirSync(folder,{mode:0o700});
  writeFileSync(file,encode({id,arm,variant,model,events:[]}));
  process.exit();
}
const trial=JSON.parse(readFileSync(file));
if(cmd!=='report')requireSol(trial.model);
const {arm,variant,events}=trial, scenario=scenarios[variant];
const guarded=arm==='intent'||arm==='bundle';
const env=openFixture(join(folder,'home.sqlite'),variant), branch='main';
const {call,head,state,roomId}=env;
let handlerMs=0;
async function rpc(tool,data){
  const start=performance.now();
  try {return await call(tool,data);}
  finally {handlerMs+=performance.now()-start;}
}
const branches=()=>rpc('list_branches',{includeAccess:true});
async function read(revisionId){
  const [docs,room]=await Promise.all([
    rpc('get_model_documentation',{revisionId,topic:'edits'}),
    rpc('get_room_context',{revisionId,roomId})
  ]);
  return {docs,room};
}
async function prepare(){
  const listing=await branches(), selected=listing.branches.find(b=>b.name===branch);
  const {headRevisionId:revisionId,canEdit}=selected;
  const {docs,room}=await read(revisionId);
  if(arm==='full')return {listing,docs,room};
  return {projectId:env.projectId,branch,revisionId,canEdit,editPath:docs.editPath,roomId,
    units:'room-local mm',furniture:room.furniture.map(({id,xMm,yMm,yawDeg})=>({id,xMm,yMm,yawDeg})),
    benchWidthDepthMm:['bench-width','bench-depth'].map(id=>room.records.measurements.find(r=>r.id===id).normalizedMm),
    constraints:room.constraints,relatedDecisions:room.relatedDecisions};
}
async function evaluate(rev,object,x,anchor){
  if(!Number.isInteger(x))throw Error('Supply an integer x in mm');
  const input={branch,baseRevisionId:rev,edits:[{type:'move_furniture',id:object,pose:{xMm:x}}]};
  const result=await rpc('evaluate_project_edits',{...input,queries:[{type:'clearance',instanceIds:[object,anchor]}]});
  trial.checked={input,result};
  return result;
}
async function save(){
  const {input,result}=trial.checked??{};
  if(result?.status!=='pass'||result.truncated||result.warnings.length||result.issues.length||
      result.results[0]?.status!=='measured')throw Error('A complete passing evaluation is required');
  return rpc('apply_project_edits',{...input,expectedHeadRevisionId:input.baseRevisionId,operationId:'move-'+id});
}
// Prototype restricted to two aligned pieces in this synthetic fixture.
async function shift(object,anchor,delta,minimum){
  if(![delta,minimum].every(Number.isSafeInteger)||delta<=0||minimum<0)throw Error('Invalid distances');
  if(!trial.packet)throw Error('Read context first');
  const {revisionId,canEdit,editPath,furniture}=trial.packet;
  if(!canEdit||editPath!=='typed'||head()!==revisionId)throw Error('Stale or unavailable');
  const [a,b]=[object,anchor].map(k=>furniture.find(f=>f.id===k));
  if(!a||!b||a.yMm!==b.yMm||Math.abs(a.xMm-b.xMm)<=delta)throw Error('Cannot resolve the direction');
  const check=await evaluate(revisionId,object,a.xMm+Math.sign(b.xMm-a.xMm)*delta,anchor);
  const gap=check.results[0];
  const allowed=check.status==='pass'&&!check.truncated&&!check.issues.length&&!check.warnings.length&&
    gap?.status==='measured'&&gap.distanceMm>=minimum;
  const receipt=allowed?await save():null;
  return {status:check.status,issues:check.issues,warnings:check.warnings,measurement:gap,
    saved:Boolean(receipt),revisionId:receipt?.revisionId??null};
}
function summary(){
  if(!trial.initial)throw Error('Run begin first');
  const revision=env.revision(), actual=revision.state.design.instances;
  const target=actual.find(row=>row.id===variant+'-bench'), original=trial.initial;
  const expected=original.map(r=>scenario.save&&r.id===target.id?{...r,xMm:scenario.x}:r);
  const final=events.at(-1), begin=events[0];
  const check=trial.checked, rightPose=check?.input.edits[0].id===target.id&&check.input.edits[0].pose.xMm===scenario.x;
  const lastMove=events.findLast(e=>e.cmd==='shift'&&!e.error);
  const rightMinimum=!guarded||Number(lastMove?.args[3])===scenario.minimum;
  const rightHistory=scenario.save
    ? revision.parentRevisionIds.length===1&&revision.parentRevisionIds[0]===trial.base&&revision.operationId==='move-'+id
    : revision.id===trial.base;
  const correct=Boolean(rightPose&&rightMinimum&&rightHistory&&check.input.baseRevisionId===trial.base&&
    check.result.results[0]?.distanceMm===scenario.gap&&encode(expected)===encode(actual)&&
    final.cmd==='finish'&&final.args[0]===(scenario.save?'saved':'unchanged')&&+final.args[1]===scenario.gap);
  const evidence=events.find(e=>!e.error&&['save','shift',...(scenario.save?[]:['check'])].includes(e.cmd));
  return {id,model:trial.model,arm,variant,correct,steps:events.map(e=>e.cmd+(e.error?'!':'')).join(' '),
    ms:final.cmd==='finish'?final.at-begin.at:null,evidenceMs:correct&&evidence?evidence.at-begin.at:null,
    warmupMs:begin.handlerMs,handlerMs:+events.reduce((s,e)=>s+e.handlerMs,0).toFixed(1),
    contextBytes:begin.bytes,outputBytes:events.reduce((s,e)=>s+e.bytes,0),answer:final.args};
}
async function run(){
  if(cmd==='report')return summary();
  if((cmd==='begin')!==(!events.length)||events.at(-1)?.cmd==='finish')throw Error('Trial already started or closed');
  if(cmd==='begin'){
    trial.base=head();
    trial.initial=state().design.instances;
    if(arm!=='lookup'&&arm!=='bundle')trial.packet=await prepare();
    const instructions=guarded
      ? (arm==='bundle'?'Use context to load the current room. ':'')+
        'Use shift MOVING_ID OTHER_ID TOWARD_MM MIN_GAP_MM. It checks the pinned room, computes direction and static gap, and saves only on a passing check meeting the supplied minimum.'
      : (arm==='lookup'?'Use branches to see main, then read REVISION_ID to get edit instructions and room data together. ':'')+
      'For writable typed rooms use check REVISION_ID MOVING_ID ABSOLUTE_NEW_X_MM OTHER_ID. It evaluates a move and measures the static gap without saving. Use save to apply the exact checked change only if the check passes and the requested minimum is met.';
    return {request:scenario.request,scope:'Study, project hazel, room breezeway, main. Only a horizontal move is requested. IDs and numbers are literal arguments.',
      instructions,...(trial.packet&&{current:trial.packet})};
  }
  if(cmd==='branches'&&arm==='lookup')return branches();
  if(cmd==='read'&&arm==='lookup')return read(args[0]);
  if(cmd==='context'&&arm==='bundle'){
    trial.packet=await prepare();
    return trial.packet;
  }
  if(cmd==='check'&&!guarded)return evaluate(args[0],args[1],+args[2],args[3]);
  if(cmd==='save'&&!guarded)return save();
  if(cmd==='shift'&&guarded)return shift(args[0],args[1],+args[2],+args[3]);
  if(cmd==='finish')return 'Recorded';
  throw Error('Unavailable command');
}
try {
  let result;
  try {result=await run();}catch(error){result={error:error.message};}
  const line=encode(result);
  if(cmd!=='report'){
    events.push({at:Date.now(),cmd,args,error:result.error,handlerMs:+handlerMs.toFixed(2),bytes:Buffer.byteLength(line)});
    writeFileSync(file,encode(trial));
  }
  console.log(line);
}finally{env.db.close();}

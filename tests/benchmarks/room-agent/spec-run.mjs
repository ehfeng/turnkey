// node spec-run.mjs DIR ID. Use hosted-run.mjs for the participant and relay
// CLIs. The participant sees only the request, context and short syntax.
import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {roomEditContext} from '../../../server/room-edit-context.mjs';
import {createFrameMeter} from './hosted-frames.mjs';
import {roomId} from './complex-fixture.mjs';
import {intro,parseEdit} from './input-variants.mjs';
import {specCases,keys} from './spec-cases.mjs';
import {runProposal} from './spec-session.mjs';
import {requireSol} from './participant.mjs';

const [root,id]=process.argv.slice(2);
assert.ok(id&&/^[a-z0-9-]+$/.test(id));
const dir=join(root,id);
async function send(file,data){
  const path=join(dir,file);
  await writeFile(path+'.tmp',JSON.stringify(data),{mode:0o600,flag:'wx'});
  await rename(path+'.tmp',path);
}
async function receive(name){
  const until=Date.now()+180000;
  while(Date.now()<until){
    try{return JSON.parse(await readFile(join(dir,name),'utf8'))}
    catch(error){if(error.code!=='ENOENT')throw error}
    await pause(4);
  }
  throw Error('Waiting for '+name);
}

const {revision,branches,decisions,editPath,plan}=JSON.parse(await readFile(join(root,'setup.json'),'utf8'));
const {model,branch,scenario,race}=plan.find(t=>t.id===id);
requireSol(model);
assert.ok(!race,'Expected a solo Sol trial.');
const fixture=specCases[scenario];
assert.equal(editPath,'typed');
assert.notEqual(branch,'main');
const current=branches.find(b=>b.name===branch);
const isCurrent=()=>current.canEdit===true&&current.headRevisionId===revision.id;
assert.ok(isCurrent());
const context=await roomEditContext({projectId:revision.projectId,listBranches:()=>branches,
  getRevision:()=>revision,relatedDecisions:()=>decisions},{branch,roomId},
  {writer:true,names:new Set(['apply_project_edits'])});
const packet=intro(context,fixture.request,'full','short');
packet.instructions+=' If an essential measurement is ambiguous, submit the single word clarify and finish with one question.';
await mkdir(dir,{mode:0o700});
const meter=await createFrameMeter({dir});
let replied=false;
try{
  await meter.prepare(context);
  await send('variant',true);
  await send('intro',packet);
  const start=await receive('start');
  const row={id,model,scenario};
  function mark(name,value){
    row[name+'Ms']=Date.now()-start;
    row[name]=value;
  }
  async function relay(kind,args){
    row[kind+'SentMs']=Date.now()-start;
    await send(kind+'.request',args);
    const response=await receive(kind+'.response');
    if(response.error)throw Error(response.error);
    row[kind+'Ms']=response.elapsed;
    row[kind+'ReturnedMs']=response.at-start;
    return response.data;
  }

  const agent=receive('submission-1').then(({raw,at})=>{
    row.agentMs=at-start;
    return raw.trim()==='clarify'?null:raw;
  });
  const result=await runProposal({revision,context,request:fixture.request,agent,
    mark,display:meter,isCurrent,operationId:'spec-'+id,evaluate:args=>relay('check',args),
    save:fixture.outcome==='saved'?args=>relay('write',args):undefined});
  const raw=await agent;
  // Only score the final result. No expected pose or command is provided to
  // either route. A separate authenticated relay also restricts fixture writes.
  assert.deepEqual(raw===null?null:parseEdit(raw,'short',context),keys[scenario]);
  assert.equal(result.status,{saved:'pass',unchanged:'blocked',clarify:'clarify'}[fixture.outcome]);
  assert.equal(result.saved,fixture.outcome==='saved');
  const gaps=result.clearances.map(g=>[...g.instanceIds,g.minimumMm,g.distanceMm]);
  assert.deepEqual(gaps,fixture.gaps);
  if(result.saved)assert.deepEqual(Object.fromEntries(result.edits.map(e=>[e.id,e.pose])),fixture.poses);
  else await meter.unchanged();
  Object.assign(row,{status:result.status,saved:result.saved,gaps:gaps.map(g=>g[3]),agentMatched:true});
  await send('receipt',result);
  await send('result-1',{saved:result.saved,status:result.status,clearances:result.clearances});
  replied=true;
  const {at,reply}=await receive('finish');
  Object.assign(row,{reply,answerMs:at-start});
  if(result.saved){
    await meter.reply(result);
    const {proposedAt,pushAt,visibleAt,confirmAt,savedAt,controlAt,speculateAt,frameCount}=await meter.report();
    for(const [name,value] of Object.entries({speculateAt,proposedAt,pushAt,checkedAt:visibleAt,confirmAt,savedAt,controlAt}))
      if(value!==undefined)row[name.replace('At','Ms')]=Math.round(value-start);
    row.firstMs=row.proposedMs??row.checkedMs;
    row.frameCount=frameCount;
    assert.equal(row.compiled,proposedAt!==undefined);
  }
  await send('report',row);
  console.log(JSON.stringify(row));
}catch(error){
  if(!replied)await send('result-1',{error:'Trial stopped. Do not retry.'});
  throw error;
}finally{await meter.close()}

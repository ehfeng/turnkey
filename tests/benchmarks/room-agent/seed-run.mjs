// Local command generation only. No connector or project writes.
// node seed-run.mjs DIRECTORY TRIAL seed|begin|edit [JSON]
// node seed-run.mjs DIRECTORY collect
// node seed-run.mjs summary
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {median,readRows} from './input-summary.mjs';
import {requireSol} from './participant.mjs';

const at=Date.now(),[root,id,stage,...args]=process.argv.slice(2);
const example=`Use the current room directly. Resolve IDs and units once. Send one ordered batch with every minimum. Leave calculations and checks to the host. Clarify missing targets or ambiguous directions. Use only the confirmed outcome in a reply.
Example for a different room, in mm and degrees. Slide stool 35 cm toward desk, rotate rug -90 degrees, then slide lamp 0.2 m toward stool. Require 1 m between stool and desk and 80 cm between lamp and stool.
{"do":[["stool","desk",350],["rug",-90],["lamp","stool",200]],"gaps":[["stool","desk",1000],["lamp","stool",800]]}`;
const arms=['grammar','skill','example'],scenarios=['arrange','aisles','corner'];
const archivedPlan=Array.from({length:18},(_,i)=>{
  const round=Math.floor(i/3),slot=i%3;
  return {id:'p'+(901+i),model:round%2?'terra':'sol',scenario:scenarios[Math.floor(round/2)],
    arm:arms[(slot+round)%3]};
});
const plan=archivedPlan.filter(row=>row.model==='sol');
const load=async name=>JSON.parse(await readFile(join(root,name),'utf8'));
const save=(name,value)=>writeFile(join(root,name),JSON.stringify(value),{flag:'wx',mode:0o600});
if(id==='collect'){
  for(const row of plan)console.log(JSON.stringify({...row,...await load(row.id+'/report')}));
}else if(root==='summary'&&(!id||id==='--archive')){
  const observations=readRows(new URL('seed-observations.jsonl',import.meta.url));
  assert.equal(observations.length,archivedPlan.length);
  for(const [i,obs] of observations.entries()){
    const {editMs,correct,editBytes,seedBytes,...rest}=obs;
    assert.deepEqual(rest,archivedPlan[i]);
    assert.ok(correct===true&&[editMs,editBytes,seedBytes].every(x=>Number.isInteger(x)&&x>0));
  }
  const groups=id==='--archive'?['both','sol','terra']:['sol'];
  for(const model of groups)for(const arm of arms){
    const matches=observations.filter(r=>r.arm===arm&&(model==='both'||r.model===model));
    const diffs=matches.map(r=>observations.find(b=>b.model===r.model&&b.scenario===r.scenario&&b.arm==='grammar').editMs-r.editMs);
    console.log({model,arm,n:matches.length,medianMs:median(matches.map(r=>r.editMs)),savedMs:median(diffs),wins:diffs.filter(x=>x>0).length});
  }
}else{
  const row=archivedPlan.find(row=>row.id===id);
  assert.ok(row,'Unknown seed trial ID');
  requireSol(row.model);
  const {arm,scenario}=row;
  if(stage==='edit'){
    const start=await load(id+'/start');
    const {expectedInputs}=await import('./input-cases.mjs');
    const {parseCommand}=await import('./save-commands.mjs');
    const raw=args.join(' '),packet=await load(id+'/packet');
    let correct=false;
    try{correct=isDeepStrictEqual(parseCommand(raw,'tuples',packet.context),expectedInputs[scenario]);}catch{}
    await save(id+'/report',{editMs:at-start,correct,editBytes:Buffer.byteLength(raw),seedBytes:packet.bytes});
    console.log('Recorded');
  }else if(stage==='begin'){
    const {request,context}=await load(id+'/packet');
    await save(id+'/start',Date.now());
    console.log(JSON.stringify({request,context}));
  }else{
    assert.equal(stage,'seed');
    const {roomEditContext}=await import('../../../server/room-edit-context.mjs');
    const {hostedFixture}=await import('./hosted-fixture.mjs');
    const {commandPacket}=await import('./save-commands.mjs');
    const {inputCases}=await import('./input-cases.mjs');
    const room=await roomEditContext({
      projectId:'test',listBranches:()=>[{name:'trial',headRevisionId:'seed'}],
      getRevision:()=>({state:hostedFixture()}),relatedDecisions:()=>[],
    },{branch:'trial',roomId:'sunroom'},{writer:true,names:new Set(['apply_project_edits'])});
    const {request,context,instructions}=commandPacket(room,inputCases[scenario].request,'tuples');
    const guidance=arm==='skill'?await readFile(new URL('../../../skills/turnkey-design/SKILL.md',import.meta.url),'utf8'):arm==='example'?example:'';
    const seed=[guidance,'Local simulation. Scope and access are already verified. Only use the provided CLI. Submit the structured command only. No remote work.',instructions.split('Then run finish')[0].trim()].filter(Boolean).join('\n');
    await mkdir(join(root,id),{mode:0o700});
    await save(id+'/packet',{request,context,bytes:Buffer.byteLength(seed)});
    console.log(seed);
  }
}

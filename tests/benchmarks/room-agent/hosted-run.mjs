// Bench-only transport for a private synthetic home on a pre-room-edit host.
// A separate authenticated runner forwards the two ordinary project tools.
// No credentials, scripts or arbitrary tool names cross this file boundary.
import assert from 'node:assert/strict';
import {readFile,writeFile,rename,mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as pause} from 'node:timers/promises';
import {isDeepStrictEqual as equal} from 'node:util';

const [root,id,cmd,...args]=process.argv.slice(2);
if(!/^[a-z0-9-]+$/.test(id))throw Error('Use a trial ID.');
const dir=join(root,id);
async function send(file,data) {
  const path=join(dir,file);
  await writeFile(path+'.tmp',JSON.stringify(data),{mode:0o600,flag:'wx'});
  await rename(path+'.tmp',path);
}
async function receive(file,limit=180000) {
  const until=Date.now()+limit;
  while(Date.now()<until) {
    try{return JSON.parse(await readFile(join(dir,file),'utf8'));}
    catch(e){if(e.code!=='ENOENT')throw e;}
    await pause(6);
  }
  throw Error('Timed out waiting for '+file);
}
const print=data=>console.log(JSON.stringify(data));
if(cmd==='begin'){
  const intro=await receive('intro');
  await writeFile(join(dir,'start'),JSON.stringify(Date.now()),{flag:'wx',mode:0o600});
  print(intro);
}else if(cmd==='edit'){
  await send('edit',{input:JSON.parse(args[0]),at:Date.now()});
  print(await receive('receipt'));
}else if(cmd==='finish'){
  await send('finish',{reply:args.join(' '),at:Date.now()});
  console.log('Recorded');
}else if(cmd==='check'||cmd==='write'){
  print(await receive(cmd+'.request'));
}else if(cmd==='measure'){
  await mkdir(dir,{mode:0o700});
  try{await measure();}
  catch(error){
    await send('receipt',{error:error.message}).catch(()=>{});
    throw error;
  }
}else throw Error('Invalid step');

async function measure(){
  const {createFrameMeter}=await import('./hosted-frames.mjs');
  const {cases,roomId}=await import('./complex-fixture.mjs');
  const {resumeRoomEdit}=await import('turnkey/room-edit-session');
  const {roomEditContext}=await import('../../../server/room-edit-context.mjs');
  const {roomBatch,checkRoomClearances}=await import('../../../server/room-edits.mjs');
  const {validateToolArguments}=await import('../../../server/project-api.mjs');
  const {roomEditTools}=await import('../../../server/room-edit-tools.mjs');
  const {revision,branches,decisions,editPath,plan}=JSON.parse(await readFile(join(root,'setup.json'),'utf8'));
  const {branch,model,scenario,progressive=false}=plan.find(row=>row.id===id);
  const {projectId,id:baseRevisionId,state}=revision;
  assert.equal(editPath,'typed');
  const current=branches.find(row=>row.name===branch);
  assert.equal(current.headRevisionId,baseRevisionId);
  assert.equal(current.canEdit,true);
  const context=await roomEditContext({projectId,listBranches:()=>branches,getRevision:()=>revision,
    relatedDecisions:()=>decisions},{branch,roomId},{writer:true,names:new Set(['apply_project_edits'])});
  const fixture=cases[scenario];
  const save=fixture.outcome==='saved';
  assert.equal(save,branch!=='main');
  const meter=await createFrameMeter({dir});
  try{
    await meter.prepare(context);
    await send('intro',{request:fixture.request,context,
      instructions:'Run edit with one quoted JSON object {"actions":[...],"clearances":[{"instanceIds":["ID","ID"],"minimumMm":0}]}. '+
        'Include both pairs in order. Omit minimumMm when no minimum is given. '+
        'Use actions {"type":"move_toward","id":"ID","targetId":"ID","distanceMm":100} or {"type":"rotate_by","id":"ID","degrees":90}. '+
        'The host binds the room, revision and requested preview or conditional save. Use whole mm. '+
        'Then run finish with one quoted sentence giving outcome and both gaps, with mm after each.'});
    const start=await receive('start');
    const {input,at:editAt}=await receive('edit');
    const scope={projectId,branch,baseRevisionId};
    const schema=roomEditTools.find(([name])=>name==='evaluate_room_edit')[2];
    validateToolArguments({...input,...scope,roomId},schema);
    const {edits,queries}=roomBatch(state,{...input,roomId});
    const {data:evaluation,at:checkedAt,elapsed:checkMs}=await call('check',{...scope,edits,queries});
    assert.equal(evaluation.baseRevisionId,baseRevisionId);
    assert.equal(evaluation.projectId,projectId);
    assert.deepEqual(evaluation.results.map(r=>r.query),queries);
    const checked=checkRoomClearances(evaluation,input.clearances);
    assert.equal(checked.status,'pass');
    const gaps=checked.clearances.map(row=>row.distanceMm);
    const pairsOK=fixture.gaps.every(([a,b,min],i)=>{
      const gap=checked.clearances[i];
      return gap?.instanceIds.includes(a)&&gap.instanceIds.includes(b)&&(gap.minimumMm??null)===min;
    });
    assert.ok(pairsOK&&gaps.length===2,'Required checks missing');
    const preview={...scope,roomId,edits,...checked,context,saved:false,displayMode:'preview'};
    let resultAt=checkedAt,writeMs=0;
    const operationId='frame-'+id;
    async function commit(){
      assert.ok(save&&branch!=='main');
      const op={...scope,operationId,expectedHeadRevisionId:baseRevisionId,edits};
      const receipt=await call('write',op);
      resultAt=receipt.at;
      writeMs=receipt.elapsed;
      const saved=receipt.data;
      assert.equal(saved.projectId,projectId);
      assert.equal(saved.branch,branch);
      assert.ok(saved.revisionId&&saved.revisionId!==baseRevisionId&&saved.revisionId===saved.headRevisionId);
      assert.ok(edits.every(e=>saved.affectedObjectIds.includes(e.id)));
      // A pinned save of the identical evaluated batch confirms the poses.
      // Never draw the candidate as saved while the write is outstanding.
      const furniture=context.furniture.map(item=>({...item,...edits.find(e=>e.id===item.id)?.pose}));
      return {...preview,...saved,saved:true,displayMode:'saved',context:{...context,revisionId:saved.revisionId,furniture}};
    }
    let receivedAt,result;
    if(progressive){
      // The live 0.70 service has separate evaluate and save calls. Bind the
      // host SDK to the checked response above and the exact proposed batch.
      const room=resumeRoomEdit(async (tool,request)=>{
        assert.deepEqual(request.actions,input.actions);
        assert.deepEqual(request.clearances,input.clearances);
        assert.equal(request.baseRevisionId,baseRevisionId);
        if(tool==='evaluate_room_edit')return preview;
        assert.equal(tool,'apply_room_edit');
        assert.equal(request.operationId,operationId);
        return commit();
      },context);
      const updates=[];
      receivedAt=Date.now();
      result=await room.applyWithPreview({...input,operationId},value=>{
        updates.push(value.saved?meter.confirm(value):meter.push(value));
      });
      assert.equal(updates.length,2);
      await Promise.all(updates);
    }else{
      result=save?await commit():preview;
      receivedAt=Date.now();
      await meter.push(result);
    }
    await send('receipt',result);
    const {reply,at:answerAt}=await receive('finish');
    await meter.reply(result);
    const {visibleAt,controlAt,pushAt,replyAt,frameCount,confirmAt,savedAt}=await meter.report();
    const posesOK=edits.length===Object.keys(fixture.poses).length&&edits.every(e=>equal(e.pose,fixture.poses[e.id]));
    const gapsOK=equal(gaps,fixture.gaps.map(g=>g[3]));
    const row={id,model,scenario,...(progressive&&{progressive,confirmMs:confirmAt-start,savedMs:Math.round(savedAt-start)}),posesOK,gapsOK,reply,frameCount,checkMs,writeMs,
      ...Object.fromEntries(Object.entries({editAt,checkedAt,resultAt,receivedAt,pushAt,visibleAt,answerAt,replyAt,controlAt})
        .map(([name,at])=>[name.replace('At','Ms'),Math.round(at-start)]))};
    await send('report',row);
    print(row);
  }finally{await meter.close();}
}
async function call(kind,args){
  await send(kind+'.request',args);
  const response=await receive(kind+'.response');
  if(response.error)throw Error(response.error);
  return response;
}

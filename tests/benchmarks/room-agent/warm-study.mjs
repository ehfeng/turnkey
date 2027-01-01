// node warm-study.mjs
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {preloadRoomEdit} from 'turnkey/room-edit-session';
import {openFixture} from './fixture.mjs';
import {seed,roomId,branch} from './complex-fixture.mjs';
import {expectedInputs,inputCases} from './input-cases.mjs';
import {median,readRows} from './input-summary.mjs';
import {createWarmRoom} from './warm-room.mjs';

export async function sequence(scenario,mode){
  const dir=mkdtempSync(join(tmpdir(),'warm-room-'));
  let env;
  try{
    const path=join(dir,'room.sqlite');
    await seed(path);
    env=openFixture(path);
    const calls=[];
    const rpc=(name,args)=>{calls.push(name);return env.call(name,args);};
    const scope={projectId:env.projectId,branch,roomId};
    const inspect=()=>({...scope,roomIds:[roomId],actor:'owner',revisionId:env.head(),
      canEdit:true,live:mode==='warm',accessVersion:'grant1',decisionVersion:'decisions1'});
    const client=createWarmRoom(rpc,inspect);
    const open=mode==='cold'?()=>preloadRoomEdit(rpc,scope):client.open;
    if(mode==='warm')await client.warm();
    const change=expectedInputs[scenario];
    const initial=env.head();
    const preview=await (await open()).evaluate(change);
    assert.equal(preview.displayMode,'preview');
    assert.equal(env.head(),initial);
    const result=await (await open()).apply({...change,operationId:'approve'});
    assert.equal(result.saved,true);
    assert.deepEqual(result.clearances.map(g=>g.distanceMm),inputCases[scenario].gaps.map(g=>g[3]));
    const next=await open();
    assert.equal(next.context.revisionId,env.head());
    assert.notEqual(next.context.revisionId,initial);
    for(const [id,pose] of Object.entries(inputCases[scenario].poses)){
      const piece=next.context.furniture.find(x=>x.id===id);
      for(const [k,v] of Object.entries(pose))assert.equal(piece[k],v);
    }
    const followUp=await next.evaluate({actions:[{type:'rotate_by',id:'sideboard',degrees:90}],
      clearances:change.clearances});
    assert.equal(followUp.baseRevisionId,result.revisionId);
    assert.equal(followUp.displayMode,'preview');
    assert.equal(env.head(),result.revisionId);
    return {scenario,mode,reads:calls.filter(c=>c==='get_room_edit_context').length,calls:calls.length};
  }finally{
    env?.db.close();
    rmSync(dir,{recursive:true});
  }
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  for(const scenario of Object.keys(inputCases))
    for(const mode of ['cold','warm','unversioned'])console.log(await sequence(scenario,mode));
  const observed=readRows(new URL('./input-reads.jsonl',import.meta.url)).filter(r=>r.mode==='parallel');
  for(const leadMs of [0,250,500,750,1000,1500]){
    const wait=observed.map(r=>Math.max(0,r.allMs-leadMs));
    console.log({leadMs,projectedWaitMs:median(wait),ready:wait.filter(ms=>!ms).length,n:wait.length});
  }
}

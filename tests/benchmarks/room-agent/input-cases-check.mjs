// PLAYWRIGHT_MODULE=playwright-core node --test tests/benchmarks/room-agent/input-cases-check.mjs
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {preloadRoomEdit} from 'turnkey/room-edit-session';
import {nodeDesignStorage} from '../../../server/design-plugin.mjs';
import {createProjectService} from '../../../server/project-api.mjs';
import {createProjectStore} from '../../../server/project-store.mjs';
import {branch,roomId} from './complex-fixture.mjs';
import {hostedFixture} from './hosted-fixture.mjs';
import {createFrameMeter} from './hosted-frames.mjs';
import {inputCases,expectedInputs} from './input-cases.mjs';

async function checkTrial(t,name) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const projectId='fixture',actor={id:'owner'};
  const store=createProjectStore({projectId,...nodeDesignStorage(db)});
  const state={...hostedFixture(),viewer:{},boards:{}};
  const {revisionId}=store.initializeProject({operationId:'seed',actor,branch,state});
  const service=createProjectService({store,authorize:()=>({actor})});
  const call=(tool,args)=>service.execute(tool,args,new Request('https://rooms.example/mcp'));
  const room=await preloadRoomEdit(call,{projectId,branch,roomId});
  const {poses,gaps}=inputCases[name];
  const proposal=expectedInputs[name];
  const preview=await room.evaluate(proposal);
  assert.equal(preview.saved,false);
  assert.equal(store.listBranches()[0].headRevisionId,revisionId);
  const saved=await room.apply({...proposal,operationId:name});
  assert.equal(saved.saved,true);
  assert.equal(store.listBranches()[0].headRevisionId,saved.revisionId);
  assert.notEqual(saved.revisionId,revisionId);
  for(const result of [preview,saved]){
    assert.equal(result.status,'pass');
    assert.deepEqual(result.edits.map(edit=>edit.id),Object.keys(poses));
    assert.deepEqual(result.clearances.map(({instanceIds,minimumMm,distanceMm})=>[...instanceIds,minimumMm,distanceMm]),gaps);
  }
  const expected=state.design.instances.map(item=>({...item,...poses[item.id]}));
  assert.deepEqual(store.getRevision(saved.revisionId).state.design.instances,expected);
  return {context:room.context,preview,saved};
}

for(const name of Object.keys(inputCases)){
  test(name+' can be checked and saved on the hosted fixture',async t=>{
    await checkTrial(t,name);
  });
  test(name+' changes pixels for all three pieces before confirmation',{skip:!process.env.PLAYWRIGHT_MODULE},async t=>{
    const {context,preview,saved}=await checkTrial(t,name);
    const dir=await mkdtemp(join(tmpdir(),'turnkey-input-'));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const meter=await createFrameMeter({dir});
    t.after(()=>meter.close());
    await meter.prepare(context);
    await meter.push(preview);
    await delay(300);
    await meter.confirm(saved);
    await delay(300);
    await meter.reply(saved);
    const {pushAt,visibleAt,confirmAt,savedAt,replyAt,controlAt}=await meter.report();
    assert.ok(pushAt<=visibleAt&&visibleAt<confirmAt&&confirmAt<=savedAt&&savedAt<replyAt&&replyAt<=controlAt);
  });
}

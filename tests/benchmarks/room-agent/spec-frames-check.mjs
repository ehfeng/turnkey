// PLAYWRIGHT_MODULE=playwright-core node --test tests/benchmarks/room-agent/spec-frames-check.mjs
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {preloadRoomEdit} from 'turnkey/room-edit-session';
import {openFixture} from './fixture.mjs';
import {seed,branch,roomId} from './complex-fixture.mjs';
import {inputCases,expectedInputs} from './input-cases.mjs';
import {holdouts,expectedHoldouts} from './spec-holdout.mjs';
import {createFrameMeter} from './hosted-frames.mjs';

const browser={skip:!process.env.PLAYWRIGHT_MODULE};
async function fixture(t,name,speculate=true){
  const dir=await mkdtemp(join(tmpdir(),'turnkey-proposed-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'fixture.sqlite');
  await seed(path);
  const env=openFixture(path);
  t.after(()=>env.db.close());
  const room=await preloadRoomEdit(env.call,{projectId:env.projectId,branch,roomId});
  const {context}=room;
  const meter=await createFrameMeter({dir});
  t.after(()=>meter.close());
  await meter.prepare(context);
  if(!name)return {meter};
  const {poses}=inputCases[name]??holdouts[name];
  const input=expectedInputs[name]??expectedHoldouts[name];
  const edits=Object.entries(poses).map(([id,pose])=>({type:'move_furniture',id,pose}));
  if(speculate)await meter.speculate({context,edits});
  const preview=await room.evaluate(input);
  await delay(200);
  return {meter,preview,room,input,env};
}

test('a deferred request leaves the initial card untouched',browser,async t=>{
  const {meter}=await fixture(t);
  await meter.unchanged();
});

test('a stale checked preview on the agent-only path also restores the room',browser,async t=>{
  const {meter,preview}=await fixture(t,'arrange',false);
  await meter.push(preview);
  await delay(200);
  await meter.rollback();
  const {proposedAt,visibleAt,rollbackAt,restoredAt}=await meter.report();
  assert.equal(proposedAt,undefined);
  assert.ok(visibleAt<rollbackAt&&rollbackAt<=restoredAt);
});

for(const [name,trial] of Object.entries({...inputCases,...holdouts})){
  if(trial.outcome!=='saved')continue;
  test(name+' shows distinct proposed, checked and saved furniture frames',browser,async t=>{
    const {meter,preview,room,input}=await fixture(t,name);
    await meter.push(preview);
    const saved=await room.apply({...input,operationId:name});
    await delay(200);
    await meter.confirm(saved);
    await delay(200);
    await meter.reply(saved);
    const times=await meter.report();
    const {speculateAt,proposedAt,pushAt,visibleAt,confirmAt,savedAt,replyAt,controlAt}=times;
    assert.ok(speculateAt<=proposedAt&&proposedAt<pushAt&&pushAt<=visibleAt&&visibleAt<confirmAt);
    assert.ok(confirmAt<=savedAt&&savedAt<replyAt&&replyAt<=controlAt);
  });
}

for(const reason of ['blocked','mismatch','stale']){
  test(reason+' restores the original layout without a save',browser,async t=>{
    const {meter,preview,room,env}=await fixture(t,reason==='blocked'?'blocked':'arrange');
    if(reason==='stale')await meter.push(preview);
    else if(reason==='blocked'){
      assert.equal(preview.status,'blocked');
      await assert.rejects(meter.push(preview));
    }else await assert.rejects(meter.push({...preview,edits:preview.edits.slice(1)}),/preserve proposed poses/);
    await delay(200);
    await meter.rollback();
    await assert.rejects(meter.push(preview));
    const {speculateAt,proposedAt,visibleAt,rollbackAt,restoredAt,savedAt}=await meter.report();
    assert.ok(speculateAt<=proposedAt&&proposedAt<rollbackAt&&rollbackAt<=restoredAt);
    if(reason==='stale')assert.ok(proposedAt<visibleAt&&visibleAt<rollbackAt);
    else assert.equal(visibleAt,undefined);
    assert.equal(savedAt,undefined);
    assert.equal(env.head(),room.context.revisionId);
  });
}

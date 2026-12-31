// PLAYWRIGHT_MODULE=playwright-core node --test tests/benchmarks/room-agent/hosted-frames-check.mjs
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {openFixture} from './fixture.mjs';
import {seed,cases,branch,roomId} from './complex-fixture.mjs';
import {createFrameMeter} from './hosted-frames.mjs';

for (const name of ['arrange','study','arrange-preview']) {
  test('compositor detects '+name+' before the delayed reply',{skip:!process.env.PLAYWRIGHT_MODULE},async t=>{
    const dir=await mkdtemp(join(tmpdir(),'turnkey-first-frame-'));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const path=join(dir,'room.sqlite');
    await seed(path);
    const env=openFixture(path);
    t.after(()=>env.db.close());
    const context=await env.call('get_room_edit_context',{branch,roomId});
    const meter=await createFrameMeter({dir});
    t.after(()=>meter.close());
    await meter.prepare(context);
    const twoPhase=name==='arrange-preview';
    const {poses,gaps}=cases[twoPhase?'arrange':name];
    const edits=Object.entries(poses).map(([id,pose])=>({type:'move_furniture',id,pose}));
    const saved=twoPhase||name==='arrange';
    const result={saved,displayMode:saved?'saved':'preview',edits,context:structuredClone(context),
      clearances:gaps.map(([a,b,minimumMm,distanceMm])=>({instanceIds:[a,b],minimumMm,distanceMm,status:'measured'}))};
    if(saved)for(const item of result.context.furniture)Object.assign(item,poses[item.id]);
    if(twoPhase){
      await meter.push({...result,context,saved:false,displayMode:'preview'});
      await delay(300);
      await meter.confirm(result);
    } else await meter.push(result);
    await delay(350);
    await meter.reply(result);
    const times=await meter.report();
    t.diagnostic(JSON.stringify(times));
    if(twoPhase)assert.ok(times.visibleAt<times.confirmAt&&times.confirmAt<=times.savedAt&&times.savedAt<times.replyAt);
    else assert.equal(times.savedAt,undefined);
    assert.ok(times.pushAt<=times.visibleAt&&times.visibleAt<times.replyAt&&times.replyAt<=times.controlAt);
  });
}

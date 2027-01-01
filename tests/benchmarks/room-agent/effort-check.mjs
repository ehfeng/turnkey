import test from 'node:test';
import assert from 'node:assert/strict';
import {readRows} from './input-summary.mjs';
import {summary} from './effort-summary.mjs';
import {summary as turns} from './turn-counts.mjs';
import {trial} from './effort-packet.mjs';
import {replay} from './receipt-only.mjs';

const load=name=>readRows(new URL(name+'.jsonl',import.meta.url));
test('each recorded payload belongs to one verified trial or local agent submission',()=>{
  const rows=load('effort-counts');
  const studies=['input','save','parallel'];
  const source=studies.flatMap(study=>load(study+'-observations').filter(r=>!r.excluded)
    .map(r=>({...r,study}))).concat(load('effort-submissions').map(r=>({...r,study:'local'})));
  assert.equal(source.length,rows.length);
  for(const r of source){
    const row=rows.find(x=>x.id===r.id);
    for(const k of ['study','scenario','model'])assert.equal(row[k],r[k]);
    if(r.study!=='local'){
      assert.ok(r.verified&&r.attempts===1&&r.firstTry);
      for(const k of ['contextMode','commandMode'])assert.equal(row[k],r[k]);
    }
  }
  assert.ok(summary(rows).length);
  assert.throws(()=>summary(rows.slice(1)));
  assert.throws(()=>summary([{...rows[0],result:0},...rows.slice(1)]));
});
test('one proposal per local participant produces a checked receipt or a verified block',async()=>{
  for(const {scenario,command} of load('effort-submissions')){
    const {packet,parse}=await trial(scenario);
    assert.equal(packet.context.furniture.length,5);
    assert.deepEqual(packet.context.unchecked,['camera_direction','door_swings','walking_paths']);
    const {saved}=await replay(scenario,parse(JSON.stringify(command)));
    assert.equal(saved,scenario!=='blocked');
  }
  await assert.rejects(trial('ambiguous'));
});
test('separate agent decisions, MCP calls and strict answer checks',()=>{
  const rows=load('complex-observations');
  const report=turns(rows).filter(r=>r.scenario==='all');
  assert.equal(report.length,3);
  assert.ok(report.every(r=>r.editsCorrect===r.requests&&r.strictCorrect<=r.editsCorrect));
  assert.throws(()=>turns([{...rows[0],steps:0},...rows.slice(1)]));
});

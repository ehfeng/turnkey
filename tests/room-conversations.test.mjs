import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {walk} from './benchmarks/room-agent/conversation-loop.mjs';

function samples(name) {
  const url = new URL('./benchmarks/room-agent/conversation-'+name+'.jsonl',import.meta.url);
  return readFileSync(url,'utf8').trim().split('\n').map(JSON.parse);
}

for (const format of ['full','brief','delta','everyday']) {
  test('Sol Medium first responses on the '+format+' room conversations', async () => {
    const {trace,next} = await walk(samples(format),{format});
    assert.equal(next,undefined);
    assert.equal(trace.length,format==='everyday'?7:8);
    assert.deepEqual(trace.filter(r=>!r.correct).map(r=>r.issue),[]);
    assert.deepEqual(trace.filter(r=>!r.verified).map(r=>r.actual),format==='full'?['question']:[]);
    assert.equal(trace.filter(r=>r.wrote).length,format==='everyday'?3:5);
    if (format==='delta') {
      const [,,insert,nudge,correction] = trace;
      assert.ok(insert.packet.current);
      assert.deepEqual(Object.keys(nudge.packet.replaceTables),['pieces:id,asset,x,y,z,yaw']);
      assert.equal(nudge.packet.current,undefined);
      assert.equal(correction.packet.replaceTables,undefined);
      assert.equal(correction.receipt.mode,'saved');
      assert.deepEqual(correction.receipt.gaps.map(g=>g.minimumMm),[150,150]);
    }
  });
}

test('preloaded host state and explicit approval gestures preserve the observed outcomes', async () => {
  const responses = samples('delta');
  const direct = await walk(responses);
  const host = await walk(responses,{gestures:true,preloaded:true});
  for(const trace of [direct.trace,host.trace]) {
    assert.equal(trace.length,8);
    assert.ok(trace.every(row=>row.correct && row.verified));
  }
  assert.deepEqual(host.trace.map(r=>r.receipt),direct.trace.map(r=>r.receipt));
  assert.equal(host.trace.filter(row=>row.gesture).length,2);
  assert.equal(direct.trace.flatMap(r=>r.calls).length,20);
  assert.equal(host.trace.flatMap(r=>r.calls).length,15);
  assert.ok(!host.trace.some(r=>r.calls.includes('get_project_revision')));
});

// node tests/benchmarks/compiler-cache.mjs ../turnkey-0601 [pairs] [scale] [storeDelayMs] [paint|position|shared]
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {compilerFixture} from '../fixtures/compiler-cache.mjs';

const [previous,pairs='5',units='24',latency='0',edit='paint']=process.argv.slice(2);
const samples=Number(pairs),scale=Number(units),delay=Number(latency);
assert.ok(previous && [samples,scale,delay].every(Number.isSafeInteger) && samples>0 && scale>0 && delay>=0);
assert.ok(['paint','position','shared'].includes(edit));
const fixture=await compilerFixture({scale,delay,editPosition:edit==='position'});
const data=new Map();
function record(mode,i,{ms,profile}) {
  if(!data.has(mode)) data.set(mode,[[],[]]);
  const {work,builderTimings,incremental,host}=profile;
  data.get(mode)[i].push({ms,compiler:profile.elapsedMs,builders:work?.builderRuns??builderTimings.length,
    inputBytes:work?.builderInputBytes??builderTimings.reduce((n,e)=>n+e.inputBytes,0),
    reused:incremental.reused,handoff:incremental.handoffHits??0,restored:host?.restoredParts??0});
}
function median(rows,field) {
  const values=rows.map(x=>x[field]).sort((a,b)=>a-b);
  return Math.round((values[Math.floor(values.length/2)]+values[Math.floor((values.length-1)/2)])/2);
}
try {
  const subjects=[await fixture.subject(pathToFileURL(resolve(previous)+'/')),await fixture.subject()];
  await fixture.edit(0);
  const seed=await subjects[0].build();
  assert.equal((await subjects[1].build()).outputId,seed.outputId);
  for(let revision=1;revision<=samples;revision++) {
    await fixture.edit(revision,{shared:edit==='shared'});
    let preview,strict;
    for(const i of revision%2?[1,0]:[0,1]) {
      const {build,restart}=subjects[i];
      const pair=edit==='shared'?{continuationId:crypto.randomUUID()}:{};
      const fast=await build('fast',pair);
      const review=await build('strict',pair);
      record('preview',i,fast);
      record('strict after preview',i,review);
      preview??=fast.outputId;
      strict??=review.outputId;
      assert.equal(fast.outputId,preview);
      assert.equal(review.outputId,strict);
      if(i===1) {
        assert.equal(fast.profile.incremental.reused,2);
        assert.equal(review.profile.incremental.handoffHits,1);
        assert.equal(review.profile.work.builderRuns,0);
      }
      const warm=await build();
      assert.equal(warm.outputId,strict);
      record('standalone strict',i,warm);
      await restart();
      const cold=await build();
      assert.equal(cold.outputId,strict);
      if(i===1) assert.equal(cold.profile.host.restoredParts,2);
      record('after restart',i,cold);
      const clean=await build('clean');
      assert.equal(clean.outputId,strict);
      assert.equal(clean.requests,0);
      assert.equal(clean.profile.incremental.reused,0);
      record('clean',i,clean);
    }
  }
  const rows=[];
  for(const [mode,groups] of data) for(const [i,samples] of groups.entries()) {
    rows.push({mode,version:i?'after':'before',...Object.fromEntries(Object.keys(samples[0]).map(k=>[k,median(samples,k)]))});
  }
  console.log({samples,scale,delay,edit});
  console.table(rows);
} finally {await fixture.close();}

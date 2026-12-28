// node tests/benchmarks/asset-reuse.mjs [baseline checkout with dependencies]
// Actual hosted handlers and isolated job files, simulated storage, no network.
// Elapsed times end before Git, compilation and verification of the job files.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {digest,transferFixture} from '../fixtures/asset-transfer.mjs';

const current=new URL('../../',import.meta.url);
const roots={after:current,immutableLinks:current};
if(process.argv[2]) roots.before=pathToFileURL(resolve(process.argv[2])+'/');
const assets=Array.from({length:13},(_,i)=>Buffer.alloc(512*1024,i+1));
const hashes=assets.map(digest);
const inputs=hashes.slice(0,12),changed=[...inputs.slice(0,-1),hashes[12]];
const samples={};
for(const [name,root] of Object.entries(roots)) {
  const {createCloudflareSourceHost}=await import(new URL('server/source-cloudflare.mjs',root));
  const {createSourceComputeServer}=await import(new URL('server/source-compute-node.mjs',root));
  samples[name]={run:async()=>{
    const server=name==='immutableLinks'
      ? options=>createSourceComputeServer({...options,inputAssetCache:{immutableLinks:true}})
      : createSourceComputeServer;
    const fixture=await transferFixture(createCloudflareSourceHost,server);
    try {
      assets.forEach((data,i)=>fixture.blobs.set(hashes[i],data));
      return {
        cold:await fixture.transfer(inputs),
        unchanged:await fixture.transfer(inputs),
        oneChanged:await fixture.transfer(changed),
        clean:await fixture.transfer(changed,{cleanBuild:true})
      };
    } finally {await fixture.close();}
  },rows:[]};
}
const iterations=7;
for(let i=0;i<=iterations;i++) {
  const order=Object.values(samples);
  if(i%2) order.reverse();
  for(const sample of order) {
    const row=await sample.run();
    if(i) sample.rows.push(row);
  }
}
function summarize(rows) {
  return Object.fromEntries(Object.keys(rows[0]).map(name=>{
    const {ms,...counts}=rows[0][name];
    const times=rows.map(row=>{
      const {ms,...actual}=row[name];
      assert.deepEqual(actual,counts);
      return ms;
    }).sort((a,b)=>a-b);
    return [name,{...counts,medianMs:+times[Math.floor(iterations/2)].toFixed(2)}];
  }));
}
const results={iterations};
for(const [name,{rows}] of Object.entries(samples)) results[name]=summarize(rows);
for(const [key,{medianMs,...counts}] of Object.entries(results.after)) {
  const {medianMs:linkedMs,...linked}=results.immutableLinks[key];
  assert.deepEqual(linked,counts);
}
if(results.before) results.saved=Object.fromEntries(Object.keys(results.after).map(key=>{
  const before=results.before[key],after=results.after[key];
  return [key,{bytes:before.bytes-after.bytes,uploads:before.uploads-after.uploads,
    requests:before.reads+before.heads+before.uploads-after.reads-after.heads-after.uploads}];
}));
console.log(JSON.stringify(results,null,2));

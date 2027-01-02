// Summarize real hosted trials separately from scripted browser checks.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {cases} from './complex-fixture.mjs';

const rows=readFileSync(process.argv[2]??new URL('./hosted-observations.jsonl',import.meta.url),'utf8')
  .trim().split('\n').map(line=>JSON.parse(line));
assert.equal(new Set(rows.map(r=>r.id)).size,rows.length);
for(const r of rows){
  const {progressive,scenario}=r;
  assert.ok(r.verified&&r.posesOK&&r.gapsOK,r.id);
  const expected=cases[scenario].gaps.map(g=>g[3]);
  assert.deepEqual([...r.reply.replaceAll(',','').matchAll(/(\d+)\s*mm/g)].map(m=>Number(m[1])),expected,r.id);
  const times=[0,r.editMs,r.checkedMs,...(progressive?[]:[r.resultMs]),r.receivedMs,r.pushMs,r.visibleMs,
    ...(progressive?[r.resultMs,r.confirmMs,r.savedMs]:[]),r.answerMs,r.replyMs,r.controlMs];
  assert.ok(times.every(Number.isFinite)&&times.every((n,i)=>!i||times[i-1]<=n),r.id);
  r.path=progressive?'preview then save':scenario==='study'?'preview only':'confirmed save';
  r.paint=r.visibleMs-r.pushMs;
  r.delivery=r.visibleMs-(progressive?r.checkedMs:r.resultMs);
  r.earlier=r.controlMs-r.visibleMs;
  r.confirmed=scenario==='study'?null:r.savedMs??r.visibleMs;
}
function median(values){
  const list=values.filter(Number.isFinite).sort((a,b)=>a-b);
  const mid=Math.floor(list.length/2);
  return !list.length?null:list.length%2?list[mid]:(list[mid-1]+list[mid])/2;
}
const keys=['editMs','checkedMs','visibleMs','confirmed','controlMs','earlier','delivery','paint'];
for(const row of rows.filter(r=>r.excluded))console.log('Excluded',row.id,row.excluded);
const groups=rows.every(r=>r.model==='sol')?['sol']:['sol','terra','both'];
console.table(['preview only','confirmed save','preview then save'].flatMap(path=>
  groups.map(model=>{
    const set=rows.filter(r=>!r.excluded&&r.path===path&&(model==='both'||r.model===model));
    return {path,model,n:set.length,...Object.fromEntries(keys.map(k=>[k,median(set.map(r=>r[k]))]))};
  })));

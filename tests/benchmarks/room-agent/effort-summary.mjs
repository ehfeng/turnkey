// node effort-summary.mjs [--json]  (no tokenizer required)
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {median,readRows} from './input-summary.mjs';

const fields=['prompt','command','result','reply'];
export function summary(rows){
  assert.equal(new Set(rows.map(r=>r.id)).size,rows.length);
  const sets=new Map();
  for(const r of rows){
    const local=r.study==='local',blocked=r.scenario==='blocked';
    assert.ok(fields.every(k=>Number.isInteger(r[k])&&r[k]>=0));
    assert.ok(r.prompt&&r.command);
    assert.ok(local?r.result===0&&r.reply===0:r.result>0&&r.reply>0);
    const key=[r.study,r.contextMode,r.commandMode,blocked?'blocked':'saved'].join('/');
    if(!sets.has(key))sets.set(key,[]);
    sets.get(key).push({...r,input:r.prompt+r.result,output:r.command+r.reply,
      total:fields.reduce((n,k)=>n+r[k],0)});
  }
  return [...sets].map(([group,set])=>{
    const scenarios=group.endsWith('/blocked')?['blocked']:['arrange','aisles','corner'];
    const expected=['sol','terra'].flatMap(m=>scenarios.map(s=>m+'/'+s)).sort();
    assert.deepEqual(set.map(r=>r.model+'/'+r.scenario).sort(),expected,group);
    return {group,n:set.length,...Object.fromEntries([...fields,'input','output','total'].map(k=>[k,median(set.map(r=>r[k]))])),
      sum:set.reduce((n,r)=>n+r.total,0)};
  });
}

if(fileURLToPath(import.meta.url)===process.argv[1]){
  const report=summary(readRows(new URL('effort-counts.jsonl',import.meta.url)));
  if(process.argv.includes('--json'))console.log(JSON.stringify(report));
  else console.table(report);
}

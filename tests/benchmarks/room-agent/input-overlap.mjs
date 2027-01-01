// node input-overlap.mjs [input-reads.jsonl] [input-races.jsonl] [input-direct.jsonl] [--json]
import assert from 'node:assert/strict';
import {median,readRows} from './input-summary.mjs';

const args=process.argv.slice(2).filter(arg=>arg!=='--json');
const [reads,races,direct]=['reads','races','direct'].map((name,i)=>
  readRows(args[i]??new URL('./input-'+name+'.jsonl',import.meta.url)));
for(const row of reads){
  assert.ok(['parallel','serial'].includes(row.mode));
  const calls=[row.listMs,row.roomMs,row.docsMs];
  assert.ok([...calls,row.allMs].every(t=>Number.isFinite(t)&&t>=0));
  assert.ok(row.allMs>=Math.max(...calls));
}
const barriers=['serial','parallel'].map(mode=>{
  const rows=reads.filter(r=>r.mode===mode);
  assert.ok(rows.length);
  return {mode,n:rows.length,allMs:median(rows.map(r=>r.allMs))};
});

const runs=races.map(({scenario,model,contextMode,commandMode,race,refresh,verified,posesOK,gapsOK,
  progressive,editMs,readyMs,checkedMs,visibleMs,savedMs})=>{
  assert.ok(model==='race'&&contextMode==='full'&&commandMode==='short'&&progressive);
  assert.ok(verified&&posesOK&&gapsOK&&race.sol.valid&&race.terra.valid);
  assert.equal(race.skewMs,Math.abs(race.sol.releaseMs-race.terra.releaseMs));
  assert.equal(race[race.winner].editMs,editMs);
  assert.ok(Math.max(refresh.readyMs,readyMs)<=checkedMs&&checkedMs<=visibleMs&&visibleMs<savedMs);
  return {scenario,winner:race.winner,skewMs:race.skewMs,refreshMs:refresh.readyMs,
    solMs:race.sol.editMs,terraMs:race.terra.editMs,editMs,readyMs,visibleMs,savedMs};
});
const raceMedians=Object.fromEntries(Object.keys(runs[0]).filter(k=>k.endsWith('Ms'))
  .map(key=>[key,median(runs.map(r=>r[key]))]));

for(const row of direct){
  assert.ok(row.model==='direct'&&row.saved===false&&row.distanceMm===1350);
  assert.ok(row.editMs<=row.checkedMs&&row.checkedMs<=row.pushMs&&row.pushMs<=row.visibleMs);
}
const single={n:direct.length,parseMs:median(direct.map(r=>r.parseMs)),
  checkMs:median(direct.map(r=>r.checkMs)),visibleMs:median(direct.map(r=>r.visibleMs))};

if(process.argv.includes('--json'))console.log(JSON.stringify({barriers,runs,raceMedians,single}));
else{
  console.log('Separate hosted read trials');
  console.table(barriers);
  console.log('Paired clients and concurrent refresh, one checked save per row');
  console.table(runs);
  console.table([raceMedians]);
  console.log('Single-move preview only, no agent or write');
  console.table([single]);
}

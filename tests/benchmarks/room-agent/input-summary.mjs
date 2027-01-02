// node input-summary.mjs [input-observations.jsonl] [--json]
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

export function readRows(path=new URL('./input-observations.jsonl',import.meta.url)){
  return readFileSync(path==='-'?0:path,'utf8').trim().split(/\r?\n/).map(line=>JSON.parse(line));
}

export function median(values){
  if(!values.length)return null;
  const sorted=values.toSorted((x,y)=>x-y),i=Math.floor(sorted.length/2);
  return sorted.length%2?sorted[i]:(sorted[i-1]+sorted[i])/2;
}

const metrics=['firstEditMs','editMs','checkMs','visibleMs','savedMs','controlMs','promptBytes','editBytes'];
const factorial=['full/json','compact/json','full/short','compact/short'];

export function audit(rows){
  assert.equal(new Set(rows.map(r=>r.id)).size,rows.length,'Duplicate trial ID');
  const arms=[...factorial],blocks=new Map(),flags=[];
  for(const r of rows){
    if(r.excluded){flags.push({id:r.id,excluded:r.excluded});continue;}
    assert.ok(r.contextMode&&r.commandMode&&['sol','terra'].includes(r.model)&&r.scenario,r.id);
    r.arm=r.contextMode+'/'+r.commandMode;
    if(!arms.includes(r.arm))arms.push(r.arm);
    const key=[r.model,r.scenario,r.repeat??1].join('/');
    if(!blocks.has(key))blocks.set(key,new Map());
    const block=blocks.get(key);
    assert.ok(!block.has(r.arm),'Duplicate arm for '+key+' '+r.arm);
    block.set(r.arm,r);
    const failed=['verified','posesOK','gapsOK','progressive'].filter(k=>r[k]!==true);
    if(r.correct===false)failed.push('correct');
    r.valid=!failed.length;
    if(!r.valid){flags.push({id:r.id,failed:failed.join(', ')});continue;}
    assert.ok(metrics.every(k=>Number.isFinite(r[k])&&r[k]>=0),r.id);
    assert.ok(r.firstEditMs<=r.editMs&&r.editMs<=r.readyMs&&r.readyMs<=r.checkedMs&&
      r.checkedMs<=r.pushMs&&r.pushMs<=r.visibleMs&&r.visibleMs<r.savedMs&&r.savedMs<=r.controlMs,r.id);
    assert.ok(Number.isInteger(r.attempts)&&r.attempts>0&&typeof r.firstTry==='boolean',r.id);
    if(!r.firstTry||r.attempts>1)flags.push({id:r.id,attempts:r.attempts,firstTry:r.firstTry});
  }
  for(const [block,set] of blocks){
    const missing=arms.filter(arm=>!set.has(arm));
    if(missing.length)flags.push({block,missing:missing.join(', ')});
  }
  return {arms,blocks,flags};
}

export function summary(rows){
  const {arms,blocks,flags}=audit(rows);
  const models=rows.every(r=>r.model==='sol')?['sol']:['sol','terra','both'];
  const inModel=(r,model)=>model==='both'||r.model===model;
  const medians=models.flatMap(model=>arms.map(arm=>{
    const set=rows.filter(r=>!r.excluded&&r.arm===arm&&inModel(r,model));
    const valid=set.filter(r=>r.valid);
    return {model,arm,n:set.length,verified:valid.length,firstTry:valid.filter(r=>r.firstTry).length,
      ...Object.fromEntries(metrics.map(k=>[k,median(valid.map(r=>r[k]))]))};
  }));

  // Pair the same model, prompt and repetition. Positive deltas mean time saved.
  // Pool each factor across both settings of the other factor as a separate view.
  const changes=[
    ['context, JSON',[[0,1]]],['context, short',[[2,3]]],['context, pooled',[[0,1],[2,3]]],
    ['command, full',[[0,2]]],['command, compact',[[1,3]]],['command, pooled',[[0,2],[1,3]]],
    ['both vs baseline',[[0,3]]],
  ];
  for(let i=factorial.length;i<arms.length;i++){
    for(const j of [0,3])changes.push([arms[i]+' vs '+arms[j],[[j,i]]]);
  }
  const paired=models.flatMap(model=>changes.map(([change,contrasts])=>{
    const pairs=[];
    for(const block of blocks.values())for(const [a,b] of contrasts){
      const before=block.get(arms[a]),after=block.get(arms[b]);
      if(before?.valid&&after?.valid&&inModel(before,model))pairs.push([before,after]);
    }
    const entry={model,change,n:pairs.length};
    for(const key of ['editMs','visibleMs']){
      const deltas=pairs.map(([before,after])=>before[key]-after[key]);
      entry[key+'Saved']=median(deltas);
      entry[key+'Wins']=deltas.filter(v=>v>0).length;
    }
    return entry;
  }));
  const verified=rows.filter(r=>r.valid&&!r.excluded);
  const pipeline={
    n:verified.length,
    writeMs:median(verified.map(r=>r.writeMs)),
    slowWrites:verified.filter(r=>r.writeMs>10000).length,
    checkToFrameMs:median(verified.map(r=>r.visibleMs-r.checkedMs)),
    dispatchToFrameMs:median(verified.map(r=>r.visibleMs-r.pushMs)),
    savedMs:median(verified.map(r=>r.savedMs)),
    controlMs:median(verified.map(r=>r.controlMs)),
  };
  return {flags,medians,paired,pipeline};
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  const args=process.argv.slice(2);
  const report=summary(readRows(args.find(arg=>arg!=='--json')));
  if(args.includes('--json'))console.log(JSON.stringify(report));
  else{
    if(report.flags.length)console.table(report.flags);
    console.log('Medians for verified runs including retries. Counts omit explicit exclusions.');
    console.table(report.medians);
    console.log('Matched savings and wins favor the new arm when positive.');
    console.table(report.paired);
    console.table([report.pipeline]);
  }
}

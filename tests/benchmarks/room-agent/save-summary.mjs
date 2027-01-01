// node save-summary.mjs [--json]
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {median,readRows} from './input-summary.mjs';

const milestones=['editMs','visibleMs','savedMs','answerMs'];
const modes=['verbose','compact','tuples'];
const clocks=['toCreatedMs','afterCreatedMs'];
const controlKeys=['checkMs','freshMs','replayMs','receiptMs','revisionMs',...clocks];
const medians=(rows,keys)=>Object.fromEntries(keys.map(k=>[k,median(rows.map(r=>r[k]))]));
function check(r,keys){
  assert.ok(r.verified===true&&keys.every(k=>Number.isFinite(r[k])&&r[k]>=0),r.id);
}

export function summary(rows,controls){
  const all=[...rows,...controls];
  assert.equal(new Set(all.map(r=>r.id)).size,all.length,'Duplicate trial');
  for(const r of controls){
    check(r,controlKeys);
    assert.ok([1,3].includes(r.pieces)&&r.freshMs===r.toCreatedMs+r.afterCreatedMs,r.id);
  }
  const control=[0,1,3].map(pieces=>{
    const set=controls.filter(r=>!pieces||r.pieces===pieces);
    assert.equal(set.length,pieces?4:8);
    return {pieces:pieces||'all',n:set.length,...medians(set,controlKeys)};
  });
  const saved=[],blocked=[],excluded=[];
  for(const r of rows){
    check(r,['editBytes','promptBytes','editMs','checkSentMs','checkMs','checkedMs','answerMs']);
    assert.ok(Number.isFinite(Date.parse(r.startUtc))&&r.editMs<=r.checkSentMs&&r.checkSentMs+r.checkMs<=r.checkedMs,r.id);
    assert.ok(['sol','terra'].includes(r.model)&&r.contextMode==='full'&&modes.includes(r.commandMode),r.id);
    assert.ok(r.editMs<=r.checkedMs&&r.checkedMs<=r.answerMs&&r.attempts>=1&&r.firstTry===(r.attempts===1),r.id);
    if(r.scenario==='blocked'){
      assert.ok(r.status==='blocked'&&r.saved===false&&r.writeMs===undefined&&r.commandMode==='tuples',r.id);
      blocked.push(r.model);
      continue;
    }
    check(r,[...milestones,...clocks,'writeMs','resultMs','confirmMs','writeSentMs','pushMs']);
    assert.ok(r.progressive&&r.gapsOK&&r.posesOK&&r.toCreatedMs+r.afterCreatedMs===r.writeMs,r.id);
    assert.ok(r.checkedMs<=r.pushMs&&r.pushMs<=r.visibleMs&&r.visibleMs<r.savedMs&&r.checkedMs<=r.writeSentMs&&
      r.writeSentMs+r.writeMs<=r.resultMs&&r.resultMs<=r.confirmMs&&r.confirmMs<=r.savedMs&&r.savedMs<=r.answerMs,r.id);
    if(r.excluded){excluded.push({id:r.id,reason:r.excluded});continue;}
    saved.push({...r,checkToFrameMs:r.visibleMs-r.checkedMs,drawMs:r.visibleMs-r.pushMs,
      editShare:r.editMs/r.visibleMs,returnToBadgeMs:r.savedMs-r.resultMs,
      returnToAnswerMs:r.answerMs-r.resultMs,badgeToAnswerMs:r.answerMs-r.savedMs});
  }
  assert.deepEqual(blocked.toSorted(),['sol','terra']);
  assert.equal(saved.length,18);
  const groups=[],paired=[];
  for(const model of ['both','sol','terra']){
    const byMode=modes.map(mode=>{
      const set=saved.filter(r=>r.commandMode===mode&&(model==='both'||r.model===model));
      assert.equal(set.length,model==='both'?6:3);
      groups.push({model,mode,n:set.length,firstTry:set.filter(r=>r.firstTry).length,
        ...medians(set,['promptBytes','editBytes',...milestones,'checkMs','writeMs']),
        editSharePct:Math.round(median(set.map(r=>r.editShare))*100)});
      return new Map(set.map(r=>[r.model+'/'+r.scenario,r]));
    });
    const keys=(model==='both'?['sol','terra']:[model]).flatMap(m=>['arrange','aisles','corner'].map(s=>m+'/'+s));
    for(const set of byMode)assert.ok(keys.every(k=>set.has(k)),'Missing matched trial');
    for(const [i,variant] of byMode.entries()){
      if(!i)continue;
      const entry={model,mode:modes[i],n:keys.length};
      for(const metric of milestones){
        const differences=keys.map(k=>byMode[0].get(k)[metric]-variant.get(k)[metric]);
        entry[metric+'Saved']=median(differences);
        entry[metric+'Wins']=differences.filter(v=>v>0).length;
      }
      paired.push(entry);
    }
  }
  const pipeline={n:saved.length,...medians(saved,['editMs','checkMs','checkToFrameMs','drawMs','visibleMs','writeMs',
    ...clocks,'returnToBadgeMs','savedMs','badgeToAnswerMs','returnToAnswerMs','answerMs'])};
  return {control,excluded,blocked,medians:groups,paired,pipeline};
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
  const load=name=>readRows(new URL(name,import.meta.url));
  const report=summary(load('./save-observations.jsonl'),load('./save-controls.jsonl'));
  if(process.argv.includes('--json'))console.log(JSON.stringify(report));
  else{
    console.log('Excluded trials and blocked controls');
    console.table(report.excluded);
    console.log(report.blocked);
    console.log('Serial controls and verified saves, medians in ms and bytes');
    console.table(report.control);
    console.table(report.medians);
    console.log('Matched against verbose. Positive savings favor the variant.');
    console.table(report.paired);
    console.table([report.pipeline]);
  }
}

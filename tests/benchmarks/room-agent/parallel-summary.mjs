// node parallel-summary.mjs [--json]
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {median,readRows} from './input-summary.mjs';
import {score} from './guide-run.mjs';
const load=name=>readRows(new URL(name,import.meta.url));
const models=['sol','terra'];
const prompts=['arrange','aisles','corner'];
const modes=['tuples','tagged'];
const milestones=['editMs','visibleMs','savedMs','answerMs'];
const keys=['editBytes','promptBytes',...milestones,'refreshMs','checkMs','writeMs'];
const med=(rows,k)=>median(rows.map(r=>r[k]));
export function summary(rows,guides){
  assert.equal(rows.length,12);
  assert.equal(guides.length,4);
  assert.equal(new Set(rows.map(r=>r.id)).size,rows.length);
  const blocks=[];
  for(const model of models)for(const scenario of prompts){
    const pair=modes.map(mode=>rows.find(r=>r.model===model&&r.scenario===scenario&&r.commandMode===mode));
    for(const r of pair){
      assert.ok(r?.verified&&r.gapsOK&&r.posesOK&&r.progressive&&r.contextMode==='full',model+'/'+scenario);
      assert.ok([...keys,'refreshSentMs','refreshDoneMs'].every(k=>Number.isFinite(r[k])&&r[k]>=0),r.id);
      assert.equal(r.refreshDoneMs,r.refreshSentMs+r.refreshMs,r.id);
      assert.ok(['get_room_context','get_model_documentation','list_branches'].every(name=>r.times[name]>=0&&r.times[name]<=r.refreshMs),r.id);
      assert.ok(Math.max(r.refreshDoneMs,r.editMs)<=r.checkedMs-r.checkMs&&r.checkedMs<=r.visibleMs&&
        r.checkedMs<=r.writeSentMs&&r.writeSentMs<=r.resultMs-r.writeMs&&r.resultMs<=r.savedMs&&
        r.visibleMs<r.savedMs&&r.savedMs<=r.answerMs,r.id);
    }
    blocks.push(pair);
  }
  const medians=[],paired=[];
  for(const model of ['both',...models]){
    const set=blocks.filter(([r])=>model==='both'||r.model===model);
    for(const [i,mode] of modes.entries()){
      const group=set.map(p=>p[i]);
      medians.push({model,mode,n:set.length,firstTry:group.filter(r=>r.firstTry&&r.attempts===1).length,
        ...Object.fromEntries(keys.map(k=>[k,med(group,k)]))});
    }
    const comparison={model,n:set.length};
    for(const k of milestones){
      const diffs=set.map(([a,b])=>a[k]-b[k]);
      comparison[k+'Saved']=median(diffs);
      comparison[k+'Wins']=diffs.filter(v=>v>0).length;
    }
    paired.push(comparison);
  }
  const overlap={ready:rows.filter(r=>r.refreshDoneMs<=r.editMs).length,n:rows.length,
    refreshMs:med(rows,'refreshMs'),slowestMs:Math.max(...rows.map(r=>r.refreshDoneMs)),
    marginMs:median(rows.map(r=>r.editMs-r.refreshDoneMs)),checkMs:med(rows,'checkMs'),writeMs:med(rows,'writeMs'),
    checkToFrameMs:median(rows.map(r=>r.visibleMs-r.checkedMs)),badgeToAnswerMs:median(rows.map(r=>r.answerMs-r.savedMs))};
  const guidance=models.flatMap(model=>['basic','guided'].map(arm=>{
    const {picks}=guides.find(g=>g.model===model&&g.arm===arm);
    const {correct,unsafeWrites,avoidableReads}=score(picks);
    return {model,arm,correct,unsafeWrites:unsafeWrites.length,avoidableReads:avoidableReads.length};
  }));
  return {medians,paired,overlap,guidance};
}
if(fileURLToPath(import.meta.url)===process.argv[1]){
  const results=summary(load('parallel-observations.jsonl'),load('guide-results.jsonl'));
  if(process.argv.includes('--json'))console.log(JSON.stringify(results));
  else for(const [name,values] of Object.entries(results)){
    console.log(name);
    console.table(Array.isArray(values)?values:[values]);
  }
}

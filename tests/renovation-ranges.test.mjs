import assert from 'node:assert/strict';
import test from 'node:test';
import {renovationLimits, scheduleRenovation} from '../shared/renovation.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const may = n => '2031-05-'+String(n).padStart(2,'0');
const task = (id,days,extra={}) => ({id,title:id,start:may(1),kind:'work',days,...extra});
const uncertainty = {earlyDays:1,lateDays:2};
const invalid = {status:400,code:'invalid_renovation'};
const dates = (...entries) => entries.map(([day,probability])=>({date:may(day),probability}));
const labor = quantity => ({crewId:'cedar',trade:'floor',unit:'m²',quantity});
const measured = (id,days) => task(id,days,{done:true,completedOn:may(days),activeDays:days,labor:labor(12)});

test('a target, one measurement or a completed job alone cannot invent a distribution',()=>{
  const work=task('shop',6,{start:may(6),labor:labor(24)});
  const tasks=[{...measured('entry',3),uncertainty},work];
  const plan=scheduleRenovation(tasks,may(5),may(12));
  assert.equal(plan.targetFinish,may(12));
  assert.ok(!Object.hasOwn(plan,'finishRange'));
  assert.ok(!plan.tasks.some(t=>Object.hasOwn(t,'finishRange')));
  assert.equal(plan.tasks[1].estimatedDays,6);
  assert.deepEqual(scheduleRenovation([],may(2)),{today:may(2),start:null,finish:null,tasks:[]});
});

test('explicit duration offsets are discrete scenarios, inclusive of target and due dates',()=>{
  const input=[task('review',5,{uncertainty,kind:'permit',due:may(4)})];
  const copy=structuredClone(input);
  const plan=scheduleRenovation(input,may(1),may(5));
  assert.deepEqual(input,copy);
  assert.equal(plan.finish,may(5));
  const range={p10:may(4),p50:may(5),p90:may(7),distribution:dates([4,0.2],[5,0.6],[7,0.2])};
  assert.deepEqual(plan.tasks[0].finishRange,{...range,source:'entered',onTime:0.2});
  assert.deepEqual(plan.finishRange,{...range,source:'project',onTime:0.8});
  const elapsed=scheduleRenovation(input,may(6),may(5));
  assert.deepEqual(elapsed.finishRange.distribution,dates([6,0.8],[7,0.2]));
  assert.equal(elapsed.finishRange.onTime,0);
  const actual=scheduleRenovation([{...input[0],done:true,completedOn:may(4)}],may(5));
  assert.equal(actual.finish,may(4));
  assert.ok(!actual.finishRange);
});

test('the project takes the last finish in each path and never sums marginal percentiles',()=>{
  const first=task('frames',4,{uncertainty});
  const second=task('glass',4,{uncertainty,kind:'material'});
  const install=task('install',1,{dependsOn:['frames','glass']});
  const plan=scheduleRenovation([install,first,second],may(1),may(5));
  assert.deepEqual(plan.tasks[0].finishRange.distribution,dates([4,.04],[5,.60],[7,.36]));
  assert.equal(plan.tasks[0].finishRange.source,'dependencies');
  assert.equal(plan.finishRange.p10,may(5));
  assert.equal(plan.finishRange.onTime,.64);
  assert.deepEqual(scheduleRenovation([first,second],may(1)).finishRange.distribution,dates([3,.04],[4,.60],[6,.36]));
  const absorbed=scheduleRenovation([first,{...install,start:may(8),dependsOn:['frames']}],may(1));
  assert.deepEqual(absorbed.finishRange.distribution,dates([8,1]));
});

test('shared prerequisites and same-crew observations stay correlated across the graph',()=>{
  const source=task('permit',2,{kind:'permit',uncertainty});
  const branches=['one','two'].map(id=>task(id,1,{dependsOn:['permit']}));
  assert.deepEqual(scheduleRenovation([source,...branches],may(1)).finishRange.distribution,
    dates([2,.2],[3,.6],[5,.2]));

  const {state:{model}}=setupArguments('survey',{roomId:'mezzanine',levelId:'attic'});
  const records=[measured('lobby',2),measured('office',4)];
  const a=task(model.rooms[0].id,6,{start:may(6),labor:labor(12)});
  const b=task(model.levels[0].id,6,{start:may(6),labor:labor(12),dependsOn:[a.id]});
  const plan=scheduleRenovation([a,b,...records],may(5));
  assert.equal(plan.tasks[0].estimatedDays,3); // pooled point retained
  assert.equal(plan.finish,may(11));
  assert.equal(plan.tasks[1].finishRange.source,'labor');
  assert.equal(plan.tasks[1].finishRange.sampleCount,2);
  assert.deepEqual(plan.finishRange.distribution,dates([9,.5],[13,.5]));
  assert.equal(plan.finishRange.p50,may(9)); // earliest date that reaches 50%
  const explicit=scheduleRenovation([{...a,uncertainty},...records],may(5));
  assert.equal(explicit.tasks[0].finishRange.source,'entered');
  assert.deepEqual(explicit.finishRange.distribution,dates([7,.2],[8,.6],[10,.2]));
  for(const key of ['trade','unit','crewId']) {
    const other={...records[0],labor:{...labor(12),[key]:'other'}};
    assert.ok(!scheduleRenovation([a,records[1],other],may(5)).finishRange);
  }
  const ongoing=task('ongoing',3,{start:may(4),labor:labor(12)});
  assert.ok(!scheduleRenovation([ongoing,...records],may(5)).finishRange);
});

test('shipment windows vary around the actual supplier ETA and cannot release a task before order prerequisites',()=>{
  const ship=task('shipment',10,{kind:'material',expectedDelivery:may(6),uncertainty});
  const install=task('install',1,{dependsOn:['shipment']});
  const plan=scheduleRenovation([ship,install],may(1));
  assert.deepEqual(plan.finishRange.distribution,dates([6,.2],[7,.6],[9,.2]));
  const late=scheduleRenovation([{...ship,dependsOn:['approval']},install,task('approval',6)],may(1),may(8));
  assert.deepEqual(late.finishRange.distribution,dates([8,.8],[9,.2]));
  assert.equal(late.finishRange.provisional,true);
  assert.ok(!Object.hasOwn(late.finishRange,'onTime'));
});

test('available inspection dates stay discrete and missing openings suppress deadline odds',()=>{
  const work=task('wiring',4,{uncertainty});
  const inspect=task('inspection',1,{kind:'permit',dependsOn:['wiring'],bookedOn:may(5),openings:[may(5),may(9)]});
  const move=task('move',1,{dependsOn:['inspection'],due:may(8)});
  const plan=scheduleRenovation([work,inspect,move],may(1),may(6));
  assert.deepEqual(plan.finishRange.distribution,dates([6,.8],[10,.2]));
  assert.equal(plan.finishRange.onTime,.8);
  assert.equal(plan.finishRange.conditional,true);
  assert.equal(plan.tasks[2].finishRange.conditional,true);
  assert.equal(plan.tasks[2].finishRange.onTime,.8);
  assert.equal(plan.tasks[1].bookedOn,may(5));
  const missing=scheduleRenovation([work,{...inspect,openings:[may(5)]},move],may(1),may(6));
  assert.equal(missing.finishRange.provisional,true);
  assert.equal(missing.tasks[2].finishRange.provisional,true);
  assert.ok(!Object.hasOwn(missing.finishRange,'onTime'));
  assert.ok(!Object.hasOwn(missing.tasks[2].finishRange,'onTime'));
  const unlisted=scheduleRenovation([task('wiring',4),{...inspect,openings:[may(2)],uncertainty},move],may(1));
  assert.equal(unlisted.finishRange.conditional,true);
  assert.equal(unlisted.finishRange.provisional,true);
});

test('bounded bins preserve probabilities and compute deadline odds from ungrouped dates',()=>{
  const observations=Array.from({length:8},(_,i)=>measured(String(i),i+1));
  const next=task('finish',4,{start:may(10),labor:labor(12)});
  const {finishRange:r}=scheduleRenovation([...observations,next],may(9),may(12));
  assert.ok(r.distribution.length<=6);
  assert.ok(r.distribution.some(item=>item.endDate>item.date));
  assert.equal(r.distribution.reduce((total,item)=>total+item.probability,0),1);
  assert.deepEqual([r.p10,r.p50,r.p90,r.onTime],[may(10),may(13),may(17),.375]);
});

test('large plans are bounded, reproducible and independent of task order',()=>{
  const chain=Array.from({length:renovationLimits.tasks},(_,i)=>task(String(i),4,{uncertainty,
    ...(i && {dependsOn:[String(i-1)]})}));
  const plan=scheduleRenovation(chain,may(1));
  assert.equal(plan.finishRange.approximate,true);
  assert.deepEqual(plan.tasks[0].finishRange.distribution,dates([3,.2],[4,.6],[6,.2]));
  assert.deepEqual(plan.finishRange,scheduleRenovation([...chain].reverse(),may(1)).finishRange);
  for(const {finishRange} of plan.tasks) {
    assert.ok(finishRange.distribution.length<=6);
    assert.ok(Math.abs(finishRange.distribution.reduce((s,x)=>s+x.probability,0)-1)<1e-12);
  }
});

test('reject malformed offsets, invalid targets and simulated dates outside the calendar',()=>{
  for(const bad of [null,[],{},false,'',1,{earlyDays:1},{lateDays:2},{earlyDays:0,lateDays:0},
    {...uncertainty,lateDays:3651},{...uncertainty,earlyDays:-1},{...uncertainty,lateDays:1.5},
    {...uncertainty,earlyDays:'2'},{...uncertainty,mode:'auto'}]) {
    assert.throws(()=>scheduleRenovation([task('a',2,{uncertainty:bad})],may(1)),invalid);
  }
  for(const bad of [false,null,0,'2031-02-29','invalid']) assert.throws(()=>scheduleRenovation([],may(1),bad),invalid);
  assert.throws(()=>scheduleRenovation([task('a',1,{start:'9999-12-30',uncertainty})],may(1)),invalid);
  const clamped=scheduleRenovation([task('a',1,{uncertainty:{earlyDays:3650,lateDays:0}})],may(1));
  assert.deepEqual(clamped.finishRange.distribution,dates([1,1]));
});

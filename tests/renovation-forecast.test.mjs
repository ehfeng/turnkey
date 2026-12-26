import assert from 'node:assert/strict';
import test from 'node:test';
import { scheduleRenovation } from '../shared/renovation.mjs';
import { applySiteUpdate } from '../shared/renovation-forecast.mjs';

const may = day => '2027-05-'+String(day).padStart(2,'0');
const labor = quantity => ({crewId:'crew42',trade:'Tile',unit:'ft²',quantity});
const work = {title:'Kitchen tile',id:'kitchen',kind:'work',owner:'Glaze crew',days:6,start:may(1),labor:labor(300)};
const entry = {...work,title:'Entry tile',id:'entry',start:'2027-04-20',days:4,labor:labor(200),done:true,completedOn:'2027-04-23',activeDays:4};
const bathroom = {...work,title:'Bath tile',id:'bath',dependsOn:['kitchen'],days:8,labor:labor(350)};
const inspection = {id:'inspection',title:'Final inspection',kind:'permit',days:1,start:may(1),
  dependsOn:['fit'],bookedOn:may(19),openings:[15,19,22,26].map(may)};
const tasks = [
  entry, work, bathroom,
  {id:'vanity',title:'Vanity',kind:'material',days:12,start:may(1)},
  {id:'fit',title:'Final fit-out',kind:'work',days:2,start:may(1),dependsOn:['bath','vanity']},
  inspection,
  {id:'move',title:'Move in',kind:'work',start:may(1),days:1,dependsOn:['inspection']},
];
const row = (impact,id) => impact.changes.find(change => change.id === id);
const invalid = {status:400,code:'invalid_renovation'};

for (const [label,day,activeDays,bathDays,fitDay,slot,finish] of [
  ['early',4,4,6,13,15,16],
  ['as planned',6,6,7,14,19,20],
  ['late, all active',9,9,10,20,22,23],
  ['late with supplier wait',9,6,7,17,19,20],
]) test('site forecast follows pooled production, delivery and openings when kitchen is '+label, () => {
  const original = structuredClone(tasks);
  const update = {taskId:'kitchen',completedOn:may(day),activeDays,note:'Handover'};
  const {tasks:next,schedule,impact} = applySiteUpdate(tasks,update,may(day),may(1));
  assert.deepEqual(tasks,original);
  assert.deepEqual(next[1],{...work,done:true,completedOn:may(day),activeDays});
  assert.deepEqual(next[2],bathroom); // original manual estimate retained
  assert.deepEqual(next[5],inspection); // opening availability is not a booking
  assert.deepEqual(impact.update,update);
  assert.equal(impact.beforeFinish,may(20));
  assert.equal(impact.afterFinish,may(finish));
  assert.equal(impact.deltaDays,finish-20);
  assert.equal(schedule.finish,may(finish));
  assert.equal(schedule.tasks[2].estimatedDays,bathDays);
  assert.equal(schedule.tasks[4].scheduledStart,may(fitDay));
  assert.equal(schedule.tasks[5].scheduledStart,may(slot));
  const tile = row(impact,'bath');
  assert.equal(tile.owner,work.owner);
  assert.equal(tile.beforeDays,7);
  assert.equal(tile.afterDays,bathDays);
  assert.equal(tile.beforePace.sampleCount,1);
  assert.equal(tile.pace.sampleCount,2);
  assert.equal(tile.pace.totalQuantity,500);
  assert.equal(tile.pace.activeDays,4+activeDays);
  assert.equal(tile.deltaDays,day+bathDays-13);
  assert.equal(row(impact,'kitchen').afterDays,day);
  assert.equal(row(impact,'kitchen').deltaDays,day-6);
  if (day===4) {
    assert.equal(row(impact,'vanity').deltaDays,0);
    assert.match(row(impact,'fit').reason,/Bath tile finishes 3 days earlier, but Vanity holds this start until May 13/);
    assert.match(row(impact,'inspection').reason,/1 day earlier.*4 days earlier/);
    assert.match(impact.summary,/4 days earlier/);
  }
  if (day!==6) {
    assert.equal(row(impact,'inspection').bookedOn,may(19));
    assert.equal(row(impact,'inspection').deltaDays,slot-19);
    assert.match(row(impact,'inspection').reason,slot===19?/same opening/:/booking stays/);
  }
});

test('a late report separates the passage of time from new evidence, skipping unmeasured work', () => {
  const {impact} = applySiteUpdate(tasks,{taskId:'kitchen',completedOn:may(4)},may(10),may(1));
  assert.equal(impact.beforeFinish,may(20));
  assert.equal(impact.clockDays,3);
  assert.match(impact.summary,/Without this report.*May 23/);
  assert.match(row(impact,'kitchen').reason,/Without active days/);
  assert.equal(row(impact,'bath').pace.sampleCount,1);
  assert.equal(row(impact,'bath').afterDays,7);
});

test('estimate only learns from earlier comparable measurements, and handles decimal quantities', () => {
  const other = ['crewId','trade','unit'].map(key => ({...entry,id:key,labor:{...entry.labor,[key]:'other'}}));
  const active = {...bathroom,id:'active',dependsOn:[],start:may(3)};
  const {schedule} = applySiteUpdate([...tasks,...other,active],{taskId:'kitchen',completedOn:may(4),activeDays:4},may(4));
  assert.equal(schedule.tasks[2].estimatedDays,6);
  assert.equal(schedule.tasks.at(-1).estimatedDays,7);
  assert.equal(scheduleRenovation([work],may(1)).tasks[0].estimatedDays,work.days);
  const decimal = [{...entry,labor:labor(0.7),activeDays:1},{...work,labor:labor(2.1)}];
  assert.equal(scheduleRenovation(decimal,may(1)).tasks[1].estimatedDays,3);
  const huge = [{...entry,labor:labor(Number.MIN_VALUE)},work];
  const result = scheduleRenovation(huge,may(1)).tasks[1];
  assert.equal(result.paceOutOfRange,true);
  assert.equal(result.estimatedDays,work.days);
});

test('estimates pool all observations but only send the latest four examples', () => {
  const history = Array.from({length:12},(_,i)=>({...entry,id:String(i),completedOn:may(i+1)}));
  const {impact} = applySiteUpdate([...history,work,bathroom],{taskId:'kitchen',completedOn:may(13),activeDays:6},may(13));
  const {pace} = row(impact,'bath');
  assert.equal(pace.sampleCount,13);
  assert.equal(pace.totalQuantity,2700);
  assert.deepEqual(pace.samples.map(item => item.id),['kitchen','11','10','9']);
});

test('after openings run out leave the plan readable with a flagged earliest date', () => {
  const {impact,schedule} = applySiteUpdate(tasks,{taskId:'kitchen',completedOn:may(25)},may(25),may(1));
  assert.ok(schedule.tasks[5].needsOpening);
  assert.ok(row(impact,'inspection').needsOpening);
  assert.match(impact.summary,/lower bound/);
  assert.ok(scheduleRenovation(tasks,may(31)).tasks[5].needsOpening);
});

test('a parallel path can absorb a completion change and explain why', () => {
  const slower = {id:'counter',kind:'material',title:'Countertop',days:18,start:may(1)};
  const {impact} = applySiteUpdate([work,slower],{taskId:'kitchen',completedOn:may(4)},may(4));
  assert.equal(impact.deltaDays,0);
  assert.match(row(impact,'counter').reason,/sets the project finish/);
});

test('rejects duplicate reports and invalid measurements, metadata and openings', () => {
  const valid = {taskId:'kitchen',completedOn:may(4),activeDays:4};
  for (const patch of [
    {taskId:'entry'}, {taskId:'unknown'}, {taskId:'vanity'}, {completedOn:may(9)}, {completedOn:null},
    {activeDays:-1}, {activeDays:0}, {activeDays:4.2}, {activeDays:3651}, {activeDays:null},
    {note:'a'.repeat(2001)}, {note:35}, {note:'\x01'}, {unknown:1},
  ]) assert.throws(() => applySiteUpdate(tasks,{...valid,...patch},may(4),may(1)),invalid);
  assert.throws(() => applySiteUpdate(tasks,valid,may(4),may(5)),invalid);
  for (const patch of [
    {activeDays:5}, {bookedOn:may(7)}, {openings:[may(1)]}, {kind:'material'}, {labor:null},
    ...[{trade:' Tile'}, {unit:'x'.repeat(65)}, {crewId:'bad id'}, {quantity:0}, {quantity:1e10}, {quantity:'4'}, {extra:1}]
      .map(fields => ({labor:{...work.labor,...fields}})),
  ]) assert.throws(() => scheduleRenovation([{...work,...patch}],may(1)),invalid);
  for (const patch of [
    {openings:[]}, {openings:[may(3),may(2)]}, {openings:[may(4),may(4)]}, {openings:[may(32)]}, {bookedOn:'now'},
  ]) assert.throws(() => scheduleRenovation([{...inspection,dependsOn:[],...patch}],may(1)),invalid);
});

test('range-only changes propagate through the full chain even if all central dates hold', () => {
  const chain = [
    {...work,uncertainty:{earlyDays:2,lateDays:3}},
    bathroom,
    {id:'clean',kind:'work',title:'Clean',days:1,start:may(1),dependsOn:['bath']},
    {id:'keys',kind:'work',title:'Handover',days:1,start:may(1),dependsOn:['clean']},
  ];
  const {impact} = applySiteUpdate(chain,{taskId:work.id,completedOn:may(6)},may(6),may(1),may(16));
  assert.equal(impact.deltaDays,0);
  assert.equal(impact.beforeRange.onTime,0.8);
  assert.equal(impact.afterRange,undefined);
  assert.equal(row(impact,'clean').beforeRange.source,'dependencies');
  assert.equal(row(impact,'clean').afterRange,undefined);
  assert.equal(row(impact,'kitchen').actual,true);
  assert.equal(impact.allCompleted,false);
  assert.match(impact.summary,/No spread is modeled now/);
  const finished = applySiteUpdate([chain[0]],{taskId:work.id,completedOn:may(6)},may(6));
  assert.equal(finished.impact.allCompleted,true);
  assert.match(finished.impact.summary,/All tasks are complete/);
});

test('ETA offsets carry forward, can be cleared and cannot be attached to an actual delivery', () => {
  const uncertainty = {earlyDays:1,lateDays:2};
  const material = {...tasks[3],expectedDelivery:may(8),uncertainty};
  const update = {taskId:material.id,expectedDelivery:may(10)};
  const moved = applySiteUpdate([material],update,may(2));
  assert.deepEqual(moved.tasks[0].uncertainty,uncertainty);
  assert.equal(moved.impact.afterRange.p90,may(12));
  const cleared = applySiteUpdate(moved.tasks,{...update,uncertainty:null},may(2));
  assert.equal(cleared.tasks[0].uncertainty,undefined);
  assert.equal(cleared.impact.afterRange,undefined);
  assert.throws(()=>applySiteUpdate(moved.tasks,{...update,uncertainty},may(2)),invalid);
  assert.throws(()=>applySiteUpdate([material],{taskId:material.id,completedOn:may(2),uncertainty},may(2)),invalid);
});

test('a large comparison keeps production totals but caps repeated examples for receipt storage', () => {
  const label = '界'.repeat(64);
  const template = {...work,title:'界'.repeat(160),owner:'界'.repeat(160),labor:{...labor(1),trade:label,unit:label}};
  const graph = Array.from({length:300},(_,i) => ({
    ...template,id:String(i),
    ...(i<4 ? {done:true,completedOn:'2027-04-30',activeDays:1} :
      {uncertainty:{earlyDays:1,lateDays:6},...(i>4 ? {dependsOn:[String(i-1)]} : {})}),
  }));
  const {impact} = applySiteUpdate(graph,{taskId:'4',completedOn:may(1),activeDays:1},may(1));
  assert.equal(impact.changes.length,296);
  assert.equal(impact.changes[1].pace.sampleCount,5);
  assert.equal(impact.changes[1].pace.samples.length,1);
  assert.equal(impact.changes.at(-1).afterRange.distribution.length,6);
  assert.ok(Buffer.byteLength(JSON.stringify(impact))<1.5*1024*1024);
});

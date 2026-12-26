import test from 'node:test';
import assert from 'node:assert/strict';
import {renovationRisk} from '../prototypes/renovation-risk/model.mjs';
import {scheduleRenovation} from '../shared/renovation.mjs';
import {setupArguments} from './fixtures/native-home.mjs';

const row = (risk,id)=>risk.tasks.find(task=>task.id===id);
const reports = ['before','early','slow','wait'];

test('early work reduces the risk of missing the booked slot even if the median holds',()=>{
  const before=renovationRisk();
  const early=renovationRisk({report:'early'});
  assert.equal(before.p50,20);
  assert.equal(early.p50,20);
  assert.equal(before.onTime,0.664);
  assert.equal(early.onTime,0.83);
  assert.equal(early.pace.rate,62.5);
  assert.equal(row(early,'bath').days,6);
  const shipping=renovationRisk({report:'early',confirmed:true});
  assert.equal(shipping.onTime,0.97);
  assert.equal(shipping.p50,early.p50);
  assert.equal(early.p90,23);
  assert.equal(shipping.p90,20);
  assert.ok(shipping.distribution.some(({day})=>day>shipping.p90));
});

test('waiting and working for the same elapsed period give different forecasts',()=>{
  const slow=renovationRisk({report:'slow'});
  const wait=renovationRisk({report:'wait'});
  assert.equal(row(slow,'kitchen').p50,row(wait,'kitchen').p50);
  assert.equal(slow.pace.activeDays-wait.pace.activeDays,3);
  assert.equal(row(slow,'bath').days,10);
  assert.equal(row(wait,'bath').days,7);
  assert.deepEqual([slow.p50,slow.p90],[23,27]);
  assert.deepEqual([wait.p50,wait.p90],[20,23]);
});

test('May 15 requires both the hypothetical slot and completed fit-out by May 14',()=>{
  const early={report:'early',target:16};
  assert.equal(renovationRisk(early).onTime,0);
  const open = renovationRisk({...early,earlierSlot:true});
  // Bath is ready by May 11. A May 11 delivery always fits, May 12
  // additionally requires the 2-day fit. Later deliveries never fit.
  assert.equal(open.onTime,0.15+0.50*0.85);
  assert.equal(open.p50,16);
  assert.equal(renovationRisk({...early,earlierSlot:true,confirmed:true}).onTime,0.90*0.85);
  assert.equal(renovationRisk({...early,earlierSlot:true,report:'slow'}).onTime,0);
});

test('all outcome mass survives scheduling and target changes only affect the CDF',()=>{
  for (const report of reports) for (const confirmed of [false,true]) for (const earlierSlot of [false,true]) {
    const options={report,confirmed,earlierSlot};
    const risk=renovationRisk(options);
    for (const task of risk.tasks) {
      assert.ok(task.p10<=task.p50 && task.p50<=task.p90);
      assert.ok(task.startP10<=task.start && task.start<=task.startP90);
      assert.ok(task.daysP10<=task.days && task.days<=task.daysP90);
      assert.ok(Math.abs(task.distribution.reduce((sum,d)=>sum+d.probability,0)-1)<1e-12);
    }
    for (const target of [15,16,19,20,23,27]) {
      const changed=renovationRisk({...options,target});
      assert.deepEqual(changed.distribution,risk.distribution);
      const cdf=risk.distribution.reduce((sum,d)=>sum+(d.day<=target?d.probability:0),0);
      assert.ok(Math.abs(changed.onTime-cdf)<1e-12);
    }
  }
});

test('central labor estimates match the Turnkey scheduler on an independent room and level',()=>{
  const {state:{model}}=setupArguments('drawing',{roomId:'greenhouse',levelId:'terrace'});
  const tile=(id,quantity)=>({id,title:id,kind:'work',days:7,start:'2027-05-01',
    labor:{crewId:'other-crew',trade:'floor',unit:'sq ft',quantity}});
  for (const report of reports) {
    const risk=renovationRisk({report});
    const first=tile(model.levels[0].id,300);
    if (report!=='before') Object.assign(first,{done:true,activeDays:risk.pace.samples[1].activeDays,
      completedOn:'2027-05-0'+row(risk,'kitchen').p50});
    const schedule=scheduleRenovation([
      {...tile('hall',200),start:'2027-04-01',done:true,completedOn:'2027-04-04',activeDays:4},
      first,{...tile(model.rooms[0].id,350),dependsOn:[first.id]},
    ],first.completedOn ?? first.start);
    assert.equal(schedule.tasks[2].estimatedDays,row(risk,'bath').days);
    assert.equal(Number(schedule.finish.slice(-2)),row(risk,'bath').p50);
  }
});

test('Gantt coverage shows a certain span and weighted edges, including days before the finish',()=>{
  const early=renovationRisk({report:'early'});
  assert.deepEqual(row(early,'kitchen').occupancy,[1,2,3,4].map(day=>({day,probability:1})));
  assert.deepEqual(row(early,'bath').occupancy,[
    ...[5,6,7,8,9].map(day=>({day,probability:1})),
    {day:10,probability:0.8},{day:11,probability:0.2},
  ]);
  const before=renovationRisk();
  assert.deepEqual(row(before,'bath').occupancy.slice(0,4),[
    {day:6,probability:0.2},{day:7,probability:0.8},{day:8,probability:0.8},{day:9,probability:1},
  ]);
  assert.deepEqual(row(renovationRisk({report:'wait'}),'kitchen').occupancy,
    Array.from({length:9},(_,i)=>({day:i+1,probability:1})));
});

test('Gantt coverage preserves milestone gaps and totals the expected elapsed days',()=>{
  for (const report of reports) for (const confirmed of [false,true]) for (const earlierSlot of [false,true]) {
    const risk=renovationRisk({report,confirmed,earlierSlot});
    for (const task of risk.tasks) {
      assert.ok(task.occupancy.every(({day,probability},i,all)=>
        probability>0 && probability<=1 && (!i || day>all[i-1].day)));
      if (['vanity','inspection','move'].includes(task.id)) assert.deepEqual(task.occupancy,task.distribution);
    }
    const expectedFit=row(risk,'fit').occupancy.reduce((sum,d)=>sum+d.probability,0);
    assert.ok(Math.abs(expectedFit-(0.85*2+0.15*3))<1e-12);
  }
  const risk=renovationRisk({report:'early',earlierSlot:true});
  assert.deepEqual(row(risk,'inspection').occupancy.map(d=>d.day),[15,19,22,26]);
});

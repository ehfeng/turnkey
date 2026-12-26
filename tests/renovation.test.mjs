import assert from 'node:assert/strict';
import test from 'node:test';
import { renovationLimits, scheduleRenovation } from '../shared/renovation.mjs';

const today = '2028-02-28';
const permit = {id: 'permit', kind: 'permit', title: 'Plan review', start: today, days: 3};
const order = {id: 'order', kind: 'material', title: 'Tile delivery', owner: 'Stone Yard', start: today, days: 5};
const install = {
  id: 'install', kind: 'work', title: 'Lay tile', owner: 'Finishes team', notes: 'East room\nCheck layout',
  start: '2028-03-02', days: 2, dependsOn: ['permit', 'order'], due: '2028-03-05',
};
const plan = tasks => scheduleRenovation(tasks, today);

test('renovation schedules parallel permit and material lead time before contractor work', () => {
  const input = [install, permit, order];
  const original = structuredClone(input);
  const {start, finish, tasks} = plan(input);
  assert.deepEqual(input, original);
  assert.equal(start, today);
  assert.equal(finish, '2028-03-05');
  const [work, review, delivery] = tasks;
  assert.equal(review.finish, '2028-03-01'); // includes leap day
  assert.equal(delivery.finish, '2028-03-03');
  assert.equal(review.critical, false);
  assert.equal(delivery.critical, true);
  assert.deepEqual(work, {
    ...install, scheduledStart: '2028-03-04', finish, blockedBy: ['permit', 'order'],
    delayDays: 2, overdueDays: 0, lateDays: 0, critical: true,
  });
});

test('an order deadline accounts for the inclusive lead time across leap day', () => {
  const [delivery] = plan([{...order, due:'2028-03-02'}]).tasks;
  assert.equal(delivery.orderBy,'2028-02-27');
  assert.equal(delivery.lateDays,1);
  assert.equal(plan([order]).tasks[0].orderBy,undefined);
});

test('an open estimate can be underway, then overrun and move subsequent work', () => {
  const tasks = [permit, order, install, { ...permit, id: 'inspect', days: 1, dependsOn: ['install'] }];
  const [review, delivery, work, inspection] = scheduleRenovation(tasks, '2028-03-05').tasks;
  assert.equal(review.finish, '2028-03-05');
  assert.equal(review.overdueDays, 4);
  assert.equal(delivery.overdueDays, 2);
  assert.equal(delivery.scheduledStart, today);
  assert.equal(work.scheduledStart, '2028-03-06');
  assert.equal(work.lateDays, 2);
  assert.equal(work.overdueDays, 0);
  assert.deepEqual(inspection.blockedBy, ['install']);
  assert.equal(inspection.scheduledStart, '2028-03-08');
  assert.equal(inspection.finish, '2028-03-08');
  assert.ok([review, delivery, work, inspection].every(task => task.critical));
  assert.equal(scheduleRenovation(tasks, '2028-02-29').tasks[1].finish, '2028-03-03');
});

test('completion freezes dates and clears blockers, even when another estimate later slips', () => {
  const tasks = [permit, { ...order, done: true }, { ...install, done: true }];
  const [review, delivery, work] = scheduleRenovation(tasks, '2028-03-09').tasks;
  assert.equal(delivery.finish, '2028-03-03');
  assert.equal(work.scheduledStart, '2028-03-04');
  assert.equal(work.finish, '2028-03-05');
  assert.deepEqual(work.blockedBy, []);
  assert.equal(work.overdueDays, 0);
  assert.equal(work.critical, false);
  assert.equal(review.critical, true);
  const allDone = plan(tasks.map(task => ({ ...task, done: true })));
  assert.ok(allDone.tasks.every(task => !task.critical));
});

test('actual early or late delivery overrides estimates and scheduled start never follows finish', () => {
  const tasks = [
    { ...permit, done: true, completedOn: '2028-02-27', due: '2028-02-26' },
    { ...order, done: true, completedOn: today },
    install,
  ];
  const [review, , work] = plan(tasks).tasks;
  assert.equal(review.scheduledStart, '2028-02-27');
  assert.equal(review.finish, review.scheduledStart);
  assert.equal(review.delayDays, 0);
  assert.equal(review.lateDays, 1);
  assert.equal(work.scheduledStart, install.start);
  assert.deepEqual(work.blockedBy, []);
  tasks[1].completedOn = '2028-03-06';
  assert.equal(scheduleRenovation(tasks, '2028-03-06').tasks[2].scheduledStart, '2028-03-07');
  tasks[1] = order;
  assert.deepEqual(plan(tasks).tasks[2].blockedBy, ['order']);
});

test('calendar boundaries and release dates preserve slack', () => {
  const task = { ...order, start: '2028-12-31', days: 2 };
  const later = { ...install, start: '2029-01-03', dependsOn: ['order'] };
  const {tasks, finish} = plan([task, later]);
  assert.equal(tasks[0].finish, '2029-01-01');
  assert.equal(tasks[0].critical, false);
  assert.equal(tasks[1].delayDays, 0);
  assert.equal(finish, '2029-01-04');
  assert.deepEqual(plan([]), {today, start: null, finish: null, tasks: []});
});

test('rejects malformed and ambiguous records, impossible dates and invalid dependency graphs', () => {
  const invalid = {status: 400, code: 'invalid_renovation'};
  for (const patch of [
    {id: ''}, {id: 'x y'}, {id: 'a'.repeat(65)}, {title: ' '}, {title: 'a'.repeat(161)},
    {kind: 'fee'}, {start: '2027-02-29'}, {start: '0000-01-01'}, {due: '2028-1-1'}, {due: null},
    {start: '9999-12-31', days: 1}, {days: -1}, {days: 1.5}, {days: 0}, {days: 3651}, {days: '2'},
    {done: 1}, {completedOn: today}, {done: true, completedOn: '2028-02-29'},
    {notes: 'a'.repeat(2001)}, {owner: 'bad\nline'}, {owner: null}, {unexpected: true},
    {dependsOn: null}, {dependsOn: [3]}, {dependsOn: ['permit']}, {dependsOn: ['order', 'order']},
  ]) assert.throws(() => plan([{ ...permit, ...patch }, order]), invalid, JSON.stringify(patch));
  for (const tasks of [null, [null], [permit, permit], [install], [order, install, {...permit, dependsOn: ['install'], done: true}]]) {
    assert.throws(() => plan(tasks), invalid);
  }
  assert.throws(() => scheduleRenovation([], '2028-02-30'), invalid);
});

test('handles the longest allowed chain and bounds storage by UTF-8 bytes', () => {
  const chain = Array.from({length: renovationLimits.tasks}, (_, i) => ({
    ...order, id: String(i), days: 1, dependsOn: i ? [String(i - 1)] : [],
  })).reverse();
  assert.ok(plan(chain).tasks.every(task => task.critical));
  assert.throws(() => plan([...chain, permit]), /300/);
  assert.throws(() => plan(chain.map(task => ({...task, notes: '界'.repeat(800)}))), /512 KiB/);
});

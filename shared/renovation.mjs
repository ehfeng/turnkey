import { DesignError } from './design.mjs';
import { finishRanges, permitStart } from './renovation-ranges.mjs';

export const renovationLimits = Object.freeze({
  tasks: 300, id: 64, title: 160, owner: 160, notes: 2000, days: 3650,
  dependsOn: 50, openings: 100, quantity: 1e9, bytes: 524288, idPattern: '^[A-Za-z0-9_-]+$',
});
const limits = renovationLimits;
const fields = new Set(['id', 'title', 'kind', 'start', 'days', 'owner', 'notes', 'dependsOn', 'due', 'done', 'completedOn',
  'labor', 'activeDays', 'openings', 'bookedOn', 'expectedDelivery', 'uncertainty']);
const idPattern = new RegExp(limits.idPattern);
const validId = value => typeof value === 'string' && value.length <= limits.id && idPattern.test(value);
const day = 86400000;
const iso = n => new Date(n * day).toISOString().slice(0, 10);
const lastDay = Date.parse('9999-12-31') / day;

function invalid(message) {
  throw new DesignError(400, 'invalid_renovation', message);
}

// Count UTC calendar days, independent of local time and daylight saving changes.
function date(value, field) {
  const n = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value) / day : NaN;
  if (!Number.isInteger(n) || value.startsWith('0000') || iso(n) !== value) {
    invalid(`Use a valid YYYY-MM-DD date for ${field}.`);
  }
  return n;
}

// Only pool measured production by the same crew doing comparable work.
// An observation that finished on or after a task's start cannot have informed
// its estimate. This also keeps later reports from re-rating work in progress.
function measurements(tasks, task, scheduledStart) {
  if (!task.labor || task.done) return [];
  const {crewId,trade,unit} = task.labor;
  return tasks.filter(item => item.activeDays && item.completedOn < scheduledStart &&
    item.labor.crewId === crewId && item.labor.trade === trade && item.labor.unit === unit);
}

function productionDays(quantity,totalQuantity,activeDays,count) {
  const days = quantity * activeDays / totalQuantity;
  // Don't round the production rate for scheduling. Allow for floating point
  // noise when summing decimal quantities that land on a whole day.
  return Number.isFinite(days) ? Math.max(1, Math.ceil(days - Number.EPSILON * count * days)) : Infinity;
}

export function laborPace(tasks, task, scheduledStart, sampleLimit=0) {
  return pooledPace(measurements(tasks,task,scheduledStart),task,sampleLimit);
}

function pooledPace(measured,task,sampleLimit=0) {
  if (!measured.length) return;
  const {crewId,trade,unit,quantity} = task.labor;
  const totalQuantity = measured.reduce((sum, item) => sum + item.labor.quantity, 0);
  const activeDays = measured.reduce((sum, item) => sum + item.activeDays, 0);
  const estimatedDays = productionDays(quantity,totalQuantity,activeDays,measured.length);
  const pace = {crewId,trade,unit,quantity,totalQuantity,activeDays,sampleCount:measured.length,estimatedDays};
  if (sampleLimit) {
    pace.samples = measured.sort((a,b) => b.completedOn.localeCompare(a.completedOn)).slice(0,sampleLimit)
      .map(item => ({id:item.id, title:item.title, quantity:item.labor.quantity, activeDays:item.activeDays}));
  }
  return pace;
}

function validateTask(task, now) {
  if (!task || typeof task !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(task)) ||
      Object.keys(task).some(key => !fields.has(key))) invalid('Expected a renovation task with known fields only.');
  if (!validId(task.id)) invalid(`Use 1–${limits.id} letters, digits, underscores or hyphens for each task ID.`);
  for (const key of ['title', 'owner', 'notes']) {
    if (key !== 'title' && !Object.hasOwn(task, key)) continue;
    const value = task[key];
    const controls = key === 'notes' ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
    if (typeof value !== 'string' || value.length > limits[key] || controls.test(value) || (key === 'title' && !value.trim())) {
      invalid(`Enter a valid ${key} of up to ${limits[key]} characters for ${task.id}.`);
    }
  }
  if (!['permit', 'work', 'material'].includes(task.kind)) invalid('Choose permit, work or material for each task.');
  if (!Number.isInteger(task.days) || task.days < 1 || task.days > limits.days) {
    invalid(`Duration must be 1–${limits.days} whole calendar days.`);
  }
  if (Object.hasOwn(task, 'done') && typeof task.done !== 'boolean') invalid('Done must be true or false.');
  if (Object.hasOwn(task, 'dependsOn')) {
    const ids = task.dependsOn;
    if (!Array.isArray(ids) || ids.length > limits.dependsOn || new Set(ids).size !== ids.length || !ids.every(validId)) {
      invalid(`Choose up to ${limits.dependsOn} distinct prerequisites for ${task.title}.`);
    }
  }
  const start = date(task.start, 'start');
  const due = Object.hasOwn(task, 'due') ? date(task.due, 'due') : undefined;
  const completed = Object.hasOwn(task, 'completedOn') ? date(task.completedOn, 'completedOn') : undefined;
  if (completed !== undefined && (!task.done || completed > now)) {
    invalid('Only completed tasks can have a completion date, no later than today.');
  }
  if (Object.hasOwn(task, 'labor')) {
    const labor = task.labor;
    const label = value => typeof value === 'string' && value.length <= limits.id && value.trim() &&
      value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
    if (task.kind !== 'work' || !labor || typeof labor !== 'object' ||
        Object.keys(labor).some(key => !['crewId','trade','unit','quantity'].includes(key)) ||
        !validId(labor.crewId) || !label(labor.trade) || !label(labor.unit) ||
        !Number.isFinite(labor.quantity) || labor.quantity <= 0 || labor.quantity > limits.quantity) {
      invalid('Labor requires work with a crew ID, trade, unit and positive quantity up to '+limits.quantity+'.');
    }
  }
  if (Object.hasOwn(task, 'activeDays') && (!task.labor || completed === undefined ||
      !Number.isInteger(task.activeDays) || task.activeDays < 1 || task.activeDays > limits.days)) {
    invalid('Only completed labor with a completion date can have 1–'+limits.days+' active days.');
  }
  if (Object.hasOwn(task,'uncertainty')) {
    const u = task.uncertainty;
    const offset = n => Number.isInteger(n) && n>=0 && n<=limits.days;
    if (!u || typeof u !== 'object' || ![null,Object.prototype].includes(Object.getPrototypeOf(u)) ||
        Object.keys(u).some(k=>k!=='earlyDays' && k!=='lateDays') ||
        !offset(u.earlyDays) || !offset(u.lateDays) || !(u.earlyDays || u.lateDays)) {
      invalid('Supply earlyDays and lateDays as 0–'+limits.days+' whole days with at least one positive offset.');
    }
  }
  let delivery;
  if (Object.hasOwn(task,'expectedDelivery')) {
    delivery = date(task.expectedDelivery,'expectedDelivery');
    if (task.kind !== 'material' || delivery < start) invalid('Use a material delivery date on or after the earliest order date.');
  }
  let openings;
  if (Object.hasOwn(task, 'openings')) {
    if (task.kind !== 'permit' || !Array.isArray(task.openings) ||
        !task.openings.length || task.openings.length > limits.openings) {
      invalid('Supply 1–'+limits.openings+' start openings for a permit.');
    }
    openings = task.openings.map(slot => date(slot, 'openings'));
    if (openings.some((slot, i) => i && slot <= openings[i-1])) invalid('Order permit openings from earliest to latest without duplicates.');
  }
  let booked;
  if (Object.hasOwn(task, 'bookedOn')) {
    if (task.kind !== 'permit') invalid('Only a permit can have a booking date.');
    booked = date(task.bookedOn,'bookedOn');
  }
  return {task, start, due, completed, openings, booked, delivery, dependencies:[]};
}

/**
 * Input order is preserved. Start is an earliest date, finish is inclusive, and
 * each prerequisite releases its successors the following day. An unchecked
 * task can already be underway. If its estimate has elapsed, assume it could
 * finish today at the earliest. delayDays measures start slippage, overdueDays
 * measures an unfinished overrun and lateDays compares finish to an optional due.
 * Checked tasks use their actual completion date if supplied, otherwise their
 * baseline estimate. Outstanding predecessors cannot move a completed task.
 */
export function scheduleRenovation(tasks, today = new Date().toISOString().slice(0, 10), targetFinish) {
  const target = targetFinish === undefined ? undefined : date(targetFinish,'targetFinish');
  const now = date(today, 'today');
  if (!Array.isArray(tasks) || tasks.length > limits.tasks) invalid(`Provide up to ${limits.tasks} renovation tasks.`);
  const byId = new Map();
  for (const task of tasks) {
    const entry = validateTask(task, now);
    if (byId.has(task.id)) invalid(`Duplicate renovation task ID: ${task.id}.`);
    byId.set(task.id, entry);
  }
  if (new TextEncoder().encode(JSON.stringify(tasks)).length > limits.bytes) invalid('The renovation plan exceeds 512 KiB.');

  const ordered = [];
  function visit(entry) {
    if (entry.result) return;
    const {task, start, due, completed} = entry;
    if (entry.visiting) invalid(`Circular dependency involving ${task.title}.`);
    entry.visiting = true;
    const blockedBy = [];
    let baseline = start, forecast = start;
    for (const id of task.dependsOn ?? []) {
      const previous = byId.get(id);
      if (!previous) invalid(`Missing prerequisite ${id} for ${task.title}.`);
      visit(previous);
      entry.dependencies.push(previous);
      baseline = Math.max(baseline, previous.baselineFinish + 1);
      forecast = Math.max(forecast, previous.finish + 1);
      if (!task.done && !previous.task.done) blockedBy.push(id);
    }
    // Bookings remain facts. Openings are possible starts only. If none
    // remain, keep the earliest feasible date as a flagged lower bound so
    // that the schedule stays readable when the last opening passes.
    let needsOpening = false;
    if (entry.openings) {
      baseline = entry.openings.find(slot => slot >= baseline) ?? baseline;
      if (!task.done) {
        const slot = permitStart(entry.openings, forecast, now);
        needsOpening = slot === undefined;
        forecast = slot ?? Math.max(forecast,now);
      }
    }
    entry.baselineFinish = completed ?? (baseline + task.days - 1);
    entry.begin = task.done ? Math.min(baseline, entry.baselineFinish) : forecast;
    const scheduledStart = iso(entry.begin);
    const measured = measurements(tasks,task,scheduledStart);
    const pace = pooledPace(measured,task);
    const useManual = pace && pace.estimatedDays > limits.days;
    const estimatedDays = useManual ? task.days : pace?.estimatedDays ?? task.days;
    if (!useManual && measured.length>=2 && !task.uncertainty) {
      const durations = measured.map(m=>productionDays(task.labor.quantity,m.labor.quantity,m.activeDays,1));
      // Never silently discard one outlier and overstate confidence in the rest.
      if (durations.every(n=>n<=limits.days)) entry.durations = durations.sort((a,b)=>a-b);
    }
    // A supplier's ETA supersedes the quoted lead time. It cannot release
    // work before a prerequisite permits the order to start.
    const estimate = entry.delivery === undefined ? entry.begin + estimatedDays - 1 :
      Math.max(entry.begin,entry.delivery);
    entry.finish = task.done ? entry.baselineFinish : Math.max(now, estimate);
    // The calendar also needs a four-digit year for the exclusive end.
    if (entry.finish >= lastDay) invalid(`The schedule for ${task.title} must finish before 9999-12-31.`);
    entry.result = {
      ...task, scheduledStart, finish: iso(entry.finish), blockedBy,
      ...(task.labor && !task.done && {estimatedDays}),
      ...(useManual && {paceOutOfRange:true}),
      ...(!task.done && entry.delivery < entry.begin && {deliveryConflict:true}),
      ...(needsOpening && {needsOpening:true}),
      ...(!task.done && (needsOpening || (task.openings || task.bookedOn) && task.bookedOn !== scheduledStart)
        && {needsConfirmation:true}),
      delayDays: Math.max(0, entry.begin - start),
      overdueDays: task.done ? 0 : Math.max(0, now - estimate),
      lateDays: due === undefined ? 0 : Math.max(0, entry.finish - due),
      critical: false,
    };
    // Ordering on this day leaves exactly the quoted lead time to delivery.
    if (task.kind === 'material' && due !== undefined) {
      const latest = due - task.days + 1;
      if (latest >= Date.parse('0001-01-01') / day) entry.result.orderBy = iso(latest);
    }
    ordered.push(entry);
  }
  for (const entry of byId.values()) visit(entry);
  const start = Math.min(...ordered.map(entry => entry.begin));
  const finish = Math.max(...ordered.map(entry => entry.finish));

  const finishRange = finishRanges(ordered,now,target,iso,lastDay,invalid);

  // Walk backward from every last finisher through tight edges. Ties matter:
  // delaying either of two concurrent prerequisites can move the final date.
  for (const entry of ordered.reverse()) {
    if (entry.task.done) continue;
    if (entry.finish === finish) entry.result.critical = true;
    if (!entry.result.critical) continue;
    for (const id of entry.result.blockedBy) {
      const previous = byId.get(id);
      if (previous.finish + 1 === entry.begin) previous.result.critical = true;
    }
  }
  return {
    ...(targetFinish && {targetFinish}), ...(finishRange && {finishRange}),
    today, start: tasks.length ? iso(start) : null, finish: tasks.length ? iso(finish) : null,
    tasks: tasks.map(task => byId.get(task.id).result),
  };
}

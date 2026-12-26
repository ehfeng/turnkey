import { DesignError } from './design.mjs';
import { laborPace, renovationLimits, scheduleRenovation } from './renovation.mjs';

const difference = (after,before) => (Date.parse(after)-Date.parse(before))/86400000;
const count = days => days+' day'+(days===1?'':'s');
const shift = days => count(Math.abs(days))+(days<0?' earlier':' later');
const number = n => Number(n.toPrecision(6));
const byId = schedule => new Map(schedule.tasks.map(task => [task.id,task]));
const date = value => new Intl.DateTimeFormat('en-US',{timeZone:'UTC',month:'short',day:'numeric',year:'numeric'}).format(Date.parse(value));

function invalid(message) {
  throw new DesignError(400,'invalid_renovation',message);
}

function report(tasks, update, today) {
  if (!update || typeof update !== 'object' || Array.isArray(update) ||
      Object.keys(update).some(key => !['taskId','completedOn','activeDays','note','expectedDelivery','uncertainty'].includes(key)) ||
      (Object.hasOwn(update,'uncertainty') && !Object.hasOwn(update,'expectedDelivery')) ||
      Object.hasOwn(update,'completedOn') === Object.hasOwn(update,'expectedDelivery')) {
    invalid('Supply a task ID and either a completion date or a supplier delivery estimate.');
  }
  if (Object.hasOwn(update,'note') && (typeof update.note !== 'string' || update.note.length > renovationLimits.notes ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(update.note))) {
    invalid('Enter a valid site note of up to '+renovationLimits.notes+' characters.');
  }
  const task = tasks.find(item => item.id === update.taskId);
  if (!task) invalid('Choose an existing renovation task.');
  if (task.done) invalid('This task is already complete. Correct the existing record instead of counting it twice.');
  if (Object.hasOwn(update,'expectedDelivery')) {
    if (typeof update.expectedDelivery !== 'string' || update.expectedDelivery < today || Object.hasOwn(update,'activeDays')) {
      invalid('Use a current or future supplier date without active labor days.');
    }
    const revised = {...task,expectedDelivery:update.expectedDelivery};
    if (update.uncertainty === null) delete revised.uncertainty;
    else if (Object.hasOwn(update,'uncertainty')) revised.uncertainty = update.uncertainty;
    if (task.expectedDelivery === revised.expectedDelivery &&
        task.uncertainty?.earlyDays === revised.uncertainty?.earlyDays &&
        task.uncertainty?.lateDays === revised.uncertainty?.lateDays) invalid('This delivery estimate is already recorded.');
    return tasks.map(item => item === task ? revised : item);
  }
  if (typeof update.completedOn !== 'string') invalid('Supply the actual completion date.');
  return tasks.map(item => item !== task ? item : {
    ...item, done:true, completedOn:update.completedOn,
    ...(Object.hasOwn(update,'activeDays') && {activeDays:update.activeDays}),
  });
}

function explain(task, previous, pace, gate, old, current, target, finish, label) {
  if (task.id === target) {
    if (!task.done) {
      const eta = task.expectedDelivery === previous.expectedDelivery ? 'Supplier ETA remains ' : 'Supplier now expects delivery on ';
      const spread = task.uncertainty ? ' The estimate allows '+count(task.uncertainty.earlyDays)+' early and '+count(task.uncertainty.lateDays)+' late.'
        : previous.uncertainty ? ' The previous delivery range was cleared.' : '';
      return eta+date(task.expectedDelivery)+'.'+spread+' Receipt remains unconfirmed.';
    }
    if (task.activeDays) return 'Measured '+task.labor.quantity+' '+task.labor.unit+' in '+task.activeDays+' active '+(task.activeDays===1?'day':'days')+'.';
    if (task.labor) return 'Completion recorded. Without active days this adds no crew pace measurement.';
    return task.kind === 'material' ? 'Delivery reported on site.' : 'Completion reported on site.';
  }
  const parts = [];
  if (gate && !task.openings) {
    const wait = difference(task.scheduledStart,gate.finish)-1;
    const released = task.dependsOn.map(id => old.get(id)).find(prior =>
      difference(previous.scheduledStart,prior.finish) === 1 && prior.finish > current.get(prior.id).finish);
    if (wait === 0 && released && current.get(released.id).finish < gate.finish) {
      const gain = difference(released.finish,current.get(released.id).finish);
      parts.push(label(released.title)+' finishes '+count(gain)+' earlier, but '+label(gate.title)+' holds this start until '+date(task.scheduledStart)+'.');
    } else if (wait === 0) parts.push('Starts the day after '+label(gate.title)+'.');
    else if (task.scheduledStart === task.start) parts.push('The planned start leaves '+count(wait)+' after '+label(gate.title)+'.');
  }
  if (task.needsOpening) parts.push('No listed opening fits. This is the earliest possible start. Confirm a new date.');
  else if (task.openings && !task.done) {
    const gateShift = gate && difference(gate.finish,old.get(gate.id).finish);
    const slotShift = difference(task.scheduledStart,previous.scheduledStart);
    if (gateShift) {
      const consequence = slotShift ? 'the next available opening is '+shift(slotShift) : 'the same opening still fits';
      parts.push(label(gate.title)+' finishes '+shift(gateShift)+' and '+consequence+'.');
    } else {
      const prerequisite = gate ? ' after '+label(gate.title) : '';
      parts.push(slotShift ? 'First available opening'+prerequisite+'.' : 'The same opening still fits'+prerequisite+'.');
    }
    if (!task.bookedOn) parts.push('Booking unconfirmed.');
  }
  if (task.bookedOn && !task.done) {
    parts.push(task.bookedOn === task.scheduledStart ? 'The current booking still fits.'
      : 'The booking stays on '+date(task.bookedOn)+'. Confirm a change before relying on this forecast.');
  }
  if (task.paceOutOfRange) {
    parts.push('The learned duration exceeds '+count(renovationLimits.days)+'. Using the entered estimate.');
  } else if (pace) {
    parts.push(number(pace.totalQuantity)+' '+pace.unit+' in '+pace.activeDays+' active '+(pace.activeDays===1?'day':'days')+
      ' puts '+pace.quantity+' '+pace.unit+' at '+count(task.estimatedDays)+' rounded up.');
  }
  if (task.deliveryConflict) parts.push('The delivery estimate predates the earliest possible order. Confirm a new date.');
  if (task.overdueDays) parts.push('Still open '+count(task.overdueDays)+' beyond its estimate.');
  if (!parts.length) {
    if (task.finish === finish) parts.push('This task still sets the project finish.');
    else if (task.kind === 'material') parts.push('Delivery timing is unchanged.');
    else parts.push('The planned dates still fit.');
  }
  return parts.join(' ');
}

// Include the first unchanged constraint that absorbs a shift, plus any
// prerequisite that now sets the start. Don't send every task in the project.
function changes(before, after, update) {
  const old = byId(before), current = byId(after);
  const changed = new Set([update.taskId]);
  const sample = current.get(update.taskId);
  for (const task of after.tasks) {
    const previous = old.get(task.id);
    const comparable = sample.activeDays && !task.done && sample.completedOn < task.scheduledStart &&
      task.labor?.crewId === sample.labor.crewId && task.labor.trade === sample.labor.trade && task.labor.unit === sample.labor.unit;
    if (comparable || task.scheduledStart !== previous.scheduledStart || task.finish !== previous.finish ||
        JSON.stringify(task.finishRange) !== JSON.stringify(previous.finishRange) ||
        task.needsOpening !== previous.needsOpening || task.estimatedDays !== previous.estimatedDays) changed.add(task.id);
  }
  const include = new Set(changed);
  const gates = new Map();
  for (const task of after.tasks) {
    if (task.done) continue;
    if (task.needsConfirmation) include.add(task.id);
    if (!task.dependsOn?.length) continue;
    const prerequisites = task.dependsOn.map(id => current.get(id));
    const gate = prerequisites.reduce((a,b) => a.finish >= b.finish ? a : b);
    gates.set(task.id,gate);
    if (!changed.has(task.id) && !task.dependsOn.some(id => changed.has(id))) continue;
    include.add(task.id);
    if (difference(task.scheduledStart,gate.finish)===1) include.add(gate.id);
  }
  const final = after.tasks.find(task => task.finish === after.finish && include.has(task.id)) ??
    after.tasks.find(task => task.finish === after.finish);
  include.add(final.id);
  // Keep receipts under the storage row limit, including a 300-task
  // comparison with long Unicode names. Totals always cover every sample.
  const sampleLimit = include.size > 100 ? 1 : 4;
  const label = text => include.size > 100 && text.length > 32 ? Array.from(text).slice(0,31).join('')+'…' : text;
  return after.tasks.filter(task => include.has(task.id))
    .sort((a,b) => Number(b.id===update.taskId)-Number(a.id===update.taskId) ||
      a.scheduledStart.localeCompare(b.scheduledStart) || a.finish.localeCompare(b.finish))
    .map(task => {
      const previous = old.get(task.id);
      const {id,title,kind,owner,bookedOn,needsOpening} = task;
      const ids = task.dependsOn ?? [];
      const gate = gates.get(id);
      const prerequisites = gate ? [gate.id,...ids.filter(key => key !== gate.id)] : ids;
      const pace = !task.paceOutOfRange && laborPace(after.tasks,task,task.scheduledStart,sampleLimit);
      if (pace) for (const sample of pace.samples) sample.title = label(sample.title);
      const beforePace = !previous.paceOutOfRange && laborPace(before.tasks,previous,previous.scheduledStart);
      return {
        id,title,kind, ...(owner && {owner}), ...(bookedOn && {bookedOn}), ...(needsOpening && {needsOpening}),
        actual:Boolean(task.completedOn),...(task.due && {due:task.due}),
        ...(prerequisites.length && {prerequisites:prerequisites.slice(0,sampleLimit).map(key => label(current.get(key).title))}),
        ...(ids.length > sampleLimit && {omittedPrerequisites:ids.length-sampleLimit}),
        ...(previous.finishRange && {beforeRange:previous.finishRange}),
        ...(task.finishRange && {afterRange:task.finishRange}),
        ...(!task.done && task.uncertainty && {afterUncertainty:task.uncertainty}),
        ...(task.needsConfirmation && {needsConfirmation:true}),
        beforeStart:previous.scheduledStart, beforeFinish:previous.finish,
        afterStart:task.scheduledStart, afterFinish:task.finish,
        beforeDays:previous.estimatedDays ?? previous.days,
        afterDays:task.done ? difference(task.finish,task.scheduledStart)+1 : task.estimatedDays ?? task.days,
        deltaDays:difference(task.finish,previous.finish),
        reason:explain(task,previous,pace,gate,old,current,update.taskId,after.finish,label),
        ...(task.deliveryConflict && {deliveryConflict:true}),
        ...(pace && {pace}), ...(beforePace && {beforePace}),
      };
    });
}

function describeRange(range) {
  let text = date(range.p10)+' to '+date(range.p90)+', median '+date(range.p50);
  if (range.provisional) return text+' (lower bound pending confirmation)';
  if (range.onTime !== undefined) {
    const percent = 100*range.onTime;
    const odds = percent>0 && percent<1 ? '<1' : percent>99 && percent<100 ? '>99' : Math.round(percent);
    text += ', '+odds+'% of modeled outcomes on time';
  }
  if (range.conditional) text += ' if openings are confirmed';
  return text;
}

// The old version's forecast is evaluated on its save date. Comparing with
// today's no-report forecast separately avoids crediting a report for the
// passage of time, especially when someone logs yesterday's work late.
export function applySiteUpdate(tasks, update, today, baselineDay=today, targetFinish) {
  const before = scheduleRenovation(tasks,baselineDay,targetFinish);
  if (baselineDay > today) invalid('The comparison date cannot be after today.');
  const next = report(tasks,update,today);
  const schedule = scheduleRenovation(next,today,targetFinish);
  if (update.expectedDelivery && schedule.tasks.find(task => task.id === update.taskId).deliveryConflict) {
    invalid('The supplier date is earlier than the order prerequisites allow.');
  }
  const withoutReport = baselineDay === today ? before : scheduleRenovation(tasks,today,targetFinish);
  const beforeFinish = before.finish, afterFinish = schedule.finish;
  const deltaDays = difference(afterFinish,beforeFinish);
  const clockDays = difference(withoutReport.finish,beforeFinish);
  const rows = changes(before,schedule,update);
  const allCompleted = next.every(task => Boolean(task.completedOn));
  const beforeRange = before.finishRange, afterRange = schedule.finishRange;
  const title = next.find(task => task.id === update.taskId).title;
  let summary = deltaDays
    ? 'The forecast moved from '+date(beforeFinish)+' to '+date(afterFinish)+', '+shift(deltaDays)+'.'
    : 'The forecast stays at '+date(afterFinish)+'.';
  if (clockDays) summary += ' Without this report, today’s forecast would have been '+date(withoutReport.finish)+'.';
  if (beforeRange || afterRange) {
    const previous = beforeRange && describeRange(beforeRange);
    const current = afterRange && describeRange(afterRange);
    if (targetFinish) summary += ' The target is '+date(targetFinish)+'.';
    if (previous === current) summary += ' The P10–P90 forecast remains '+current+'.';
    else {
      if (previous) summary += ' The previous P10–P90 forecast was '+previous+'.';
      if (current) {
        const width = range => difference(range.p90,range.p10);
        const change = beforeRange && width(afterRange)-width(beforeRange);
        const movement = change ? (change < 0 ? ' narrowed' : ' widened')+' by '+count(Math.abs(change))+' to ' : ' is now ';
        summary += ' The P10–P90 range'+movement+current+'.';
      } else summary += allCompleted ? ' All tasks are complete.' : ' No spread is modeled now.';
    }
  }
  if (schedule.tasks.some(task => task.needsOpening)) summary += ' This is a lower bound until a new permit opening is confirmed.';
  else if (schedule.tasks.some(task => task.needsConfirmation)) {
    summary += ' A permit date needs confirmation. No booking changed.';
  }
  return {tasks:next,schedule,impact:{
    update,title,baselineDay,today,beforeFinish,afterFinish,deltaDays,clockDays,summary,changes:rows,
    allCompleted,...(targetFinish && {targetFinish}),...(beforeRange && {beforeRange}),...(afterRange && {afterRange}),
  }};
}

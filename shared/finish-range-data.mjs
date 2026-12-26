import {laborPace} from './renovation.mjs';

// Include just enough evidence to inspect the rate without fetching project
// data from the sandboxed chart. Keep notes and previous report text out.
export function rangeTasks(schedule,tasks=schedule.tasks) {
  return tasks.map(({notes,...task})=>{
    const pace=!task.paceOutOfRange && laborPace(schedule.tasks,task,task.scheduledStart,4);
    return pace ? {...task,pace} : task;
  });
}

export function finishRangeSnapshot({version,schedule,latestUpdate}) {
  const result={version,schedule:{...schedule,tasks:rangeTasks(schedule)}};
  // A later edit or a new day can make yesterday's comparison misleading.
  if (latestUpdate?.version===version && latestUpdate.impact.today===schedule.today &&
      latestUpdate.impact.afterFinish===schedule.finish) {
    const {beforeRange,beforeFinish,changes}=latestUpdate.impact;
    result.previous={beforeFinish,...(beforeRange && {beforeRange}),
      changes:changes.map(({id,beforeRange,beforeFinish})=>({
        id,beforeFinish,...(beforeRange && {beforeRange}),
      }))};
  }
  return result;
}

export function finishRangeText({version,schedule}) {
  if (!schedule.tasks.length) return 'Plan v'+version+' has no tasks yet.';
  const {finishRange:r,finish,targetFinish}=schedule;
  const lines=['Plan v'+version+' · Scheduled finish '+finish+'.'];
  if (r) {
    lines.push('Modeled finish '+r.p10+' to '+r.p90+' (P10–P90), median '+r.p50+'.');
    if (r.provisional) lines.push('Provisional dates. Resolve unconfirmed timing before relying on the forecast.');
    if (r.conditional) lines.push('Assumes the listed inspection or permit openings can be secured.');
    if (r.approximate) lines.push('Approximate distribution based on 500 scenarios.');
  } else lines.push('No project range available. Dates are point estimates or actuals.');
  if (targetFinish) lines.push('Target '+targetFinish+(r?.onTime==null?'.':' · '+Number((r.onTime*100).toFixed(1))+'% of modeled finishes by this date.'));
  for (const t of schedule.tasks.slice(0,10)) {
    const range=t.finishRange;
    lines.push('• '+t.title+' · '+(t.completedOn?'Completed '+t.completedOn:range?
      range.p10+' to '+range.p90+', median '+range.p50:'Scheduled '+t.finish));
  }
  if (schedule.tasks.length>10) lines.push('Plus '+(schedule.tasks.length-10)+' more tasks in the timeline.');
  return lines.join('\n');
}

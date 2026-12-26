import {rangeTasks} from './finish-range-data.mjs';

export function renderFinishRanges(root,options) {
  drawFinishRanges(root,{...options,tasks:rangeTasks(options.schedule,options.tasks)});
}

// Also serialized into the MCP resource. Keep all helpers inside this function,
// using object methods to avoid bundler-injected function-name helpers.
export function drawFinishRanges(root,{schedule,previous,impact,tasks,onEdit,canEdit=true}) {
  const chart=document.createElement('section');
  chart.className='fr';
  chart.setAttribute('aria-label','Finish ranges');
  root.replaceChildren(chart);
  const {el,day,date,span,rate,pct,duration}= {
    el(tag,name='',text='') {
      const node=document.createElement(tag);
      node.className=name;
      node.textContent=text;
      return node;
    },
    day(d) { return Date.parse(d)/86400000; },
    date(d,full=false) {
      return new Date(d).toLocaleDateString('en-US',{month:'short',day:'numeric',timeZone:'UTC',year:full?'numeric':undefined});
    },
    span(a,b,full=false) {
      if (a===b) return date(b,full);
      const sameYear=a.slice(0,4)===b.slice(0,4);
      return a.slice(0,7)===b.slice(0,7)
        ? date(a)+'–'+Number(b.slice(-2))+(full?', '+b.slice(0,4):'')
        : date(a,!sameYear)+' – '+date(b,full||!sameYear);
    },
    rate(p) { return new Intl.NumberFormat('en-US',{maximumSignificantDigits:4}).format(p.totalQuantity/p.activeDays); },
    pct(n) {return n>0 && n<.005?'<1%':n<1 && n>=.995?'>99%':Math.round(n*100)+'%';},
    duration(n) {return n+(n===1?' day':' days');},
  };
  const comparison=impact ?? previous;
  const byId=new Map((previous?.changes ?? []).map(c=>[c.id,c]));
  const titles=new Map(schedule?.tasks.map(t=>[t.id,t.title]));
  const entries=impact?.changes.map(c=>({
    ...c,actual:c.actual ?? (impact.update.taskId===c.id && !!impact.update.completedOn),
  })) ?? (tasks ?? schedule.tasks).map(t=>({
    ...byId.get(t.id),id:t.id,title:t.title,owner:t.owner,actual:!!t.completedOn,due:t.due,
    afterStart:t.scheduledStart,afterFinish:t.finish,afterDays:t.estimatedDays ?? t.days,
    afterRange:t.finishRange,afterUncertainty:t.uncertainty,pace:t.pace,
    prerequisites:t.dependsOn?.map(id=>titles.get(id)),needsOpening:t.needsOpening,
    bookedOn:t.bookedOn,needsConfirmation:t.needsConfirmation,deliveryConflict:t.deliveryConflict,
    reason:t.activeDays?t.activeDays+' active '+(t.activeDays===1?'day':'days')+' recorded.':'',
  }));
  if (!entries.length) {
    chart.append(el('p','fr-sub',schedule?.tasks.length?'No matching tasks.':'No renovation tasks have been planned yet.'));
    return;
  }

  const target=impact?.targetFinish ?? schedule?.targetFinish;
  const forecast=impact?.afterRange ?? schedule?.finishRange;
  const project={
    title:'Project finish',afterRange:forecast,afterFinish:impact?.afterFinish ?? schedule.finish,
    beforeRange:comparison?.beforeRange,beforeFinish:comparison?.beforeFinish,due:target,
    actual:schedule?.tasks.every(t=>t.completedOn) ?? impact?.allCompleted,
  };
  const items=[...entries,project];
  const dates=items.flatMap(c=>[c.afterFinish,c.beforeFinish,c.beforeRange?.p10,c.beforeRange?.p90,c.afterRange?.p10,c.afterRange?.p90]);
  if (target) dates.push(target);
  const values=dates.filter(Boolean).map(day);
  const first=Math.min(...values),last=Math.max(...values);
  const {left,same,windowText,mark,show}= {
    left(d) {return (first===last?50:100*(day(d)-first)/(last-first))+'%';},
    same(c) {
      const a=c.beforeRange,b=c.afterRange;
      return !c.beforeFinish || (!c.actual && (a && b?
        a.p10===b.p10 && a.p50===b.p50 && a.p90===b.p90:
        !a && !b && c.beforeFinish===c.afterFinish));
    },
    windowText(r,finish,full=false) {return r?span(r.p10,r.p90,full):date(finish,full);},
    mark(track,r,finish,actual,past) {
      const layer=el('span',past?'fr-past':'fr-now');
      if (r && r.p10!==r.p90) {
        const line=el('i','fr-line');
        line.style.left=left(r.p10);
        line.style.right='calc(100% - '+left(r.p90)+')';
        layer.append(line);
      }
      const point=el('i',actual?'fr-done':r?'fr-median':'fr-point',actual?'✓':'');
      point.style.left=left(r?.p50 ?? finish);
      layer.append(point);
      track.append(layer);
    },
    show(c) {
      const r=c.afterRange, old=c.beforeRange;
      for (const [row,entry] of buttons) row.setAttribute('aria-pressed',String(c===entry));
      const heading=el('div','fr-heading');
      heading.append(el('strong','',c.title+(c.owner?' · '+c.owner:'')));
      if (onEdit && c.id) {
        const edit=el('button','fr-edit',canEdit?'Edit task':'View task');
        edit.type='button';
        edit.setAttribute('aria-label',(canEdit?'Edit ':'View ')+c.title);
        edit.onclick=()=>onEdit(c.id);
        heading.append(edit);
      }
      const body=el('div','fr-body');
      const info=el('div','fr-info');
      if (r) {
        info.append(el('div','fr-main','Median '+date(r.p50,true)),
          el('div','fr-sub','P10–P90 · '+windowText(r,c.afterFinish,true)));
        if (c.afterFinish!==r.p50) info.append(el('div','fr-sub','Scheduled '+date(c.afterFinish,true)));
      } else {
        info.append(el('div','fr-main',(c.actual?'Completed ':'Scheduled ')+date(c.afterFinish,true)));
        if (!c.actual) info.append(el('div','fr-sub','Point estimate only'));
      }
      if (c.beforeFinish && (!same(c) || old?.onTime!==r?.onTime)) {
        info.append(el('div','fr-sub','Previously '+windowText(old,c.beforeFinish,true)+(old?' · median '+date(old.p50):'')));
      }
      if (c.due) {
        info.append(el('div','fr-target-text','Target '+date(c.due,true)+(r?.onTime!=null?
          ' · '+(old?.onTime!=null && old.onTime!==r.onTime?pct(old.onTime)+' → ':'')+pct(r.onTime)+' by then':'')));
      }
      if (c.reason) info.append(el('div','',c.reason));
      if (c.prerequisites?.length) info.append(el('div','fr-sub','After '+c.prerequisites.join(', ')+
        (c.omittedPrerequisites?' and '+c.omittedPrerequisites+' more':'')));
      if (c.needsOpening || c.deliveryConflict || r?.provisional) info.append(el('div','fr-warning',
        'Provisional dates. Confirm availability before relying on this range.'));
      else if (c.needsConfirmation || r?.conditional) info.append(el('div','fr-warning',
        'Assumes the proposed opening is available.'+(c.bookedOn?' Booked '+date(c.bookedOn,true)+'.':'')));
      if (r?.source==='labor') info.append(el('div','fr-sub',
        'Based on '+r.sampleCount+' comparable jobs by this crew. Each measured pace has equal weight.'));
      if (r?.source==='entered' && c.afterUncertainty) {
        const {earlyDays,lateDays}=c.afterUncertainty;
        info.append(el('div','fr-sub','Entered variation · −'+earlyDays+' / +'+lateDays+' days. Scenario weights are 20% early, 60% as planned and 20% late.'));
      }
      if (r?.source==='dependencies') info.append(el('div','fr-sub','This range comes from the timing of prerequisite work.'));
      if (c===project) {
        const last=schedule ? schedule.tasks.find(task=>task.finish===c.afterFinish) :
          entries.find(task=>task.afterFinish===c.afterFinish);
        if (last) {
          const inputs=last.prerequisites ?? last.dependsOn?.map(id=>titles.get(id)) ?? [];
          const more=(last.omittedPrerequisites ?? 0)+Math.max(0,inputs.length-3);
          info.append(el('div','',last.title+' sets the calendar finish'+
            (inputs.length?' after '+inputs.slice(0,3).join(', ')+(more?' and '+more+' more':''):'')+'.'));
        }
        if (r) info.append(el('div','fr-sub','Each scenario ends when its last task finishes.'+
          (tasks && tasks.length<schedule.tasks.length?' This includes tasks hidden by filters.':'')));
      }
      if (c.pace && c.afterDays) {
        const p=c.pace;
        const evidence=el('details','fr-evidence');
        evidence.append(el('summary','','How we estimated '+duration(c.afterDays)));
        if (p.samples?.length<p.sampleCount) evidence.append(el('div','','Showing '+p.samples.length+' of '+p.sampleCount+' measurements.'));
        for (const sample of p.samples ?? []) {
          const line=el('div','fr-sample');
          line.append(el('span','',sample.title),el('span','',sample.quantity+' '+p.unit+' / '+duration(sample.activeDays)));
          evidence.append(line);
        }
        evidence.append(el('div','',p.totalQuantity+' '+p.unit+' over '+duration(p.activeDays)+' of work = '+rate(p)+' '+p.unit+'/day'+
          (c.beforePace?' (previously '+rate(c.beforePace)+')':'')+'.'),
          el('div','',p.quantity+' '+p.unit+' at this pooled pace takes '+duration(c.afterDays)+', rounded up. Only active days count.'));
        info.append(evidence);
      }
      body.append(info);
      if (r?.distribution?.length) {
        const distribution=el('div','fr-dist');
        distribution.append(el('div','fr-sub',r.approximate?'Estimated from 500 scenarios':'Modeled finish dates'));
        for (const bin of r.distribution) {
          const line=el('div','fr-bin');
          const rail=el('span','fr-rail'),fill=el('i');
          fill.style.width=100*bin.probability+'%';
          rail.append(fill);
          line.append(el('span','',span(bin.date,bin.endDate ?? bin.date,acrossYears)),rail,el('span','',pct(bin.probability)));
          distribution.append(line);
        }
        body.append(distribution);
      }
      detail.replaceChildren(heading,body);
    },
  };
  const acrossYears=new Date(first*86400000).getUTCFullYear()!==new Date(last*86400000).getUTCFullYear();
  const key=el('div','fr-key');
  key.append(el('strong','','Finish ranges'));
  if (items.some(c=>c.afterRange)) key.append(el('span','fr-symbol','P10–P90 · median'));
  if (items.some(c=>!c.actual && !c.afterRange)) key.append(el('span','fr-hollow','Plan'));
  if (items.some(c=>!same(c))) key.append(el('span','fr-previous','Previous'));
  if (target) key.append(el('span','fr-goal','Target '+date(target,acrossYears)));
  const axis=el('div','fr-grid fr-axis');
  const ticks=el('div','fr-ticks');
  ticks.append(el('span','',date(first*86400000,acrossYears)));
  if (last!==first) ticks.append(el('span','',date(last*86400000,acrossYears)));
  axis.append(el('span','','Task'),ticks,el('span','','Finish'));
  const rows=el('div','fr-rows');
  const buttons=new Map();
  const detail=el('section','fr-detail');
  detail.setAttribute('aria-live','polite');
  for (const c of items) {
    const row=el('button','fr-grid fr-row'+(c===project?' fr-project':''));
    row.type='button';
    if (c.id) row.dataset.rangeTask=c.id;
    const track=el('span','fr-track');
    track.setAttribute('aria-hidden','true');
    if (target) {
      const goal=el('i','fr-goal-line');
      goal.style.left=left(target);
      track.append(goal);
    }
    if (!same(c)) mark(track,c.beforeRange,c.beforeFinish,false,true);
    mark(track,c.afterRange,c.afterFinish,c.actual,false);
    const name=el('span','fr-name',c.title);
    const end=el('span','fr-dates',windowText(c.afterRange,c.afterFinish,acrossYears));
    row.append(name,track,end);
    row.setAttribute('aria-label',c.title+', finish '+windowText(c.afterRange,c.afterFinish,true)+
      (c.actual?', completed':c.afterRange?', median '+date(c.afterRange.p50,true):', point estimate'));
    row.onclick=()=>{
      show(c);
      detail.scrollIntoView({block:'nearest'});
    };
    buttons.set(row,c);
    if (c===project) chart.append(row);
    else rows.append(row);
  }
  chart.prepend(key,axis,rows);
  const caption=el('div','fr-caption');
  if (forecast) caption.append(el('strong','','Median '+date(forecast.p50,true)));
  if (forecast && project.beforeRange) {
    const change=day(forecast.p90)-day(forecast.p10)-day(project.beforeRange.p90)+day(project.beforeRange.p10);
    if (change) caption.append(el('span','','Range '+(change<0?'narrowed':'widened')+' by '+duration(Math.abs(change))));
  }
  if (target && forecast?.onTime!=null) {
    const old=project.beforeRange?.onTime;
    caption.append(el('span','','By '+date(target,acrossYears)+' · '+
      (old!=null && old!==forecast.onTime?pct(old)+' → ':'')+pct(forecast.onTime)));
  }
  if (forecast?.provisional || forecast?.conditional) caption.append(el('span','fr-warning',
    forecast.provisional?'Provisional dates':'Subject to availability'));
  if (caption.childElementCount) chart.append(caption);
  chart.append(detail);
  if (items.some(c=>c.afterRange)) chart.append(el('div','fr-help',
    'Ranges show the 10th to 90th percentile of modeled finishes. Assumptions and past jobs may not predict future results.'));
  show(entries.find(c=>c.pace && c.afterRange) ?? entries.find(c=>c.afterRange) ?? entries.find(c=>c.pace) ?? entries[0]);
}

export const finishRangeStyles=`
.fr {
  --fr-text:var(--ink,#231f1b); --fr-muted:var(--sub,#665d53); --fr-line:var(--line,#ded8ce);
  --fr-wash:var(--wash,#f5f0e7); --fr-paper:var(--bg,#fffdf9); --fr-now:var(--new,#236762);
  --fr-old:var(--prior,#a49a89); --fr-risk:var(--risk,#9e401e);
  color:var(--fr-text); font:400 14px/1.45 var(--sans,system-ui,sans-serif); font-variant-numeric:tabular-nums;
  container-type:inline-size; overflow-wrap:anywhere; margin-top:14px;
}
.fr * {box-sizing:border-box; min-width:0}
.fr-key,.fr-heading,.fr-sample,.fr-caption,.fr-ticks {display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:5px 13px}
.fr-key {padding-bottom:10px; font-size:12px; color:var(--fr-muted); justify-content:flex-start}
.fr-key strong {font-size:15px; color:var(--fr-text); margin-right:auto}
.fr-key span {display:inline-flex; align-items:center; gap:6px}
.fr-key span:before {content:''; display:inline-block; flex:none}
.fr-symbol:before {height:10px; width:26px; background:radial-gradient(circle at center,var(--fr-now) 4px,transparent 4.5px),linear-gradient(var(--fr-now),var(--fr-now)) center/100% 2px no-repeat}
.fr-previous:before {width:21px; height:2px; background:var(--fr-old)}
.fr-goal:before {height:13px; border-left:1px dashed var(--fr-risk)}
.fr-hollow:before {width:6px; height:6px; border:1.5px solid var(--fr-now); border-radius:50%}
.fr-grid {display:grid; grid-template-columns:26% minmax(0,1fr) 24%; align-items:center; gap:18px; padding:0 9px}
.fr-axis {border-block:1px solid var(--fr-line); font-size:12px; color:var(--fr-muted); padding-block:7px}
.fr-ticks {gap:4px}
.fr-ticks span:only-child {margin:auto}
.fr-rows {max-height:min(46vh,490px); overflow:auto}
.fr-row,.fr-edit {font:inherit; color:inherit; cursor:pointer; border:0; background:transparent}
.fr-row {width:100%; min-height:44px; font-size:13px; border-bottom:1px solid var(--fr-line); text-align:left}
.fr-row:is([aria-pressed=true],:hover) {background:var(--fr-wash)}
.fr-row[aria-pressed=true] {box-shadow:inset 3px 0 var(--fr-now); color:var(--fr-now)}
.fr-row:focus-visible,.fr-edit:focus-visible {outline:2px solid var(--fr-now); outline-offset:-2px}
.fr-name {padding:7px 0; font-weight:550}
.fr-axis>span:last-child,.fr-dates {text-align:right}
.fr-dates {line-height:1.27; padding:5px 0}
.fr-project .fr-name,.fr-project .fr-dates {font-weight:700}
.fr-track {position:relative; align-self:stretch; min-height:40px}
.fr-track:before {content:''; position:absolute; width:100%; top:50%; height:1px; background:var(--fr-line)}
.fr-goal-line {position:absolute; height:100%; border-left:1.5px dashed var(--fr-risk)}
.fr-now,.fr-past {color:var(--fr-now); top:50%; position:absolute; left:0; right:0}
.fr-past {top:34%; color:var(--fr-old)}
.fr-past+.fr-now {top:65%}
.fr-line {position:absolute; height:3px; transform:translateY(-50%); background:currentColor}
.fr-line:before,.fr-line:after {content:''; width:2px; height:11px; position:absolute; top:-4px; background:currentColor}
.fr-line:before {left:0}
.fr-line:after {right:0}
.fr-point,.fr-median,.fr-done {position:absolute; transform:translate(-50%,-50%); width:10px; height:10px; border-radius:50%; background:currentColor}
.fr-point {background:var(--fr-paper); border:1.6px solid currentColor}
.fr-done {color:var(--fr-paper); background:var(--fr-now); width:16px; height:16px; text-align:center; font:700 12px/16px system-ui}
.fr-past :is(.fr-point,.fr-median) {width:7px; height:7px}
.fr-past .fr-line {height:2px}
.fr-past .fr-line:before,.fr-past .fr-line:after {height:8px; top:-3px}
.fr-caption {font-size:13px; padding:9px; justify-content:flex-start; gap:4px 16px}
.fr-detail {background:var(--fr-wash); border-radius:8px; padding:13px 15px; font-size:13px; margin-top:8px}
.fr-heading strong {font-size:14px}
.fr-edit {font-weight:600; color:var(--fr-now); padding:5px 8px; border-radius:5px; background:var(--fr-paper)}
.fr-body {display:flex; gap:14px; margin-top:5px}
.fr-info {flex:1}
.fr-info>div+div {margin-top:4px}
.fr-sub,.fr-help,.fr-target-text {color:var(--fr-muted); font-size:12px}
.fr-help {margin:9px 0 0}
.fr-warning {color:var(--fr-risk)}
.fr-dist {width:43%; align-self:start}
.fr-bin {display:grid; grid-template-columns:38% 1fr 37px; align-items:center; gap:5px; margin-top:5px; font-size:12px}
.fr-bin span:last-child {text-align:right; font-weight:600}
.fr-rail {height:8px; border-radius:2px; background:color-mix(in srgb,var(--fr-text) 9%,transparent)}
.fr-rail i {height:100%; display:block; background:var(--fr-now); border-radius:2px}
.fr-evidence summary {cursor:pointer; margin-top:7px; color:var(--fr-now); font-weight:600}
.fr-sample {padding:5px 0; border-bottom:1px solid var(--fr-line)}
.fr-evidence>div {margin-top:5px}
@container (min-width:760px) {
  .fr-row,.fr-detail,.fr-caption {font-size:15px}
  .fr-sub,.fr-help,.fr-bin,.fr-axis,.fr-key,.fr-target-text {font-size:14px}
  .fr-grid {grid-template-columns:26% 1fr 19%; gap:22px}
  .fr-heading strong,.fr-key strong {font-size:17px}
}
@container (max-width:490px) {
  .fr-key strong {width:100%}
  .fr-grid {gap:5px 12px; padding-inline:7px; grid-template-columns:30% 1fr 23%}
  .fr-axis,.fr-dates {font-size:11px}
  .fr-row {font-size:12px}
  .fr-body {display:block}
  .fr-dist {width:100%; margin-top:10px}
  .fr-detail {padding:10px}
}
@container (max-width:360px) {
  .fr-axis {grid-template-columns:1fr}
  .fr-axis>span {display:none}
  .fr-row {grid-template-columns:1fr auto; padding:5px 9px 2px; gap:0 6px}
  .fr-track {grid-column:1/-1; grid-row:2; min-height:33px}
  .fr-dates {max-width:110px}
  .fr-name,.fr-dates {padding-block:2px}
}
`;

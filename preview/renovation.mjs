import {renovationLimits as limits, scheduleRenovation} from '../shared/renovation.mjs';
import {renovationCalendar} from '../shared/renovation-calendar.mjs';
import {impactStyles,renderRenovationImpact} from '../shared/renovation-impact.mjs';
import {finishRangeStyles,renderFinishRanges} from '../shared/finish-ranges.mjs';
import {addDialogShortcut} from './keyboard-hints.mjs';
import {renovationStyles} from './renovation-styles.mjs';

const kinds = {permit:'Permit', work:'Contractor work', material:'Material'};
const day = date => Date.parse(date)/86400000;
const iso = day => new Date(day*86400000).toISOString().slice(0,10);
const format = year => new Intl.DateTimeFormat('en-US', {timeZone:'UTC',month:'short',day:'numeric',year});
const short = format(), full = format('numeric');
const dateText = (date, year=false) => (year ? full : short).format(Date.parse(date));
const atRisk = task => !task.done && (task.overdueDays || task.lateDays || task.needsConfirmation || task.deliveryConflict);
const waiting = task => task.blockedBy.length > 0;
const filters = {
  'All tasks': () => true,
  'Ready now': (task, today) => !task.done && !waiting(task) && task.scheduledStart <= today,
  'Blocked': waiting,
  'Blocking others': (task, today, tasks) => tasks.some(next => next.blockedBy.includes(task.id)),
  'At risk': atRisk, 'Critical path': task => task.critical, 'Completed': task => task.done,
};

function element(tag, className='', text='') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}
function button(label, onClick, className='') {
  const node = element('button', className, label);
  node.type = 'button';
  node.onclick = onClick;
  return node;
}
function dialog(title, detail=false) {
  const node = element('dialog','renovation'+(detail?' rn-detail':''));
  node.setAttribute('aria-label',title);
  const top = element('div','rn-top');
  const close = button('Close', () => node.close());
  top.append(element('h2','',title), close);
  node.append(top);
  node.addEventListener('keydown', event => event.stopPropagation());
  addDialogShortcut(node,close,detail?'renovation.detail-close':'renovation.close');
  node.addEventListener('close', () => node.remove(), {once:true});
  document.body.append(node);
  return node;
}
function select(label, options, value, change) {
  const node = element('select');
  node.setAttribute('aria-label',label);
  for (const [key, title] of options) node.add(new Option(title,key));
  node.value = value;
  node.onchange = () => change(node.value);
  return node;
}
function range(task, year) {
  const start = dateText(task.scheduledStart,year && task.scheduledStart.slice(0,4)!==task.finish.slice(0,4));
  return task.scheduledStart === task.finish ? dateText(task.finish,year) : start+' – '+dateText(task.finish,year);
}

function rangeLabel({p10,p90,provisional,conditional}) {
  const dates=range({scheduledStart:p10,finish:p90},true);
  return (provisional?'Provisional ':conditional?'Conditional ':'')+'P10–P90 · '+dates;
}

export function openRenovation(projectId, {editorId, subscriptions=false}={}) {
  if (document.querySelector('dialog.renovation[open]')) return;
  const root = '/api/projects/'+encodeURIComponent(projectId)+'/renovation';
  const plan = dialog('Renovation plan');
  const content = element('div','rn-content');
  const status = element('div','rn-message');
  status.setAttribute('role','status');
  plan.append(element('style','',renovationStyles), status, content);
  plan.showModal();
  let state, busy = false, filter='All tasks', kind='', owner='', preferredView;
  async function request(path='', payload) {
    const response = await fetch(root+path, payload ? {
      method:'POST', headers:{'Content-Type':'application/json', ...(editorId && {'X-Turnkey-Editor':encodeURIComponent(editorId)})},
      body:JSON.stringify(payload),
    } : {cache:'no-store'});
    const data = await response.json().catch(()=>null);
    if (!response.ok || !data) throw Error(response.status===409
      ? 'Someone changed the plan. Refresh before editing again.'
      : data?.error?.message || data?.error || 'Could not load the plan. Check your access and try again.');
    return data;
  }
  async function load() {
    if (busy) return;
    busy = true;
    const refreshing=content.contains(document.activeElement);
    if (refreshing) plan.querySelector('.rn-top button').focus({preventScroll:true});
    content.inert=true;
    status.textContent='Loading schedule…';
    try {
      state=await request();
      status.textContent='';
      render();
    } catch (error) {
      status.textContent=error.message;
      content.replaceChildren(button('Try again',load));
    } finally {
      content.inert=false;
      busy=false;
      if (refreshing && plan.open) content.querySelector('button')?.focus({preventScroll:true});
    }
  }
  async function save(tasks, {message=status, afterSave, targetFinish}={}) {
    if (busy) return;
    busy=true;
    message.textContent='Saving…';
    if (content.contains(document.activeElement)) plan.querySelector('.rn-top button').focus({preventScroll:true});
    content.inert=true;
    try {
      state=await request('',{expectedVersion:state.version,tasks,targetFinish,operationId:crypto.randomUUID()});
      status.textContent='';
      content.inert=false;
      if (message!==status && targetFinish===undefined) { filter='All tasks'; owner=''; kind=''; }
      render();
      afterSave?.();
    } catch (error) {
      message.textContent=error.message;
    } finally { busy=false; content.inert=false; }
  }
  function toggle(id, done) {
    const tasks=state.tasks.map(task=>{
      if (task.id!==id) return task;
      const next={...task,done};
      if (done) next.completedOn=new Date().toISOString().slice(0,10);
      else { delete next.completedOn; delete next.activeDays; }
      return next;
    });
    save(tasks,{afterSave:()=>focusTask(id)});
  }
  function focusTask(id) {
    const control=content.querySelector('[data-task="'+id+'"]') ??
      content.querySelector('.rn-ranges')?.shadowRoot.querySelector('[data-range-task="'+id+'"]');
    (control ?? content.querySelector('select,button'))?.focus({preventScroll:true});
  }
  function render() {
    const {schedule,canEdit}=state;
    const {tasks,start,finish,today,finishRange,targetFinish}=schedule;
    const record=state.latestUpdate;
    const previous=record?.version===state.version && record.impact.today===today &&
      record.impact.afterFinish===finish ? record.impact : undefined;
    const modeled=Boolean(finishRange || tasks.some(t=>t.finishRange));
    let view=preferredView ?? (modeled || previous?.beforeRange ? 'ranges':'schedule');
    const owners=[...new Set(tasks.map(t=>t.owner).filter(Boolean))].sort();
    if (!owners.includes(owner)) owner='';
    const toolbar=element('div','rn-tools');
    toolbar.append(element('span','rn-scope','Shared across design versions'));
    const create=button('+ Add task',()=>editTask(), 'rn-primary');
    create.disabled=tasks.length>=limits.tasks;
    toolbar.append(button('Refresh',load));
    if (canEdit) toolbar.append(button(targetFinish?'Edit target':'Set target',editTarget,'rn-target'));
    if (tasks.length || (subscriptions && canEdit)) toolbar.append(button('Calendar',()=>showCalendar(projectId,state,subscriptions && canEdit,request)));
    if (canEdit) toolbar.append(create);
    content.replaceChildren(toolbar);
    if (!tasks.length) {
      const empty=element('div','rn-empty');
      empty.append(element('h3','','Plan the work in order'),
        element('p','','Add a permit review, a delivery or a contractor visit. Link the steps that have to finish before the next one can start.'),
        element('p','rn-muted',canEdit?'Use estimates from your contractor or supplier. Turnkey tracks permit status without filing applications.':'An editor can add tasks to this project.'));
      if (targetFinish) empty.append(element('p','','Target finish · '+dateText(targetFinish,true)));
      content.append(empty);
      return;
    }
    const summary=element('div','rn-summary');
    const done=tasks.filter(t=>t.done).length;
    const provisional=tasks.some(t=>t.needsConfirmation || t.deliveryConflict);
    const finishLabel=done===tasks.length?'Finished':provisional?'Provisional finish':modeled?'Calendar finish':'Forecast finish';
    for (const [label,value] of [[finishLabel,dateText(finish,true)],
      ['Complete',done+' / '+tasks.length],['Blocked',tasks.filter(waiting).length],['At risk',tasks.filter(atRisk).length]]) {
      const cell=element('div');
      cell.append(element('span','rn-label',label),element('strong',label==='At risk' && value?'rn-risk':'',value));
      if (label===finishLabel && finishRange) cell.append(element('div','rn-muted',rangeLabel(finishRange)));
      if (label===finishLabel && targetFinish) cell.append(element('div','rn-muted','Target · '+dateText(targetFinish,true)));
      summary.append(cell);
    }
    const controls=element('div','rn-filters');
    const chart=element('div','rn-chart');
    const footer=element('p','rn-foot');
    const legend=element('div','rn-legend');
    const switcher=element('div','rn-views');
    switcher.setAttribute('role','group');
    switcher.setAttribute('aria-label','Timeline view');
    const {host,body}=rangePanel();
    const draw=()=>{
      const visible=tasks.filter(task=>(!kind || task.kind===kind) && (!owner || task.owner===owner)
        && filters[filter](task,today,tasks));
      for (const item of switcher.children) item.setAttribute('aria-pressed',String(item.dataset.view===view));
      legend.hidden=view==='ranges';
      footer.textContent=view==='ranges' ?
        (modeled?'Calendar events use the scheduled dates.':'Add a timing range to a task or record comparable work to model finish dates.')+' Dates use UTC.' :
        dateText(start,true)+' – '+dateText(finish,true)+' · '+(day(finish)-day(start)+1)+' calendar day'+(start===finish?'':'s')+
        ' · Dates use UTC. Outlined tasks set the finish date. Red marks show deadlines.'+
        (targetFinish && targetFinish>=start && targetFinish<=finish?' A dashed line marks the project target.':'');
      if (!visible.length) chart.replaceChildren(element('p','rn-muted','No tasks match these filters.'));
      else if (view==='ranges') {
        renderFinishRanges(body,{schedule,previous,tasks:visible,canEdit,onEdit:editTask});
        chart.replaceChildren(host);
      } else chart.replaceChildren(timeline(schedule,visible,canEdit,toggle,editTask));
    };
    for (const [id,label] of [['ranges','Finish ranges'],['schedule','Schedule']]) {
      const control=button(label,()=>{preferredView=view=id;draw();});
      control.dataset.view=id;
      switcher.append(control);
    }
    controls.append(switcher);
    controls.append(select('Task status',Object.keys(filters).map(key=>[key,key]),filter,v=>{filter=v;draw();}),
      select('Type of work',[['','All types'],...Object.entries(kinds)],kind,v=>{kind=v;draw();}));
    if (owners.length) controls.append(select('Responsible party',[['','All owners'],...owners.map(name=>[name,name])],owner,v=>{owner=v;draw();}));
    for (const [key,label] of Object.entries(kinds)) legend.append(element('span','rn-'+key,label));
    legend.append(element('span','rn-critical','Critical path'));
    controls.append(legend);
    content.append(summary);
    if (record) {
      const {title,update,today,deltaDays}=record.impact;
      const shift=deltaDays?Math.abs(deltaDays)+(Math.abs(deltaDays)===1?' day ':' days ')+(deltaDays>0?'later':'earlier'):'unchanged';
      const banner=element('div','rn-update');
      const info=element('div');
      info.append(element('span','rn-label','Last site report · '+dateText(today,true)+(previous?'':' · Plan v'+record.version)),
        element('div','',title+(update.expectedDelivery?' expected ':' finished ')+dateText(update.expectedDelivery ?? update.completedOn,true)+' · '+(previous?'Calendar finish ':'Calendar finish then ')+shift));
      banner.append(info,button('Compare dates',()=>{
        const modal=dialog('Site report',true);
        modal.classList.add('rn-impact');
        const host=element('div');
        const shadow=host.attachShadow({mode:'open'});
        const body=element('div');
        shadow.append(element('style','',impactStyles+finishRangeStyles),body);
        renderRenovationImpact(body,record);
        modal.append(host);
        modal.showModal();
      }));
      content.append(banner);
    }
    content.append(controls,chart,footer);
    draw();
  }

  function rangePanel() {
    const host=element('div','rn-ranges');
    const body=element('div');
    host.attachShadow({mode:'open'}).append(element('style','',finishRangeStyles),body);
    return {host,body};
  }

  function editTarget() {
    const modal=dialog('Target finish',true);
    const form=element('form','rn-form');
    const label=element('label','rn-wide','Project target date');
    const input=element('input');
    input.type='date';
    input.required=true;
    input.autofocus=true;
    input.value=state.schedule.targetFinish ?? '';
    label.append(input);
    const message=element('div','rn-message rn-wide');
    message.setAttribute('role','alert');
    const actions=element('div','rn-tools rn-wide');
    async function persist(targetFinish) {
      modal.querySelector('.rn-top button').focus({preventScroll:true});
      form.inert=true;
      await save(state.tasks,{message,targetFinish,afterSave:()=>{
        modal.close();
        content.querySelector('.rn-target')?.focus();
      }});
      form.inert=false;
    }
    if (input.value) actions.append(button('Clear target',()=>persist(null),'rn-delete'));
    actions.append(element('button','rn-primary','Save target'));
    form.onsubmit=event=>{event.preventDefault();persist(input.value);};
    form.append(label,element('div','rn-muted rn-wide','Compare the whole renovation with this date. Changing the target leaves the schedule and bookings in place.'),message,actions);
    modal.append(form);
    modal.showModal();
  }

  function editTask(id) {
    const task=state.tasks.find(t=>t.id===id);
    const {schedule,canEdit}=state;
    const title=!task?'Add task':canEdit?'Edit task':'Task details';
    const modal=dialog(title,true);
    const form=element('form','rn-form');
    form.innerHTML=`
      <label class="rn-wide">Task name<input name="title" required maxlength="${limits.title}" autofocus></label>
      <label>Type<select name="kind"></select></label>
      <label>Contractor or owner<input name="owner" maxlength="${limits.owner}"></label>
      <label><span>Earliest start</span><input name="start" type="date" required></label>
      <label><span>Duration in days</span><input name="days" type="number" min="1" max="${limits.days}" required></label>
      <label>Needed by (optional)<input name="due" type="date"></label>
      <label>Completed on<input name="completedOn" type="date" max="${schedule.today}"></label>
      <details class="rn-wide rn-timing">
        <summary>Timing range (optional)</summary>
        <div class="rn-timing-fields">
          <label>Days earlier<input name="earlyDays" type="number" min="0" max="${limits.days}" placeholder="0"></label>
          <label>Days later<input name="lateDays" type="number" min="0" max="${limits.days}" placeholder="0"></label>
        </div>
        <div class="rn-muted">Model 20% early, 60% at the estimate and 20% late. Leave both blank to use measured crew history when available.</div>
      </details>
      <fieldset class="rn-wide"><legend>Must finish first</legend><div class="rn-deps"></div></fieldset>
      <label class="rn-wide">Notes<textarea name="notes" maxlength="${limits.notes}" rows="2"></textarea></label>
      <output class="rn-wide"></output>
      <div class="rn-wide rn-message" role="alert"></div>
      <div class="rn-wide rn-tools"></div>`;
    const fields=form.elements;
    for (const [value,name] of Object.entries(kinds)) fields.kind.add(new Option(name,value));
    const initial=task ?? {id:crypto.randomUUID(),kind:'work',days:1,start:schedule.today};
    const timing=form.querySelector('.rn-timing');
    timing.addEventListener('invalid',()=>{timing.open=true;},true);
    if (initial.uncertainty) {
      timing.open=true;
      fields.earlyDays.value=initial.uncertainty.earlyDays;
      fields.lateDays.value=initial.uncertainty.lateDays;
    }
    for (const name of ['title','kind','owner','days','start','due','notes','completedOn']) fields.namedItem(name).value=initial[name]??'';
    if (initial.labor || initial.openings || initial.bookedOn || initial.expectedDelivery) {
      fields.kind.disabled=true;
      const details=initial.labor ? [
        initial.labor.trade,initial.labor.quantity+' '+initial.labor.unit,'Crew '+initial.labor.crewId,
        initial.activeDays && initial.activeDays+' active days',
      ] : [
        initial.expectedDelivery && 'Supplier ETA '+dateText(initial.expectedDelivery,true),
        initial.bookedOn && 'Booked '+dateText(initial.bookedOn,true),
        initial.openings && 'Openings '+initial.openings.map(d=>dateText(d,true)).join(', '),
      ];
      fields.kind.parentElement.before(element('div','rn-wide rn-muted',details.filter(Boolean).join(' · ')+
        '. Ask your agent to change these details.'));
    }
    const deps=form.querySelector('.rn-deps');
    for (const other of schedule.tasks) {
      if (other.id===id) continue;
      const item=element('label'), check=element('input');
      check.type='checkbox'; check.value=other.id;
      check.checked=initial.dependsOn?.includes(other.id) ?? false;
      item.append(check,other.title+' · '+dateText(other.finish,true));
      deps.append(item);
    }
    if (!deps.children.length) deps.parentElement.hidden=true;
    const estimate=form.querySelector('output');
    const following=schedule.tasks.filter(t=>t.blockedBy.includes(id));
    if (following.length) estimate.before(element('div','rn-wide rn-blocked','Blocking '+following.map(t=>t.title).join(', ')));
    const message=form.querySelector('[role=alert]');
    const actions=form.querySelector('.rn-tools');
    const draft=()=>{
      const next={id:initial.id,title:fields.namedItem('title').value.trim(),kind:fields.kind.value,
        start:fields.start.value,days:fields.days.valueAsNumber,
        dependsOn:[...deps.querySelectorAll(':checked')].map(input=>input.value)};
      for (const name of ['due','notes','owner','completedOn']) {
        const value=fields.namedItem(name).value.trim();
        if (value) next[name]=value;
      }
      next.done=Boolean(next.completedOn || task?.done && !task.completedOn);
      if (fields.earlyDays.value || fields.lateDays.value) next.uncertainty={
        earlyDays:Number(fields.earlyDays.value), lateDays:Number(fields.lateDays.value),
      };
      for (const key of ['labor','openings','bookedOn','expectedDelivery']) if (initial[key]) next[key]=initial[key];
      if (next.done && initial.activeDays) next.activeDays=initial.activeDays;
      return task ? state.tasks.map(t=>t.id===id?next:t) : [...state.tasks,next];
    };
    function preview() {
      fields.start.previousElementSibling.textContent=fields.kind.value==='material'?'Earliest order':'Earliest start';
      fields.days.previousElementSibling.textContent=fields.kind.value==='material'?'Lead time in days':initial.labor?'Base duration in days':'Duration in days';
      try {
        const forecast=scheduleRenovation(draft(),schedule.today,schedule.targetFinish);
        const current=forecast.tasks.find(t=>t.id===initial.id);
        const impact=schedule.finish ? day(forecast.finish)-day(schedule.finish) : 0;
        estimate.textContent=(current.done?'Completed':'Scheduled')+' · '+range(current,true)+
          (current.finishRange?' · Finish '+rangeLabel(current.finishRange):'')+
          (current.estimatedDays && current.estimatedDays!==current.days?' · Crew estimate '+current.estimatedDays+'d':'')+
          (current.needsOpening?' · Confirm next opening':'')+
          (!current.done && current.orderBy?' · Order by '+dateText(current.orderBy,true):'')+
          (current.lateDays?' · '+current.lateDays+(current.lateDays===1?' day':' days')+' past target':'')+
          (impact?' · Project finishes '+Math.abs(impact)+(Math.abs(impact)===1?' day ':' days ')+(impact>0?'later':'earlier'):'');
        if (forecast.finishRange || schedule.finishRange) estimate.append(element('div','rn-project-estimate',
          'Project finish · '+(forecast.finishRange?rangeLabel(forecast.finishRange):dateText(forecast.finish,true))));
      } catch (error) { estimate.textContent=fields.namedItem('title').value.trim()?error.message:''; }
    }
    if (canEdit) {
      const submit=element('button','rn-primary','Save task');
      const persist=async tasks=>{
        modal.querySelector('.rn-top button').focus({preventScroll:true});
        form.inert=true;
        await save(tasks,{message,afterSave:()=>{
          modal.close();
          focusTask(initial.id);
        }});
        form.inert=false;
      };
      if (task) {
        const remove=button('Delete task',()=>{
          const linked=state.tasks.filter(t=>t.dependsOn?.includes(id));
          if (linked.length) { message.textContent='Remove this prerequisite from '+linked.map(t=>t.title).join(', ')+' first.';return; }
          if (confirm('Delete “'+task.title+'” from the project plan?')) persist(state.tasks.filter(t=>t.id!==id));
        },'rn-delete');
        actions.append(remove);
      }
      actions.append(submit);
      form.onsubmit=event=>{
        event.preventDefault();
        try {
          const tasks=draft();
          scheduleRenovation(tasks,schedule.today,schedule.targetFinish);
          // Omission is protected against older viewers dropping observations.
          // Only send an explicit clear after validating the effective plan.
          const edited=tasks.find(t=>t.id===initial.id);
          if (initial.uncertainty && !edited.uncertainty) edited.uncertainty=null;
          persist(tasks);
        } catch (error) { message.textContent=error.message; }
      };
      form.oninput=preview;
    } else {
      for (const control of fields) control.disabled=true;
    }
    preview();
    modal.append(form);
    modal.showModal();
  }
  load();
}

function timeline({tasks,start,finish,today,targetFinish},visible,canEdit,toggle,edit) {
  const table=element('div','rn-table');
  const first=day(start), span=day(finish)-first+1;
  const percent=n=>100*n/span+'%';
  const interval=Math.ceil(span/6);
  table.style.setProperty('--step',percent(interval));
  const byId=new Map(tasks.map(t=>[t.id,t.title]));
  const axis=element('div','rn-axis');
  axis.append(element('span','rn-label','Task / owner'),element('span','rn-label','Schedule'));
  const ticks=element('div','rn-track');
  for (let i=0;i<span;i+=interval) {
    if (span-i<interval*.8) break;
    const point=iso(first+i);
    const tick=element('span','',span>365 ? point.slice(0,7) : dateText(point));
    tick.style.left=percent(i);
    ticks.append(tick);
  }
  axis.append(ticks);
  table.append(axis);
  const named=ids=>ids.map(id=>byId.get(id)).join(', ');
  const year=start.slice(0,4)!==finish.slice(0,4);
  for (const task of visible.sort((a,b)=>day(a.scheduledStart)-day(b.scheduledStart) || day(a.finish)-day(b.finish))) {
    const row=element('div','rn-row rn-'+task.kind+(task.done?' rn-done':''));
    const label=element('div','rn-task');
    const check=element('input');
    check.type='checkbox'; check.checked=Boolean(task.done); check.disabled=!canEdit;
    check.dataset.task=task.id;
    check.setAttribute('aria-label','Complete '+task.title);
    check.onchange=()=>{
      const done=check.checked;
      check.checked=!done;
      toggle(task.id,done);
    };
    const info=element('div');
    const title=button(task.title,()=>edit(task.id),'rn-name');
    info.append(title,element('div','rn-muted',[kinds[task.kind],task.owner].filter(Boolean).join(' · ')));
    if (waiting(task)) info.append(element('div','rn-blocked','Waiting for '+named(task.blockedBy)));
    else if (!task.done && task.scheduledStart<=today) info.append(element('div','rn-ready','Ready now'));
    label.append(check,info);
    const dates=element('div','rn-dates');
    const duration=task.activeDays ?? task.estimatedDays ?? task.days;
    const detail=task.activeDays?' active':task.kind==='material'?' lead time':task.done?' planned':
      duration!==task.days?' at crew pace':' estimated';
    dates.append(element('strong','',range(task,year)),element('div','rn-muted',
      duration+(duration===1?' day':' days')+detail));
    if (task.expectedDelivery && !task.done) dates.append(element('div',task.deliveryConflict?'rn-risk':'rn-muted',
      'Supplier ETA '+dateText(task.expectedDelivery,true)+(task.deliveryConflict?' · Check order date':'')));
    if (task.needsOpening) dates.append(element('div','rn-risk','Confirm next opening'));
    else if (task.needsConfirmation && !task.bookedOn) dates.append(element('div','rn-risk','Booking unconfirmed'));
    if (task.bookedOn && !task.done) dates.append(element('div',task.bookedOn===task.scheduledStart?'rn-muted':'rn-risk',
      'Booked '+dateText(task.bookedOn,true)));
    const targetDate=value=>dateText(value,year || value.slice(0,4)!==start.slice(0,4));
    if (task.due) dates.append(element('div',task.lateDays?'rn-risk':'rn-muted','Due '+targetDate(task.due)+
      (task.lateDays?' · '+task.lateDays+'d late':'')));
    if (task.orderBy && !task.done) dates.append(element('div','rn-muted','Order by '+targetDate(task.orderBy)));
    if (task.overdueDays) dates.append(element('div','rn-risk',task.overdueDays+'d overdue'));
    if (task.delayDays && !task.done) dates.append(element('div','rn-blocked','Start +'+task.delayDays+'d'));
    const track=element('div','rn-track');
    if (targetFinish && targetFinish>=start && targetFinish<=finish) {
      const line=element('span','rn-project-due');
      line.style.left=percent(day(targetFinish)-first+1);
      line.title='Target finish · '+dateText(targetFinish,true);
      track.append(line);
    }
    if (today>=start && today<=finish) {
      const line=element('span','rn-today');
      line.style.left=percent(day(today)-first+.5);
      line.title='Today · '+dateText(today,true);
      track.append(line);
    }
    const bar=element('span','rn-bar'+(task.critical?' rn-critical':''));
    bar.style.left=percent(day(task.scheduledStart)-first);
    bar.style.width=percent(day(task.finish)-day(task.scheduledStart)+1);
    bar.title=[task.title,range(task,true),task.critical?'Critical path':'',task.notes].filter(Boolean).join('\n');
    const width=(day(task.finish)-day(task.scheduledStart)+1)/span;
    bar.textContent=width<.055?'':task.done?'Done':width<.17?duration+'d':task.owner||kinds[task.kind];
    bar.onclick=()=>edit(task.id);
    if (task.critical) title.setAttribute('aria-description','Critical path');
    track.append(bar);
    if (task.due && task.due>=start && task.due<=finish) {
      const mark=element('span','rn-due');
      mark.style.left=percent(day(task.due)-first+1);
      mark.title='Needed by '+dateText(task.due,true);
      track.append(mark);
    }
    row.append(label,dates,track);
    table.append(row);
  }
  return table;
}

function showCalendar(projectId,state,subscriptions,request) {
  const modal=dialog('Calendar',true);
  const body=element('div','rn-calendar');
  body.append(element('p','','Download the current schedule as all-day events. The file includes task names, types, dates and completion status.'),
    button('Download .ics',()=>{
      const link=element('a');
      link.download='renovation.ics';
      link.href=URL.createObjectURL(new Blob([renovationCalendar(projectId,state)],{type:'text/calendar'}));
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),30000);
    }));
  modal.append(body);
  modal.showModal();
  if (!subscriptions) return;
  const panel=element('div','rn-subscription');
  body.append(element('h3','','Subscribe to updates'),
    element('p','','Anyone with the link can read these events and their task and project IDs. Notes and owner fields stay private. Changes flow from Turnkey when your calendar app refreshes.'),panel);
  async function update(action) {
    const changing=action!=='status';
    if (changing) modal.querySelector('.rn-top button').focus({preventScroll:true});
    panel.replaceChildren(element('p','','Checking subscription…'));
    try {
      const {active,token}=await request('/calendar/'+action,action==='status'?undefined:{});
      panel.replaceChildren();
      if (token) {
        const field=element('input');
        field.readOnly=true;
        field.setAttribute('aria-label','Subscription URL');
        field.value=new URL('/api/projects/'+encodeURIComponent(projectId)+'/renovation/calendar/schedule.ics?key='+token,location.origin).href;
        field.onfocus=()=>field.select();
        const copy=button('Copy link',async()=>{
          try { await navigator.clipboard.writeText(field.value); copy.textContent='Copied'; }
          catch { field.focus(); field.select(); }
        });
        panel.append(element('p','','Copy this link now and add it as a calendar subscription. It appears only once.'),field,copy);
      } else if (active) panel.append(element('p','','This project has an active link. Revoke it before creating a new one.'));
      if (!active) panel.append(button('Create subscription link',()=>update('create'),'rn-primary'));
      else panel.append(button('Revoke link',()=>{
        if (confirm('Stop future calendar updates for everyone using this link?')) update('revoke');
      },'rn-delete'));
    } catch {
      panel.replaceChildren(element('p','rn-risk','Could not check the subscription.'),button('Try again',()=>update('status')));
    } finally {
      if (changing && modal.open) panel.querySelector('input,button')?.focus();
    }
  }
  update('status');
}

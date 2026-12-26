import {drawFinishRanges,finishRangeStyles} from './finish-ranges.mjs';

// One read-only comparison for the project dialog and the sandboxed MCP App.
// Keep these two functions self-contained. The resource ships their source,
// never project data. Only the host's tool result supplies the observations.
export function renderRenovationImpact(root, result, draw=drawFinishRanges) {
  const {impact,preview,version,actorId}=result;
  const {beforeFinish,afterFinish,deltaDays,today,update,changes}=impact ?? {};
  const year=beforeFinish?.slice(0,4)!==afterFinish?.slice(0,4);
  // Object methods keep bundlers from injecting external function-name
  // helpers into code that also runs outside the Worker.
  const {date,duration,el}={
    date(s,long=year) {
      return new Date(s).toLocaleDateString('en-US',{
        month:'short',day:'numeric',year:long?'numeric':undefined,timeZone:'UTC',
      });
    },
    duration(n) {return n+(n===1?' day':' days');},
    el(tag,name='',text='') {
      const node=document.createElement(tag);
      node.className=name;
      node.textContent=text;
      return node;
    },
  };
  const card=el('article','impact');
  card.setAttribute('aria-label','Renovation forecast');
  const eyebrow=el('header');
  if (result.schedule) {
    eyebrow.append(el('span','','Renovation plan'),el('span','stamp','Plan v'+version));
    const view=el('div');
    card.append(eyebrow,view);
    root.replaceChildren(card);
    draw(view,result);
    return;
  }
  eyebrow.append(el('span','','Scheduled finish'+(year?'':' · '+afterFinish.slice(0,4))),
    el('span','stamp',preview?'Preview · Unsaved':'Saved · v'+version));
  const title=el('div','comparison');
  if (deltaDays) title.append(el('span','prior',date(beforeFinish)),el('span','arrow','→'));
  title.append(el('strong','',date(afterFinish)),
    el('span','shift '+(deltaDays>0?'later':deltaDays<0?'earlier':''),
      deltaDays?duration(Math.abs(deltaDays))+(deltaDays>0?' later':' earlier'):'Same date'));
  const report=el('div','report');
  report.append(el('strong','',impact.title), update.expectedDelivery?' expected '+date(update.expectedDelivery,true):
    ' finished '+date(update.completedOn,true)+
    (update.activeDays?' · '+update.activeDays+' active '+(update.activeDays===1?'day':'days'):''));
  card.append(eyebrow,title,report);
  const permits=changes.filter(c=>c.needsConfirmation);
  for (const c of permits) {
    card.append(el('div','notice',c.title+' · '+(c.needsOpening?'Confirm the next opening. Dates are provisional.':
      'The forecast assumes '+date(c.afterStart,true)+'. '+(c.bookedOn?'Still booked for '+date(c.bookedOn,true)+'.':'Booking unconfirmed.'))));
  }
  const view=el('div');
  card.append(view);
  draw(view,{impact});
  if (impact.clockDays) card.append(el('div','foot','Compared with '+date(impact.baselineDay,true)+'. Without this report, open work alone would have shifted the finish '+duration(impact.clockDays)+' later.'));
  if (update.note || actorId) {
    const source=el('details','source');
    source.append(el('summary','','Site report · '+date(today,true)),el('div','',[actorId,update.note].filter(Boolean).join(' · ')));
    card.append(source);
  }
  root.replaceChildren(card);
}

// https://developers.openai.com/plugins/build/chatgpt-ui
// https://apps.extensions.modelcontextprotocol.io/api/interfaces/app.McpUiInitializeRequest.html
function connectImpact(render,draw) {
  const root=document.querySelector('main');
  let observer;
  const {send,theme,show}={
    send(body) {parent.postMessage({jsonrpc:'2.0',...body},'*');},
    theme(ctx) {document.documentElement.dataset.theme=ctx?.theme ?? '';},
    show(result) {
      if (result?.impact?.changes?.length || result?.schedule?.tasks) render(root,result,draw);
      else root.textContent='No comparison available. Check the tool response for details.';
    },
  };
  window.addEventListener('message',event=>{
    const msg=event.data;
    if (event.source!==parent || msg?.jsonrpc!=='2.0') return;
    if (msg.id===1 && msg.result && !observer) {
      theme(msg.result.hostContext);
      send({method:'ui/notifications/initialized',params:{}});
      observer=new ResizeObserver(()=>send({method:'ui/notifications/size-changed',
        params:{height:Math.ceil(root.getBoundingClientRect().height)}}));
      observer.observe(root);
    }
    if (msg.method==='ui/notifications/host-context-changed') theme(msg.params);
    if (msg.method==='ui/notifications/tool-result') show(msg.params?.structuredContent);
    if (msg.method==='ui/resource-teardown') {
      observer?.disconnect();
      send({id:msg.id,result:{}});
    }
  });
  if (window.openai?.toolOutput) show(window.openai.toolOutput);
  window.addEventListener('openai:set_globals',event=>{
    const output=event.detail?.globals?.toolOutput;
    if (output) show(output);
  });
  send({id:1,method:'ui/initialize',params:{appInfo:{name:'Turnkey',version:'1.0.0'},
    protocolVersion:'2026-01-26',appCapabilities:{}}});
}

export function renovationImpactHtml() {
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<title>Renovation forecast</title><style>body{margin:0}'+impactStyles+finishRangeStyles+'</style>'+
    '<main>Calculating the renovation forecast…</main><script>('+connectImpact.toString()+')('+renderRenovationImpact.toString()+','+drawFinishRanges.toString()+');</script></html>';
}

export const impactStyles=`
.impact {
  --ink:#231f1b; --sub:#675f55; --bg:#fffdf9; --wash:#f5f0e7; --line:#ded8ce;
  --prior:#b5ab9d; --new:#266764; --risk:#9e401e;
  container-type:inline-size; font:400 14px/1.45 var(--sans,system-ui,sans-serif);
  font-variant-numeric:tabular-nums; background:var(--bg); color:var(--ink);
  padding:clamp(12px,3.2vw,24px); overflow-wrap:anywhere;
}
[data-theme=dark] .impact {
  --ink:#fffaf1; --sub:#cac4bb; --bg:#252422; --wash:#343330; --line:#504e49;
  --prior:#938c82; --new:#86d4ca; --risk:#ffaf87;
}
.impact header,.comparison {display:flex; align-items:center; gap:8px; flex-wrap:wrap}
.impact header {justify-content:space-between}
.impact header,.source,.foot {color:var(--sub); font-size:13px}
.impact header {font-weight:600}
.stamp {font-weight:500}
.comparison {font:700 clamp(24px,5.6cqw,34px)/1.25 var(--display,system-ui,sans-serif); letter-spacing:-.03em; margin:6px 0}
.prior,.arrow {color:var(--sub); font-weight:400}
.shift {font:600 14px/1.5 var(--sans,system-ui,sans-serif); letter-spacing:normal; background:var(--wash); padding:3px 10px; border-radius:6px}
.earlier,.early {color:var(--new)}
.later,.late,.notice {color:var(--risk)}
.impact .source summary {cursor:pointer; color:var(--new); font-weight:600; margin-top:8px}
.notice,.foot,.source {margin-top:12px}
.notice {font-weight:500; font-size:13px}
`;

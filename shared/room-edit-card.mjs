// The sandbox receives the checked result directly. No project credentials,
// scene downloads or follow-up model turn are needed to draw the plan.
function connectRoomEdit() {
  const root=document.querySelector('main');
  let observer;
  // Object methods keep the inlined script independent of bundle helpers.
  const {send,element,svg,point,mm,drawPlan,show,theme}={
    send(body) { parent.postMessage({jsonrpc:'2.0',...body},'*'); },
    element(tag,text='',className='') {
      const node=document.createElement(tag);
      node.className=className;
      node.textContent=text;
      return node;
    },
    svg(parent,tag,attrs,text='') {
      const node=document.createElementNS('http://www.w3.org/2000/svg',tag);
      for (const [key,value] of Object.entries(attrs)) node.setAttribute(key,value);
      if (text) node.textContent=text;
      parent.append(node);
      return node;
    },
    point(pair) { return Array.isArray(pair) && pair.length>=2 && pair.slice(0,2).every(Number.isFinite); },
    mm(n) { return n.toLocaleString('en-US',{maximumFractionDigits:2})+' mm'; },
    drawPlan(card,context,edits,title) {
      const {room,furniture}=context;
      const polygon=room?.polygonMm, origin=room?.originMm??[0,0], yaw=room?.yawDeg??0;
      if (!point(origin)||!Number.isFinite(yaw)||!Array.isArray(polygon)||polygon.length<3||
          polygon.length>10000||!polygon.every(point)||!Array.isArray(furniture)||furniture.length>1000) return;
      // The polygon is level-local. Undo the room origin and rotation, then
      // flip the vertical axis to agree with room-local furniture in SVG.
      const angle=yaw*Math.PI/180, c=Math.cos(angle), s=Math.sin(angle);
      const points=polygon.map(([u,v])=>{
        const x=u-origin[0], y=v-origin[1];
        return [x*c+y*s,x*s-y*c];
      });
      const xs=points.map(p=>p[0]), ys=points.map(p=>p[1]);
      const left=Math.min(...xs), top=Math.min(...ys);
      const w=Math.max(...xs)-left, h=Math.max(...ys)-top;
      if (![w,h].every(n=>Number.isFinite(n)&&n>0)) return;
      const u=Math.max(w/410,h/300), pad=26*u;
      const box=[left-pad,top-pad,w+2*pad,h+2*pad];
      const plan=svg(card,'svg',{role:'img','aria-label':title+' furniture plan',viewBox:box.join(' ')});
      const grid=svg(svg(plan,'defs',{}),'pattern',{id:'grid',width:500,height:500,patternUnits:'userSpaceOnUse'});
      svg(grid,'path',{d:'M500 0H0V500',fill:'none',stroke:'#ede6da','stroke-width':u});
      const outline=points.map(p=>p.join(',')).join(' ');
      svg(plan,'polygon',{points:outline,fill:'#fffdf8'});
      svg(plan,'polygon',{points:outline,fill:'url(#grid)',stroke:'#544940','stroke-width':4*u,'stroke-linejoin':'round'});
      const items=new Map(furniture.map(item=>[item?.id,item]));
      if (items.size!==furniture.length || !Array.isArray(edits)) return;
      for (const edit of edits) {
        const pose=edit?.pose, item=items.get(edit?.id);
        if (!item||edit.type!=='move_furniture'||!pose||!Object.keys(pose).length||
            !Object.keys(pose).every(key=>['xMm','yMm','yawDeg'].includes(key)&&Number.isFinite(pose[key]))) return;
        items.set(item.id,{...item,xMm:pose.xMm??item.xMm,yMm:pose.yMm??item.yMm,yawDeg:pose.yawDeg??item.yawDeg});
      }
      const labels=[];
      for (const item of items.values()) {
        if (!item||typeof item.id!=='string') return;
        const {xMm:x,yMm:y,yawDeg:deg=0,bounds}=item;
        // Use the envelope checked by Turnkey. A centered measured envelope
        // that matches the catalog dimensions omits its redundant bounds.
        let {widthMm:width,depthMm:depth}=item;
        let offset=item.placementEnvelope==='measured'?null:item.offsetMm;
        if (bounds) {
          if (!point(bounds.minMm)||!point(bounds.maxMm)) return;
          width=bounds.maxMm[0]-bounds.minMm[0];
          depth=bounds.maxMm[1]-bounds.minMm[1];
          offset=[0,1].map(i=>(bounds.minMm[i]+bounds.maxMm[i])/2);
        }
        if (![x,y,deg,width,depth].every(Number.isFinite)||width<=0||depth<=0) return;
        if (offset!=null && !point(offset)) return;
        const [dx,dy]=offset??[0,0];
        const group=svg(plan,'g',{'data-piece':item.id,
          transform:'translate('+x+' '+(-y)+') rotate('+(-deg)+') translate('+dx+' '+(-dy)+')',
          stroke:'#805f3f','stroke-width':u,'stroke-linejoin':'round'});
        const name=typeof item.name==='string'&&item.name.trim()?item.name:item.id;
        const label=name.charAt(0).toUpperCase()+name.slice(1);
        const seat=/sofa|chair|bench|couch|loveseat/i.test(name);
        const radius=Math.min(width,depth)*(seat ? .14 : .055);
        svg(group,'rect',{x:-width/2,y:-depth/2,width,height:depth,rx:radius,fill:'#d7b992'});
        svg(group,'title',{},label+' · '+mm(width)+' × '+mm(depth));
        if (seat) {
          svg(group,'rect',{x:-width*.38,y:-depth*.25,width:width*.76,height:depth*.67,rx:radius*.5,fill:'#ead2b2'});
          if (/sofa|couch|loveseat/i.test(name)) svg(group,'path',{d:'M0 '+(-depth*.25)+'V'+depth*.42});
        } else {
          svg(group,'rect',{x:-width*.45,y:-depth*.44,width:width*.9,height:depth*.88,rx:radius*.6,fill:'none','stroke-width':u*.65});
        }
        const theta=deg*Math.PI/180, cos=Math.cos(theta), sin=Math.sin(theta);
        const cx=x+dx*cos-dy*sin, cy=-y-dx*sin-dy*cos;
        const rise=(Math.abs(width*sin)+Math.abs(depth*cos))/2;
        const ly=cy+rise+17*u>top+h ? cy-rise-8*u : cy+rise+15*u;
        labels.push({cx,ly,label});
      }
      for (const {cx,ly,label} of labels) {
        const short=label.length>19?label.slice(0,18)+'…':label;
        const margin=Math.min(w/2,(short.length*3.5+3)*u);
        svg(plan,'text',{x:Math.max(left+margin,Math.min(cx,left+w-margin)),y:ly,
          'font-size':12*u,'text-anchor':'middle',fill:'#42382e',stroke:'#fffdf8',
          'stroke-width':3*u,'paint-order':'stroke'},short);
      }
      return plan;
    },
    show(result,metadata) {
      const mode=result?.displayMode;
      const saved=result?.saved===true, preview=mode==='preview'&&!saved;
      if (!['saved','unchanged','preview','current'].includes(mode)||saved!==(mode==='saved')) {
        root.textContent='No room result available.';
        return;
      }
      const expected=saved?result.revisionId:result.baseRevisionId;
      let context=result.context;
      // Use metadata only from this exact result. Never draw or label an edit
      // with a different project's, branch's or revision's private room.
      const packet=metadata?.['turnkey.place/roomContext'];
      if (context===undefined && !result.contextUnavailable && (saved||preview) &&
          packet && expected && packet.revisionId===expected &&
          (packet.headRevisionId===undefined||packet.headRevisionId===expected) &&
          !packet.truncated && !packet.incomplete && packet.editPath==='typed' &&
          packet.scope==='native' && packet.stale===false && packet.room?.id===result.roomId &&
          ['projectId','branch','roomId'].every(k=>result[k] && packet[k]===result[k])) context=packet;
      const title=typeof context?.room?.name==='string'&&context.room.name.trim() ? context.room.name : 'Room plan';
      const card=element('article'), header=element('header');
      card.dataset.mode=mode;
      const status=saved?(context?.stale?'Saved earlier':'Saved'):preview?'Preview · Unsaved':mode==='current'?'Current':'Unchanged';
      header.append(element('h2',title),element('span',status,'status'));
      card.append(header);
      const plot=element('div','','plot');
      const mismatch=['projectId','branch','roomId'].some(key=>result[key]!==undefined&&context?.[key]!==result[key]);
      if (context?.stale) card.append(element('p','This revision has been superseded. Refresh the room to see the latest layout.'));
      else if (context?.truncated||context?.incomplete) card.append(element('p','Room details are incomplete. Refresh the room to see the full layout.'));
      else if (!context||mismatch||(expected&&expected!==context.revisionId)||context.scope==='source_inputs'||
        !drawPlan(plot,context,preview?result.edits:[],title)) card.append(element('p','A complete floor plan is unavailable for this result.'));
      else card.append(plot);
      const gaps=Array.isArray(result.clearances)?result.clearances.slice(0,16):[];
      if (mode==='unchanged') {
        const reason=result.issues?.[0]?.message??result.warnings?.[0]?.message;
        card.append(element('p',typeof reason==='string'?reason:result.status==='pass'?
          'The layout is already in this position.':'The proposed layout did not pass all checks.'));
      }
      if (gaps.length) {
        card.append(element('h3',mode==='unchanged'?'Proposed clearances':'Clearances'));
        for (const gap of gaps) {
          if (!Array.isArray(gap?.instanceIds)||gap.instanceIds.length!==2||!gap.instanceIds.every(id=>typeof id==='string')) continue;
          const row=element('div','','gap');
          const measured=gap.status==='measured'&&Number.isFinite(gap.distanceMm);
          const names=gap.instanceIds.map(id=>{
            const label=Array.isArray(context?.furniture) && context.furniture.find(item=>item?.id===id)?.name;
            return typeof label==='string'&&label.trim()?label:id;
          });
          row.append(element('span',names.join(' – ')),element('strong',measured?mm(gap.distanceMm):'Unknown'));
          if (Number.isFinite(gap.minimumMm)) {
            row.append(element('span',(gap.met===false?'Below ':'Min. ')+mm(gap.minimumMm),'minimum'));
            if (gap.met===false) row.classList.add('failed');
          }
          card.append(row);
        }
      }
      root.replaceChildren(card);
    },
    theme(ctx) {document.documentElement.dataset.theme=ctx?.theme==='dark'?'dark':'light';},
  };
  window.addEventListener('message',event=>{
    const msg=event.data;
    if (event.source!==parent||msg?.jsonrpc!=='2.0') return;
    if (msg.id===1&&msg.result&&!observer) {
      theme(msg.result.hostContext);
      send({method:'ui/notifications/initialized',params:{}});
      observer=new ResizeObserver(()=>send({method:'ui/notifications/size-changed',
        params:{height:Math.ceil(root.getBoundingClientRect().height)}}));
      observer.observe(root);
    }
    if (msg.method==='ui/notifications/host-context-changed') theme(msg.params);
    if (msg.method==='ui/notifications/tool-result') show(msg.params?.structuredContent,msg.params?._meta);
    if (msg.method==='ui/resource-teardown') {
      observer?.disconnect();
      send({id:msg.id,result:{}});
    }
  });
  if (window.openai?.toolOutput) show(window.openai.toolOutput,window.openai.toolResponseMetadata);
  window.addEventListener('openai:set_globals',event=>{
    const globals=event.detail?.globals;
    if (globals?.toolOutput) show(globals.toolOutput,globals.toolResponseMetadata);
  });
  send({id:1,method:'ui/initialize',params:{appInfo:{name:'Turnkey',version:'1.0.0'},
    protocolVersion:'2026-01-26',appCapabilities:{}}});
}

const styles=`
:root {--paper:#fffdf8;--ink:#332e29;--soft:#71665b;--line:#e4ddd2;--green:#296459;--red:#973c1c}
[data-theme=dark] {--paper:#292620;--ink:#fffaf1;--soft:#d0c8bb;--line:#514c43;--green:#a7dfca;--red:#ffb595}
body {margin:0;background:var(--paper);color:var(--ink);font:14px/1.4 system-ui,sans-serif}
main {overflow-wrap:anywhere}
article {padding:clamp(12px,3vw,20px);font-variant-numeric:tabular-nums}
header,.gap {display:flex;align-items:center;gap:10px}
header {justify-content:space-between;margin-bottom:14px}
h2,h3,p {margin:0}
h2 {font:500 clamp(23px,5vw,30px)/1.15 Georgia,serif;letter-spacing:-.025em}
.status {flex:none;font-weight:600;font-size:13px;color:var(--green)}
.status::before {content:"";display:inline-block;width:7px;height:7px;border-radius:50%;margin:0 7px 1px 0;background:currentColor}
[data-mode=preview] .status,[data-mode=current] .status {color:var(--soft)}
[data-mode=unchanged] .status,.failed strong,.failed .minimum {color:var(--red)}
.plot {border:1px solid var(--line);border-radius:8px;background:#f4f0e8}
svg {display:block;width:100%;height:clamp(240px,72vw,360px);font-weight:500}
p {margin-top:12px}
h3 {font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:var(--soft);margin:16px 0 6px}
.gap {padding:8px 0;border-top:1px solid var(--line);flex-wrap:wrap;gap:4px 12px}
.gap>span:first-child {flex:1;text-transform:capitalize;min-width:7em}
.minimum {color:var(--soft);font-size:13px}
`;

export function roomEditCardHtml() {
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<title>Room edit</title><style>'+styles+'</style><main aria-live="polite">Preparing the room plan…</main>'+
    '<script>('+connectRoomEdit.toString()+')();</script></html>';
}

import {clearSpan,faceLength,fixturesOnFace,footprint,footprintDimensions,reviewLengths,levelWallData,roomFaces,wallPoint} from './review-geometry.mjs';
import {roomSourceMeshes} from '../shared/source-objects.mjs';
import {sourceFootprints} from '../shared/source-footprints.mjs';
import {reviewNavigationStyles} from './review-navigation-styles.mjs';
import {addShortcut,createShowHintsButton,keyHint,learnShortcut,matchesPlainKey,setShortcutActive,shortcutHelp,shortcutKeys} from './keyboard-hints.mjs';

const ns='http://www.w3.org/2000/svg';
const element=(tag,text)=>{const e=document.createElement(tag);if(text)e.textContent=text;return e;};
function svg(tag,attrs,parent) {
  const e=document.createElementNS(ns,tag);
  for(const [k,v] of Object.entries(attrs))e.setAttribute(k,v);
  parent?.append(e);return e;
}
function button(label,action) {
  const b=element('button',label);b.type='button';b.onclick=action;return b;
}
function select(label,rows,value,action) {
  const picker=element('select');picker.setAttribute('aria-label',label);
  picker.replaceChildren(...rows.map(([id,name])=>new Option(name,id)));
  picker.value=value;picker.onchange=()=>action(picker.value);return picker;
}
function nameOf(face){return [face.id,face.alias&&'Wall '+face.alias,face.landmark||face.label!==face.id&&face.label].filter(Boolean).join(' · ');}
function svgPoint(drawing,event) {
  const matrix=drawing.getScreenCTM();
  if(!matrix)return null;
  const p=new DOMPoint(event.clientX,event.clientY).matrixTransform(matrix.inverse());
  return [p.x,p.y];
}
// Dimension the full projected extent, including wall thickness where given.
// Keep sheet annotations in the same coordinate system as the measured face
// or footprint. They follow zoom and pan without taking part in hit testing.
function dimensionSheet(sheet, x, y, width, height, size, dimension) {
  const layer=svg('g',{'pointer-events':'none',class:'tk-dimensions'},sheet);
  const stroke={'vector-effect':'non-scaling-stroke',stroke:'currentColor',fill:'none'};
  function span(startX,startY,angle,length) {
    const offset=size*.06, end=offset*1.26, tick=size*.008;
    const label=dimension(length), font=size*.029;
    // A short return or a narrow wall may have no space for a centred label.
    if(length<size*label.length*.018) return;
    const group=svg('g',{transform:`translate(${startX} ${startY}) rotate(${angle})`,'font-size':font},layer);
    svg('path',{...stroke,'stroke-width':.8,
      d:`M0 -${tick}V-${end}M${length} -${tick}V-${end}M-${2*tick} -${offset}h${length+4*tick}`},group);
    svg('path',{...stroke,'stroke-width':1.7,
      d:`M-${tick} ${tick-offset}l${tick*2} -${tick*2}M${length-tick} ${tick-offset}l${tick*2} -${tick*2}`},group);
    // Mask the complete monospaced label, including white space inside a
    // fractional dimension. Leave both ticks clear when the sheet is narrow.
    const widthEm=label.length*.62+1, available=(length-4*tick)/widthEm;
    const caption=svg('g',{transform:`translate(${length/2} ${-offset})`,
      'font-size':Math.min(font,available)},group);
    if (available>=font*1.8) caption.classList.add('tk-dimension-roomy');
    svg('rect',{x:-widthEm/2+'em',y:'-.6em',width:widthEm+'em',height:'1.2em',
      fill:'var(--paper, #FCFAF5)'},caption);
    svg('text',{dy:'.34em','text-anchor':'middle',fill:'var(--espresso, #231F1B)'},caption).textContent=label;
  }
  span(x,y,0,width);
  span(x,y+height,-90,height);
}

function zoomPan(drawing,save,restore) {
  if (restore) drawing.setAttribute('viewBox',restore);
  let drag;
  function change(x,y,w,h) {
    const value=[x,y,w,h].join(' ');drawing.setAttribute('viewBox',value);save(value);
  }
  const baseWidth=drawing.viewBox.baseVal.width;
  drawing.addEventListener('wheel',event=>{
    event.preventDefault();const p=svgPoint(drawing,event);if(!p)return;
    const box=drawing.viewBox.baseVal,scale=Math.exp(Math.sign(event.deltaY)*0.12);
    if (box.width*scale<baseWidth/30 || box.width*scale>baseWidth*15)return;
    change(p[0]-(p[0]-box.x)*scale,p[1]-(p[1]-box.y)*scale,box.width*scale,box.height*scale);
  },{passive:false});
  drawing.addEventListener('pointerdown',e=>{
    if(e.button!==0 && e.button!==1)return;
    drag={id:e.pointerId,x:e.clientX,y:e.clientY,box:[drawing.viewBox.baseVal.x,drawing.viewBox.baseVal.y],matrix:drawing.getScreenCTM().inverse()};
  });
  drawing.addEventListener('pointermove',e=>{
    if(!drag||drag.id!==e.pointerId)return;
    if(!drag.active && Math.hypot(e.clientX-drag.x,e.clientY-drag.y)<5)return;
    if(!drag.active)drawing.setPointerCapture(e.pointerId);
    drag.active=true;
    const start=new DOMPoint(drag.x,drag.y).matrixTransform(drag.matrix), now=new DOMPoint(e.clientX,e.clientY).matrixTransform(drag.matrix);
    const box=drawing.viewBox.baseVal;
    change(drag.box[0]+start.x-now.x,drag.box[1]+start.y-now.y,box.width,box.height);
  });
  let dragged=false;
  drawing.addEventListener('pointerup',()=>{dragged=Boolean(drag?.active);drag=null;});
  drawing.addEventListener('pointercancel',()=>{drag=null;});
  drawing.addEventListener('click',event=>{if(dragged){event.stopImmediatePropagation();dragged=false;}},true);
}

export function mountReviewNavigation({host,stage,loadPlanAsset=stage?.loadPlanAsset,showStill,state,params=new URLSearchParams(),revisionId,onChange,onShell,lengthUnit=state.review?.lengthUnit,escapeTarget=document,hintsHost,navigationMenu,assemblyLabel='Whole house',frameSelectedFloor=false,planOutline,compactTools=false,walkthroughPose}) {
  let {unit, mmPerUnit, pickStepMm, input, dimension} = reviewLengths(lengthUnit);
  function lengthLabel(a,b){return dimension(Math.hypot(a[0]-b[0],a[1]-b[1]));}
  const {rooms,levels}=state.model;
  const savedViews=new Map(), poses=new Map(), modes=new Map(), wallGeometry=new Map();
  const bar=element('nav');bar.className='tk-review-nav';bar.setAttribute('aria-label','House navigation');
  const sheets=element('section');sheets.className='tk-review-sheets';
  const dock=element('div');dock.className='tk-review-tools';
  const showHints=createShowHintsButton();
  hintsHost?.append(showHints);
  let upButton, measureButton, walkButton;
  const message=element('output');message.className='tk-review-reading';message.setAttribute('aria-live','polite');
  const loading=element('output');loading.className='tk-review-loading';loading.setAttribute('role','status');
  const style=element('style');
  if (!document.getElementById('tk-preview-styles')) {
    style.textContent=reviewNavigationStyles;
    host.append(style);
  }
  host.append(sheets);
  (navigationMenu?.controls ?? host).append(bar);
  host.append(dock,message);
  // Placement and walking can start without a navigation redraw. Keep the
  // visible hint and the key announced by assistive technology in sync.
  const activeTools=['data-review-walking','data-review-placing','data-furniture-drag','data-review-picking'];
  const toolActive=()=>activeTools.some(name=>host.hasAttribute(name));
  function syncUpShortcut(){
    if(upButton)setShortcutActive(upButton,!toolActive());
  }
  const toolsObserver=new MutationObserver(syncUpShortcut);
  toolsObserver.observe(host,{attributeFilter:activeTools});
  let query=new URLSearchParams(params),selected={},scope='',mode='',room,level,face,measuring=false,walkPick=false,planReturn,start,serial=Promise.resolve(),disposed=false;
  let closeStill, navigationId=0;
  function loadingDetails() { loading.textContent='Loading details…'; }
  function clearFeedback(){start=null;message.textContent='';}
  function go(id,view) {
    const next=new URLSearchParams(query);next.set('scope',id);
    if(view==='plan')next.set('view','plan');else next.delete('view');
    return navigate(next);
  }
  function saveCamera(){
    if(mode==='3d'&&scope&&!stage.isWalking)poses.set(scope,stage.readPose());
  }
  function resolve(p) {
    const [kind,id,faceId]=(p.get('scope')||'house').split('/');
    const r=(kind==='room'||kind==='wall')&&rooms.find(row=>row.id===id);
    const l=levels.find(row=>row.id===(r?r.levelId:kind==='level'?id:null));
    const faces=r?roomFaces(state,r):[], f=kind==='wall'&&faces.find(row=>row.id===faceId||row.featureId===faceId);
    const modelMode=stage?'3d':showStill?'still':'plan';
    return {room:r||null,level:l,faces,face:f||null,
      scope:f?'wall/'+r.id+'/'+f.id:r?'room/'+r.id:l?'level/'+l.id:'house',
      mode:f?'wall':p.get('view')==='plan'?'plan':modelMode};
  }
  function leaveWalk() {
    if(!stage?.isWalking)return;
    planReturn=null;
    stage.endReviewWalk?.();
  }
  function navigate(newParams,{emit=true,remember=true,walkthroughPose}={}) {
    const next = new URLSearchParams(newParams);
    const evidenceKeys = ['previews', 'history'];
    if (!walkthroughPose && evidenceKeys.some(key => query.get(key) !== next.get(key))) {
      const viewParams = params => {
        const copy = new URLSearchParams(params);
        for (const key of evidenceKeys) copy.delete(key);
        copy.sort();
        return copy.toString();
      };
      if (viewParams(query) === viewParams(next)) {
        query = next;
        if (emit) onChange?.(new URLSearchParams(query));
        return serial;
      }
    }
    const id=++navigationId;
    const fromAssembly=mode==='3d' && !room;
    const fromHouse=fromAssembly && scope==='house';
    if(remember){saveCamera();if(scope&&!face)modes.set(scope,mode);}
    leaveWalk();
    query=next;selected=resolve(query);({scope,mode,room,level,face}=selected);
    query.set('scope',scope);
    if(mode!=='plan')query.delete('view');
    else query.set('view','plan');
    // The opening notice covers the initial blank canvas. Once there's a
    // view to interact with, keep the pending state separate from tool hints.
    if (id>1 && mode==='3d' && !stage.isDisplaying(state,room?.id??null)) loadingDetails();
    else loading.textContent='';
    measuring=walkPick=false;host.removeAttribute('data-review-measuring');clearFeedback();render();
    const target={...selected};
    // A return to the same view can use the pending draw. Only the latest
    // navigation can clear its indicator or report an error.
    const isCurrent=()=>!disposed && scope===target.scope && mode===target.mode;
    serial=serial.catch(()=>{}).then(async()=>{
      if(!stage||!isCurrent())return;
      const levelId=target.room?null:target.level?.id??null;
      if(target.mode!=='3d'){
        if(stage.isDisplaying(state,null))stage.setReviewLevel?.(levelId);
        return;
      }
      const r=target.room?.id??null;
      const sameAssembly=fromAssembly && !target.room && stage.isDisplaying(state,null);
      if(!stage.isDisplaying(state,r)){
        let drewShell=false;
        await stage.update(state,r,{fitView:true,levelId,isCurrent,showShell:!(walkthroughPose && levelId),onShell(){
          drewShell=true;
          // Standalone previews without this callback retain their opening notice.
          if (!isCurrent() || !onShell) return;
          loadingDetails();
          onShell();
        }});
        if(!isCurrent())return;
        // The stage preserved any orbit made on this shell. A saved pose
        // from a detour to Plan would overwrite a more recent camera move.
        if(drewShell)poses.delete(scope);
      }
      stage.setReviewLevel?.(levelId,{animate:sameAssembly});
      // A floor entered from the house inherits the live orbit, even on a repeat visit.
      if(!(sameAssembly && fromHouse && target.level) && poses.has(scope))stage.applyPose(poses.get(scope));
      else if(frameSelectedFloor && target.level && !target.room)stage.frameReviewLevel(target.level.id);
      // Restore only for a URL replay. A newer navigation can also target this floor.
      if(walkthroughPose && levelId && id===navigationId)stage.restoreWalkthrough?.(levelId,walkthroughPose);
      if(!stage.status().complete)message.textContent='Some geometry is unavailable in this revision.';
    }).catch(e=>{if(id===navigationId && isCurrent())message.textContent=e.message;})
      .finally(()=>{if(!disposed && id===navigationId)loading.textContent='';});
    if(emit)onChange?.(new URLSearchParams(query));
    return serial;
  }
  function parentLocation() {
    if(face)return ['room/'+room.id,room.name];
    if(room)return ['level/'+room.levelId,level.name];
    return ['house',assemblyLabel];
  }
  function setTool(kind){
    const restoreFocus=dock.contains(document.activeElement);
    // A walkthrough owns floor clicks until the overview is restored.
    if(kind==='measure'&&stage?.isWalking){
      leaveWalk();
      onChange?.(new URLSearchParams(query));
    }
    measuring=kind==='measure'&&!measuring;walkPick=kind==='walk'&&!walkPick;
    host.toggleAttribute('data-review-measuring',measuring);clearFeedback();
    if(measuring)message.textContent='Choose two points on the same floor.';
    if(walkPick)message.textContent='Choose an open spot on a floor.';
    render();
    if(restoreFocus)(kind==='measure'?measureButton:walkButton)?.focus({preventScroll:true});
  }
  function measure(point,levelId) {
    if(!start||start.level!==levelId){start={point,level:levelId};message.textContent='Choose the second point.';return;}
    message.textContent='Distance '+lengthLabel(start.point,point);start=null;
  }
  function render() {
    const hadFocus=escapeTarget===host && host.contains(document.activeElement);
    closeStill?.();closeStill=undefined;
    bar.replaceChildren();dock.replaceChildren();sheets.replaceChildren();sheets.hidden=mode==='3d';
    // Keep Escape in the embedded viewer when a focused control is replaced.
    if(hadFocus && document.activeElement===document.body)host.focus({preventScroll:true});
    host.dataset.reviewScope=scope;host.dataset.reviewView=mode;
    host.toggleAttribute('data-review-walk-pick',walkPick);
    upButton=undefined;
    if(scope!=='house'){
      const [id,name]=parentLocation();
      upButton=button('Up to '+name,()=>go(id,modes.get(id)??(face?'3d':mode)));
      // Inside a project menu Escape dismisses the menu first.
      if(!navigationMenu&&!measuring&&!walkPick)addShortcut(upButton,'navigation.up');
      bar.append(upButton);
      syncUpShortcut();
    }
    bar.append(select('Floor',[['',assemblyLabel],...levels.map(l=>[l.id,l.name])],level?.id??'',v=>go(v?'level/'+v:'house',mode)));
    if(level)bar.append(select('Room',[['',level.name],...rooms.filter(r=>r.levelId===level.id).map(r=>[r.id,r.name])],room?.id??'',v=>go(v?'room/'+v:'level/'+level.id,mode)));
    if(room&&selected.faces.length)bar.append(select('Wall elevation',[['','Choose a wall'],...selected.faces.map(f=>[f.id,nameOf(f)])],face?.id??'',v=>go(v?'wall/'+room.id+'/'+v:'room/'+room.id,'3d')));
    if(!hintsHost)bar.append(showHints);
    if(navigationMenu) {
      navigationMenu.label.textContent=face ? room.name+' · '+nameOf(face) : room?.name??level?.name??assemblyLabel;
    }
    if(mode==='3d')(navigationMenu?.status ?? bar).append(loading);
    if(!face){
      const views=stage ? [['3D','3d']] : showStill ? [['3D preview','still']] : [];
      if(views.length)views.push(['Plan','plan']);
      for(const [label,key] of views){
        const b=button(label,()=>{if(mode!=='still'||mode!==key)go(scope,key);});b.setAttribute('aria-pressed',String(mode===key));dock.append(b);
      }
      if(mode==='still'){
        closeStill=showStill({scope,name:room?.name??level?.name??assemblyLabel,sheets,dock});
        return;
      }
      if(!compactTools){
        measureButton=button('Measure distance',()=>setTool('measure'));
        measureButton.setAttribute('aria-pressed',String(measuring));
        if(measuring)addShortcut(measureButton,'measurement.cancel');
        dock.append(measureButton);
      }
      if(stage&&mode==='plan'){
        walkButton=button('Walk through',()=>setTool('walk'));
        walkButton.setAttribute('aria-pressed',String(walkPick));
        if(walkPick)addShortcut(walkButton,'walk.cancel');
        dock.append(walkButton);
      }
      if(mode==='plan')drawPlans();
    }else drawWall();
    if(mode==='wall')sheets.append(message);else host.append(message);
    if(!compactTools)dock.append(button('Fit view',()=>{
      if(mode==='3d')stage.fit(room?.id,room?null:level?.id??null);
      else{for(const key of [...savedViews.keys()])if(key.startsWith(scope+'|'))savedViews.delete(key);render();}
    }));
    if(mode==='plan')host.dispatchEvent(new CustomEvent('turnkey:plan-render'));
  }
  // Keep only the bounds across sheet redraws. A new design may change
  // which objects already have independently movable furniture instances.
  const planBounds=new Map();
  function drawSourceObjects(sheet,roomId,coords) {
    if(!loadPlanAsset)return;
    const design=state.design;
    const meshes=roomSourceMeshes(state,roomId).filter(row=>row.hash);
    if(!meshes.length)return;
    const layer=svg('g',{fill:'#51776d','fill-opacity':.18,stroke:'#40695f','stroke-width':10,'stroke-dasharray':'40 18'},sheet);
    for(const {mesh,hash} of meshes){
      const key=JSON.stringify([roomId,mesh.id,hash]);
      let entry=planBounds.get(key);
      if(!entry || entry.design!==design){
        const bounds=loadPlanAsset(hash).then(asset=>asset &&
          sourceFootprints(asset.root,mesh,roomId,design,asset.resources)).catch(()=>null);
        entry={design,bounds};
        planBounds.set(key,entry);
      }
      entry.bounds.then(rows=>{
        if(!rows && planBounds.get(key)===entry)planBounds.delete(key);
        if(!rows || disposed || !sheets.contains(layer))return;
        for(const {footprintMm} of rows){
          const obj=svg('polygon',{points:coords(footprintMm),'data-source-footprint':'','data-room':roomId},layer);
          const [a,b,c]=footprintMm;
          svg('title',{},obj).textContent='Model object · Read-only bounds · '+lengthLabel(a,b)+' × '+lengthLabel(b,c);
        }
      });
    }
  }
  function drawPlans() {
    const row=element('div');row.className='tk-review-plans';sheets.append(row);
    for(const l of level?[level]:levels){
      const section=element('section');section.className='tk-review-sheet';
      const heading=element('h3',l.name);
      section.append(heading);row.append(section);
      const members=rooms.filter(r=>r.levelId===l.id&&(!room||room.id===r.id));
      const data=wallGeometry.get(l.id)??levelWallData(state,l.id);wallGeometry.set(l.id,data);
      const parts=data.solids.filter(s=>!room||s.wall.roomIds.includes(room.id));
      const polygons=members.map(r=>r.polygonMm).filter(Boolean);
      const canOpenRoom=!room&&!measuring&&!walkPick&&polygons.length>0;
      if(canOpenRoom)heading.append(keyHint('plan.open'));
      const points=[...polygons,...parts.map(s=>s.polygon)].flat();
      if(!points.length){section.append(element('p','No measured floor outline.'));continue;}
      const xs=points.map(p=>p[0]),ys=points.map(p=>-p[1]);
      const minX=Math.min(...xs),minY=Math.min(...ys),w=Math.max(1,Math.max(...xs)-minX),h=Math.max(1,Math.max(...ys)-minY);
      const margin=Math.max(w,h)*.10, key=scope+'|plan/'+l.id;
      const sheet=svg('svg',{role:'img','aria-label':'Plan of '+l.name,viewBox:[minX-margin,minY-margin,w+2*margin,h+2*margin].join(' ')},section);
      sheet.dataset.levelId=l.id;
      dimensionSheet(sheet,minX,minY,w,h,Math.max(w,h),dimension);
      const coords=poly=>poly.map(([x,y])=>[x,-y].join(',')).join(' ');
      zoomPan(sheet,v=>saveSheet(key,v),savedViews.get(key));
      for(const r of members){
        if(!r.polygonMm)continue;
        const area=svg('polygon',{points:coords(r.polygonMm),fill:'var(--parchment, #F3EDE1)',stroke:'var(--slate, #5C554C)','stroke-width':12,'aria-label':r.name},sheet);
        area.dataset.room=r.id;
        if(canOpenRoom){
          area.setAttribute('role','button');
          area.setAttribute('tabindex','0');
          bindEnter(area,'plan.open',()=>go('room/'+r.id,'plan'));
        }
        drawSourceObjects(sheet,r.id,coords);
        for(const item of state.design?.instances??[]){
          if(item.roomId!==r.id)continue;
          const shape=footprint(state,r,item,planOutline?.(item));if(!shape)continue;
          const obj=svg('polygon',{points:coords(shape),fill:'#c7ad83',stroke:'#775e3f','stroke-width':9},sheet);
          obj.dataset.room=r.id;obj.dataset.instanceId=item.id;
          const asset=state.catalog.assets.find(a=>a.id===item.assetRevision);
          const {widthMm,depthMm}=footprintDimensions(asset);
          svg('title',{},obj).textContent=(item.name??asset.name??item.id)+' · '+dimension(widthMm)+' × '+dimension(depthMm);
        }
      }
      for(const part of parts){
        const wall=svg('polygon',{points:coords(part.polygon),fill:'var(--espresso, #231F1B)'},sheet);
        wall.dataset.wall=part.wall.id;svg('title',{},wall).textContent=(part.wall.name??part.wall.id)+' · '+lengthLabel(part.wall.startMm,part.wall.endMm);
      }
      const guide=svg('g',{'pointer-events':'none'},sheet);
      sheet.addEventListener('pointermove',e=>{
        if(e.buttons||measuring||walkPick)return;
        guide.replaceChildren();if(!e.target.dataset.room){message.textContent='';return;}
        const v=svgPoint(sheet,e);if(!v)return;
        const p=[v[0],-v[1]], dimensions=[];
        for(const axis of [[1,0],[0,1]]){
          const span=clearSpan(data,p,axis);if(!span)continue;
          const [a,b]=span;svg('line',{x1:a[0],y1:-a[1],x2:b[0],y2:-b[1],stroke:'var(--terracotta, #B34420)','stroke-width':10},guide);
          dimensions.push(lengthLabel(a,b));
        }
        message.textContent=dimensions.join(' × ');
      });
      sheet.addEventListener('pointerleave',()=>{guide.replaceChildren();if(!measuring&&!walkPick)message.textContent='';});
      sheet.addEventListener('click',async e=>{
        const v=svgPoint(sheet,e);if(!v)return;
        const p=[v[0],-v[1]];
        if(measuring){measure(p,l.id);return;}
        if(walkPick){
          if(!e.target.dataset.room){message.textContent='Choose an open spot on a floor.';return;}
          const original=new URLSearchParams(query);
          await go('level/'+l.id,'3d');
          if(scope!=='level/'+l.id||mode!=='3d')return;
          if(stage.startReviewWalk?.(l.id,p)){planReturn=original;return;}
          await navigate(original);message.textContent='There is no clear standing position here.';return;
        }
        if(e.target.dataset.wall&&room){
          const f=selected.faces.find(face=>face.featureId===e.target.dataset.wall);if(f)go('wall/'+room.id+'/'+f.id);
        } else if(e.target.dataset.room)go('room/'+e.target.dataset.room,'plan');
      });
    }
  }
  function drawWall() {
    const f=face,width=faceLength(f),height=f.heightMm,margin=Math.max(width,height)*.10;
    const drawing=svg('svg',{role:'img','aria-label':'Inside elevation of '+nameOf(f),viewBox:[-margin,-margin,width+2*margin,height+2*margin].join(' ')},sheets);
    dimensionSheet(drawing,0,0,width,height,Math.max(width,height),dimension);
    const key=scope+'|wall';zoomPan(drawing,v=>saveSheet(key,v),savedViews.get(key));
    svg('rect',{x:0,y:0,width,height,fill:'var(--parchment, #F3EDE1)',stroke:'var(--espresso, #231F1B)','stroke-width':8},drawing);
    for(const o of f.openings??[]){
      svg('rect',{x:o.fromMm,y:height-o.topMm,width:o.toMm-o.fromMm,height:o.topMm-o.bottomMm,fill:'var(--paper, #FCFAF5)',stroke:'var(--slate, #5C554C)','stroke-width':7},drawing);
    }
    const form=element('div');form.className='tk-review-form';sheets.append(form);
    function distanceInput(label){
      const wrap=element('label',label),input=element('input');input.type='number';input.step='any';input.min='0';wrap.append(input);form.append(wrap);return input;
    }
    const x=distanceInput('From left ('+unit+')'),z=distanceInput('Above floor ('+unit+')');
    const mark=svg('circle',{r:Math.max(width,height)*.012,fill:'var(--terracotta, #B34420)',stroke:'white','stroke-width':4,visibility:'hidden'},drawing);
    let point;
    function display() {
      point=wallPoint(f,x.valueAsNumber*mmPerUnit,z.valueAsNumber*mmPerUnit);
      copyPoint.disabled=!point;
      mark.setAttribute('visibility',point?'visible':'hidden');
      if(point){mark.setAttribute('cx',point.alongMm);mark.setAttribute('cy',height-point.heightMm);}
      message.textContent=point?'From left '+dimension(point.alongMm)+' · above floor '+dimension(point.heightMm):x.value&&z.value?'Choose a point on solid wall.':'';
    }
    function place(a,h,fixtureName){x.value=input(a);z.value=input(h);display();
      if(fixtureName&&point)message.textContent=fixtureName+' · '+message.textContent;
    }
    for(const fixture of fixturesOnFace(state,room,f)){
      const node=svg('g',{tabindex:0,role:'button','aria-label':fixture.name},drawing);
      if(fixture.width&&fixture.height&&Number.isFinite(fixture.bottom))svg('rect',{x:fixture.x-fixture.width/2,y:height-fixture.z-fixture.bottom-fixture.height,width:fixture.width,height:fixture.height,fill:'#c7ad83'},node);
      svg('circle',{cx:fixture.x,cy:height-fixture.z,r:Math.max(width,height)*.015,fill:'#775e3f'},node);
      svg('title',{},node).textContent=fixture.name+' · '+dimension(fixture.x)+' from left · '+dimension(fixture.z)+' above floor';
      node.addEventListener('click',e=>{e.stopPropagation();place(fixture.x,fixture.z,fixture.name);});
      bindEnter(node,'wall.select',()=>place(fixture.x,fixture.z,fixture.name));
    }
    async function copy(withPoint) {
      const chosen=withPoint?point:null;
      const lines=[level.id+' / '+room.id+' / '+nameOf(f)+' · '+f.featureId,
        'Inside face · '+dimension(width)+' wide × '+dimension(height)+' high.',
        'Room XY endpoints ('+f.startMm.map(input).join(', ')+') to ('+f.endMm.map(input).join(', ')+') '+unit+'.'];
      if(chosen)lines.push('From left '+input(chosen.alongMm)+' '+unit+', '+input(chosen.heightMm)+' '+unit+' above finished floor. Room XYZ ('+chosen.xyz.map(input).join(', ')+') '+unit+'.');
      if(revisionId)lines.push('Revision '+revisionId);
      const text=lines.join('\n');
      try{await navigator.clipboard.writeText(text);message.textContent='Reference copied.';}
      catch{let fallback=form.querySelector('textarea');if(!fallback){fallback=element('textarea');fallback.readOnly=true;fallback.setAttribute('aria-label','Wall reference to copy');form.append(fallback);}fallback.value=text;fallback.select();message.textContent='Select and copy the wall reference.';}
    }
    const copyPoint=button('Copy point reference',()=>copy(true));copyPoint.disabled=true;
    form.append(button('Copy wall reference',()=>copy(false)),copyPoint,keyHint('wall.select'));
    x.oninput=z.oninput=display;
    drawing.addEventListener('click',e=>{const v=svgPoint(drawing,e);if(v)place(Math.round(v[0]/pickStepMm)*pickStepMm,Math.round((height-v[1])/pickStepMm)*pickStepMm);});
    message.textContent=dimension(width)+' wide × '+dimension(height)+' high';
  }
  let press;
  function pointerDown(e){
    if(mode!=='3d'||!e.target.matches('canvas')||e.button!==0||stage.isWalking)return;
    if(!measuring&&!room)return;
    press=[e.clientX,e.clientY];
    if(measuring)e.stopImmediatePropagation();
  }
  function pointerUp(e){
    if(!press)return;
    const old=press;press=null;
    if(!e.target.matches('canvas')||Math.hypot(old[0]-e.clientX,old[1]-e.clientY)>6)return;
    if(!measuring){
      const id=stage.reviewWallAt?.(e.clientX,e.clientY);
      const f=id&&selected.faces.find(row=>row.featureId===id||row.id===id);
      if(room&&f)go('wall/'+room.id+'/'+f.id);
      return;
    }
    e.stopImmediatePropagation();
    const p=stage.raycast(e.clientX,e.clientY);if(!p)return;
    measure([p[0]*1000,-p[2]*1000],level?.id??p[1].toFixed(1));
  }
  function bindEnter(node,id,activate){
    const key=shortcutKeys(id);
    node.setAttribute('aria-keyshortcuts',key);
    shortcutHelp(node,[id]);
    node.addEventListener('keydown',e=>{
      if(!matchesPlainKey(e,key))return;
      e.preventDefault();
      activate();
      learnShortcut(id);
    });
  }
  function keyDown(e){
    const action=measuring?'measurement.cancel':walkPick?'walk.cancel':'navigation.up';
    if(!matchesPlainKey(e,shortcutKeys(action))||stage?.isWalking||toolActive()||document.fullscreenElement||
       e.target.closest?.('dialog[open], details[open], input, textarea, select, [contenteditable]'))return;
    if(!measuring&&!walkPick&&scope==='house')return;
    e.preventDefault();
    learnShortcut(action);
    if(measuring||walkPick){setTool(measuring?'measure':'walk');return;}
    const [parent]=parentLocation();
    go(parent,modes.get(parent)??(face?'3d':mode));
  }
  function floorPick(e){if(stage&&!stage.isWalking)go(e.detail.id?'level/'+e.detail.id:'house','3d');}
  function walkExit(event){
    const restored=planReturn;planReturn=null;
    if(event.detail?.wholeHouse)go('house','3d');
    else if(restored)navigate(restored,{remember:false});
    else onChange?.(new URLSearchParams(query));
  }
  host.addEventListener('pointerdown',pointerDown,true);host.addEventListener('pointerup',pointerUp,true);
  // Menus and dialogs own Escape first. Only handle events that bubble out unclaimed.
  escapeTarget.addEventListener('keydown',keyDown);host.addEventListener('turnkey:pick-level',floorPick);host.addEventListener('turnkey:walk-exit',walkExit);
  function saveSheet(key,value) {
    savedViews.set(key,value);
    host.dispatchEvent(new CustomEvent('turnkey:sheet-view'));
  }
  const activeSheets=()=>[...sheets.querySelectorAll('svg[role="img"]')];
  function readSheetView() {
    if(mode==='3d')return null;
    return {scope,mode,boxes:activeSheets().map(s=>({id:s.dataset.levelId??'wall',box:s.getAttribute('viewBox').split(/\s+/).map(Number)}))};
  }
  function applySheetView(view) {
    if(!view || view.scope!==scope || view.mode!==mode || !Array.isArray(view.boxes))return;
    for(const drawing of activeSheets()) {
      const id=drawing.dataset.levelId??'wall', b=view.boxes.find(v=>v?.id===id)?.box;
      if(!Array.isArray(b)||b.length!==4||!b.every(n=>Number.isFinite(n)&&Math.abs(n)<1e9)||b[2]<=0||b[3]<=0)continue;
      const value=b.join(' ');drawing.setAttribute('viewBox',value);
      savedViews.set(scope+'|'+(mode==='wall'?'wall':'plan/'+id),value);
    }
  }
  function sheetRaycast(x,y) {
    if (mode==='3d')return null;
    const drawing=document.elementFromPoint(x,y)?.closest('svg[role="img"]');
    if (!drawing || !sheets.contains(drawing))return null;
    const p=svgPoint(drawing,{clientX:x,clientY:y});
    if(!p)return null;
    if(mode==='wall')return [p[0]/1000,p[1]/1000,0];
    const l=levels.find(l=>l.id===drawing.dataset.levelId);
    return l?[p[0]/1000,l.elevationMm/1000,p[1]/1000]:null;
  }
  function projectSheetWorld(world) {
    if(mode==='3d'||!Array.isArray(world)||world.length!==3||!world.every(Number.isFinite))return null;
    const drawing=activeSheets().find(s=>mode==='wall'||levels.some(l=>l.id===s.dataset.levelId && Math.abs(l.elevationMm-world[1]*1000)<1));
    const matrix=drawing?.getScreenCTM();if(!matrix)return null;
    return new DOMPoint(world[0]*1000,world[mode==='wall'?1:2]*1000).matrixTransform(matrix);
  }
  // Refresh labels in the current view without interrupting an orbit or walk.
  function refreshReview() {
    ({unit, mmPerUnit, pickStepMm, input, dimension} = reviewLengths(lengthUnit ?? state.review?.lengthUnit));
    if (!room && mode === '3d') return;
    selected = resolve(query);
    ({scope,mode,room,level,face} = selected);
    query.set('scope',scope);
    render();
  }
  const ready=navigate(query,{emit:false,remember:false,walkthroughPose});
  return {controls:bar,navigate,refreshReview,readSheetView,applySheetView,sheetRaycast,projectSheetWorld,getParams:()=>new URLSearchParams(query),ready,dispose(){
    closeStill?.();disposed=true;host.removeEventListener('pointerdown',pointerDown,true);host.removeEventListener('pointerup',pointerUp,true);
    toolsObserver.disconnect();
    showHints.remove();
    escapeTarget.removeEventListener('keydown',keyDown);host.removeEventListener('turnkey:pick-level',floorPick);host.removeEventListener('turnkey:walk-exit',walkExit);
    host.removeAttribute('data-review-walk-pick');host.removeAttribute('data-review-measuring');delete host.dataset.reviewScope;delete host.dataset.reviewView;for(const e of [style,bar,sheets,dock,message,loading])e.remove();
  }};
}

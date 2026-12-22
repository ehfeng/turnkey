import {floorAnchorZ, footprint, footprintDimensions, levelToRoom} from './review-geometry.mjs';
import {learnShortcut,shortcutKeys} from './keyboard-hints.mjs';

const radians = Math.PI / 180;
const wrap = degrees => ((degrees % 360) + 360) % 360;
const heading = ([x,y], [cx,cy]) => Math.atan2(cx-x, y-cy) / radians;
const length = ([x,y], [u,v]) => Math.hypot(x-u,y-v);
const midpoint = ([x,y], [u,v]) => [(x+u)/2,(y+v)/2];
const rotate = ([x,y], a) => [x*Math.cos(a)-y*Math.sin(a), x*Math.sin(a)+y*Math.cos(a)];

// Pointer positions and pivots are room-local. The catalog offset runs from
// the saved anchor to the footprint center in the furniture's own frame.
function centerOf({item,asset,angle}) {
  const [dx,dy] = rotate(footprintDimensions(asset).offsetMm, angle*radians);
  return [item.xMm+dx,item.yMm+dy];
}

function poseAt({item,asset}, roomId, [cx,cy], yawDeg) {
  const [dx,dy] = rotate(footprintDimensions(asset).offsetMm, yawDeg*radians);
  const zMm = item?.zMm ?? floorAnchorZ(asset);
  return {roomId,xMm:cx-dx,yMm:cy-dy,zMm,yawDeg};
}

function localPoint(sheet, room, e) {
  const matrix = sheet.getScreenCTM();
  if (!matrix) return null;
  const p = new DOMPoint(e.clientX,e.clientY).matrixTransform(matrix.inverse());
  return levelToRoom(room,[p.x,-p.y]);
}

function svg(parent, tag, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg',tag);
  for (const [name,value] of Object.entries(attrs)) node.setAttribute(name,value);
  parent.append(node);
  return node;
}

function labelLines(name,width,height,context) {
  if (typeof name!=='string' || !name.trim() || width<36 || height<23) return [];
  name = name.trim();
  const fits = text => context.measureText(text).width<=width-12;
  const lines = [];
  if (height>=38 && !fits(name)) {
    const words = name.split(/\s+/);
    if (words.length>1 && fits(words[0])) {
      let line = words.shift();
      while (words.length>1 && fits(line+' '+words[0])) line+=' '+words.shift();
      lines.push(line);
      name = words.join(' ');
    }
  }
  if (!fits(name)) {
    let prefix = '';
    for (const ch of name) {
      if (!fits(prefix+ch+'…')) break;
      prefix+=ch;
    }
    if (prefix.length<2) return [];
    name = prefix.trimEnd()+'…';
  }
  return [...lines,name];
}

// Put labels alongside their plan polygons so they share the same stacking
// order and can be hidden with the original piece during a drag.
function decorate(sheet,state,scale,context) {
  const items = new Map(state.design.instances.map(i=>[i.id,i]));
  const assets = new Map(state.catalog.assets.map(a=>[a.id,a]));
  const family=getComputedStyle(sheet).getPropertyValue('--mono').trim() || 'ui-monospace, monospace';
  context.font = '12px '+family;
  for (const shape of sheet.querySelectorAll('polygon[data-instance-id]')) {
    const item = items.get(shape.dataset.instanceId);
    if (!item) continue;
    const asset = assets.get(item.assetRevision);
    const [a,b,c,d] = Array.from(shape.points,p=>[p.x,p.y]);
    let w = length(a,b)/scale, h = length(a,d)/scale;
    if (Math.min(w,h)<12) continue;
    const group = svg(sheet,'g',{'data-furniture-detail':'','pointer-events':'none','aria-hidden':'true'});
    shape.after(group);
    const [cx,cy] = midpoint(a,c), [fx,fy] = midpoint(c,d);
    const front = Math.atan2(fy-cy,fx-cx)/radians;
    svg(group,'path',{d:'M7 0 L-1 -4 L-1 4 Z',fill:'#695536',stroke:'white','stroke-width':1,
      transform:`translate(${fx} ${fy}) rotate(${front}) scale(${scale})`});

    // Keep the name upright along the nearest horizontal axis. Narrow
    // benches get their long axis when the short side cannot hold a name.
    let angle = wrap(front+180)%180-90;
    if ((Math.abs(angle)>45 && h>=48) || (w<48 && h>w*1.5)) {
      [w,h] = [h,w];
      angle += angle>=0 ? -90 : 90;
    }
    const lines = labelLines(item.name || asset?.name || asset?.label,w,h,context);
    lines.forEach((line,i)=>{
      svg(group,'text',{y:(i-(lines.length-1)/2)*14,fill:'var(--espresso, #231F1B)','text-anchor':'middle',
        'dominant-baseline':'central','font-size':12,'font-family':family,'font-weight':400,
        transform:`translate(${cx} ${cy}) rotate(${angle}) scale(${scale})`}).textContent=line;
    });
  }
}

const turnCursor = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='28' height='28' fill='none' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath id='a' stroke='white' stroke-width='5' d='M4 17a10 10 0 0 1 20 0M1 13l3 5 5-4m10 0 5 4 3-5'/%3E%3Cpath stroke='%23231F1B' stroke-width='2' d='M4 17a10 10 0 0 1 20 0M1 13l3 5 5-4m10 0 5 4 3-5'/%3E%3C/svg%3E") 14 7, crosshair`;

// Only pointer-up (or a keyboard nudge) calls commit. The temporary overlay
// never replaces state.design, so an observer reads the last completed edit.
export function mountFurnitureGestures({host,state,room,currentItem,visible,enabled,select,commit,status,ownsKey,showHints,onCancel}) {
  let armed, drag, hover, layer, sheet, blockedClick, origin, labelScale, context;
  const style = document.createElement('style');
  style.textContent = `
    [data-furniture-plan] [data-instance-id] { cursor:grab }
    [data-furniture-plan] [data-instance-id]:hover { fill:var(--linen, #D6CCBC); stroke:var(--terracotta, #B34420) }
    [data-furniture-origin] { opacity:.24 }
    [data-furniture-origin] + [data-furniture-detail] { display:none }
    [data-furniture-plan] [data-rotate-corner] { cursor:${turnCursor} }
    [data-review-placing] .tk-review-sheets svg[data-level-id],
    [data-review-placing] .tk-review-sheets svg[data-level-id] * { cursor:crosshair }
    [data-furniture-drag=move] .tk-review-sheets svg[data-level-id] { cursor:grabbing }
    [data-furniture-drag=rotate] .tk-review-sheets svg[data-level-id] { cursor:${turnCursor} }
  `;
  host.append(style);
  const assetFor = item => state.catalog.assets.find(a=>a.id===item.assetRevision);
  const canMove = (asset,item) => footprintDimensions(asset) && asset.placementEnvelope?.support!=='wall' && !item?.wallMount;
  const size = new ResizeObserver(()=>{
    const matrix=sheet?.getScreenCTM();
    if(matrix && labelScale!==1/Math.hypot(matrix.a,matrix.b))draw();
  });
  const editing = () => visible() && room() && !host.hasAttribute('data-review-measuring') &&
    !host.hasAttribute('data-review-walk-pick');

  function refresh() {
    const next = editing() && host.querySelector('.tk-review-sheets svg[data-level-id]');
    if (next !== sheet) {
      clearLabels();
      size.disconnect();
      sheet = next || null;
      if (sheet) size.observe(sheet);
    }
    host.toggleAttribute('data-furniture-plan',Boolean(sheet));
    const item = sheet && currentItem();
    showHints(item && item.roomId===room().id && canMove(assetFor(item),item) ? 'selection' : null);
    draw();
  }

  function clearLabels() {
    sheet?.querySelectorAll('[data-furniture-detail]').forEach(node=>node.remove());
    labelScale = undefined;
  }

  function draw() {
    layer?.remove();
    if (!sheet || !editing()) return;
    const matrix = sheet.getScreenCTM();
    if (!matrix) return;
    const scale = 1 / Math.hypot(matrix.a,matrix.b); // millimeters per CSS pixel
    if (scale!==labelScale) {
      clearLabels();
      context ??= document.createElement('canvas').getContext('2d');
      if (context) decorate(sheet,state,scale,context);
      labelScale = scale;
    }
    const preview = drag?.pose ?? hover;
    origin?.toggleAttribute('data-furniture-origin',Boolean(preview));
    const item = preview ? {...preview,assetRevision:(drag?.next ?? armed).asset.id} : currentItem();
    if (!item || item.roomId!==room().id || (armed && !preview)) return;
    const poly = footprint(state,room(),item);
    if (!poly) return;
    const points = poly.map(([x,y])=>[x,-y]);
    const [cx,cy] = midpoint(points[0],points[2]);
    const [fx,fy] = midpoint(points[2],points[3]); // local +Y faces forward
    const front = Math.atan2(fy-cy,fx-cx)/radians;
    layer = svg(sheet,'g',{'pointer-events':'none'});
    svg(layer,'polygon',{points:points.join(' '),fill:preview?'#B3442033':'none',
      stroke:'var(--terracotta, #B34420)','stroke-width':2*scale,
      [preview?'data-furniture-ghost':'data-furniture-selection']:''});
    svg(layer,'path',{d:'M10 0 L-2 -6 L-2 6 Z',fill:'var(--terracotta, #B34420)',stroke:'white','stroke-width':1.2,
      transform:`translate(${fx} ${fy}) rotate(${front}) scale(${scale})`});
    if (!preview) {
      if (!canMove(assetFor(item),item)) return;
      const radius = Math.min(12*scale,length(points[0],points[1])/3,length(points[0],points[3])/3);
      points.forEach(([x,y],i)=>{
        svg(layer,'circle',{cx:x,cy:y,r:Math.min(radius,5*scale),fill:'white',stroke:'var(--terracotta, #B34420)','stroke-width':2*scale});
        svg(layer,'circle',{cx:x,cy:y,r:radius,fill:'transparent','pointer-events':'all','data-rotate-corner':i});
      });
      return;
    }
    svg(layer,'circle',{cx,cy,r:4*scale,fill:'var(--terracotta, #B34420)',stroke:'white','stroke-width':1.5*scale});
    const text = drag ? Number(item.yawDeg.toFixed(1))+'°' : 'Hold + drag to aim';
    const width = drag ? 62 : 140;
    const box = sheet.getBoundingClientRect(), center = new DOMPoint(cx,cy).matrixTransform(matrix);
    const x = Math.max(box.left+width/2,Math.min(center.x,box.right-width/2));
    const above = Math.min(...points.map(p=>p[1]))-21*scale;
    const y = center.y+(above-cy)/scale<box.top+14 ? cy+26*scale : above;
    const hint = svg(layer,'g',{transform:`translate(${cx+(x-center.x)*scale} ${y}) scale(${scale})`});
    svg(hint,'rect',{x:-width/2,y:-13,width,height:26,rx:6,fill:'var(--espresso, #231F1B)'});
    svg(hint,'text',{y:4,fill:'var(--parchment, #F3EDE1)','text-anchor':'middle','font-size':13,
      'font-family':drag?'var(--mono, ui-monospace, monospace)':'var(--sans, system-ui, sans-serif)'}).textContent=text;
  }

  function cancel() {
    const pointer = drag?.id;
    origin?.removeAttribute('data-furniture-origin');
    origin = null;
    drag = armed = hover = null;
    if (pointer!=null && sheet?.hasPointerCapture(pointer)) sheet.releasePointerCapture(pointer);
    layer?.remove();
    clearLabels();
    host.removeAttribute('data-review-placing');
    delete host.dataset.furnitureDrag;
    host.removeAttribute('data-furniture-plan');
    size.disconnect();
    sheet = null;
    showHints(null);
  }

  function abandon() {
    cancel();
    refresh();
    status.textContent = 'Placement cancelled.';
    onCancel?.();
  }

  function startPreview(next) {
    if (next.mode==='move') {
      origin = [...sheet.querySelectorAll('[data-instance-id]')].find(n=>n.dataset.instanceId===next.item.id);
    }
  }

  function begin(next) {
    cancel();
    refresh();
    if (!sheet) throw Error('Open a measured room plan to place furniture.');
    if (!footprintDimensions(next.asset)) throw Error('Add a measured width and depth to this product.');
    armed = next;
    startPreview(next);
    host.dataset.reviewPlacing = 'true';
    draw();
    status.textContent = 'Click to place or drag to aim the front.';
    showHints('place');
  }

  function consume(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function down(e) {
    if (drag || e.button!==0 || !e.isPrimary || !sheet?.contains(e.target) || !enabled()) return;
    blockedClick = null;
    const start = localPoint(sheet,room(),e);
    if (!start) return;
    const corner = e.target.hasAttribute('data-rotate-corner');
    let next = armed;
    if (!next) {
      const item = corner ? currentItem() : state.design.instances.find(i=>i.id===e.target.dataset.instanceId);
      if (!item || item.roomId!==room().id) return;
      next = {mode:'move',item,asset:assetFor(item),angle:item.yawDeg};
    }
    consume(e);
    blockedClick = sheet;
    // preventDefault keeps a previously used select focused unless focus moves
    // explicitly. Give arrows and Escape to the plan after a direct grab.
    sheet.setAttribute('tabindex','-1');
    sheet.focus({preventScroll:true});
    if (!armed) {
      select(next.item.id);
      if (!canMove(next.asset,next.item)) {
        showHints(null);
        status.textContent = 'Use Move to choose a new wall face.';
        draw();
        return;
      }
      startPreview(next);
    }
    const mode = armed?'place':corner?'rotate':'move';
    const center = armed ? start : centerOf(next);
    drag = {id:e.pointerId,next,start,center,mode,x:e.clientX,y:e.clientY};
    sheet.setPointerCapture(e.pointerId);
    host.dataset.furnitureDrag = mode;
    showHints(mode);
    update(e);
    draw();
  }

  function update(e) {
    const p = localPoint(sheet,room(),e);
    if (!p) return;
    if (!drag) {
      hover = poseAt(armed,room().id,p,armed.angle);
      return;
    }
    const {next,center,start,mode,x,y} = drag;
    const distance = Math.hypot(e.clientX-x,e.clientY-y);
    if (mode!=='place' && distance<2) { drag.pose=null; return; }
    if (mode==='move') {
      drag.pose = poseAt(next,room().id,[center[0]+p[0]-start[0],center[1]+p[1]-start[1]],next.angle);
      return;
    }
    let yaw = next.angle;
    drag.snapped = false;
    if (mode==='rotate' || distance>=6) {
      yaw = heading(p,center);
      if (mode==='rotate') yaw += next.angle-heading(start,center);
      drag.snapped = e.shiftKey;
      yaw = wrap(drag.snapped ? Math.round(yaw/15)*15 : yaw);
    }
    drag.pose = poseAt(next,room().id,center,yaw);
  }

  function move(e) {
    if (!drag && (!armed || !sheet?.contains(e.target) || !enabled())) return;
    if (drag && drag.id!==e.pointerId) return;
    consume(e);
    update(e);
    draw();
  }

  function up(e) {
    if (!drag || e.pointerId!==drag.id) return;
    consume(e);
    if (!enabled() || !sheet.contains(document.elementFromPoint(e.clientX,e.clientY))) return abandon();
    update(e);
    const {next,pose,snapped} = drag;
    cancel();
    refresh();
    if (pose) commit(next,pose,snapped ? 'furniture.snap' : undefined);
    else {
      status.textContent = 'Drag to move or grab a corner to rotate.';
      onCancel?.();
    }
  }

  function wheel(e) {
    if (!sheet?.contains(e.target) || !(armed || drag)) return;
    consume(e);
    if (!armed || drag) return;
    armed.angle = wrap(armed.angle + (e.deltaY>=0 ? 15 : -15));
    update(e);
    draw();
  }

  function key(e) {
    if (!sheet || e.ctrlKey || e.metaKey || !ownsKey(e)) return;
    if (e.key===shortcutKeys('furniture.cancel') && !e.repeat && (armed || drag)) {
      consume(e);
      learnShortcut('furniture.cancel');
      abandon();
      return;
    }
    if (drag || armed || !enabled()) return;
    const item = currentItem();
    if (!item || item.roomId!==room().id) return;
    const asset = assetFor(item);
    if (!canMove(asset,item)) return;
    const step = e.shiftKey ? 25.4/8 : 25.4;
    const delta = {ArrowUp:[0,step],ArrowDown:[0,-step],ArrowLeft:[-step,0],ArrowRight:[step,0]}[e.key];
    if (!delta && e.key.toLowerCase()!=='r') return;
    consume(e);
    const next = {mode:'move',item,asset,angle:item.yawDeg};
    if (delta) {
      const [dx,dy] = rotate(delta,-(room().yawDeg??0)*radians);
      commit(next,{xMm:item.xMm+dx,yMm:item.yMm+dy},e.shiftKey?'furniture.fine':'furniture.nudge');
    } else {
      commit(next,poseAt(next,item.roomId,centerOf(next),wrap(item.yawDeg+(e.shiftKey?-15:15))),
        e.shiftKey?'furniture.reverse':'furniture.rotate');
    }
  }

  const ctrl = new AbortController();
  // Refit labels if the plan was first measured with a fallback typeface.
  document.fonts?.addEventListener('loadingdone',()=>{
    if (labelScale===undefined) return;
    clearLabels();
    draw();
  },{signal:ctrl.signal});
  const options = {signal:ctrl.signal,capture:true,passive:false};
  for (const [type,listener] of Object.entries({
    pointerdown:down,pointermove:move,pointerup:up,wheel,
    pointerout(e) { if (hover && !drag && !sheet.contains(e.relatedTarget)) { hover=null; draw(); } },
    pointercancel(e) { if (drag?.id===e.pointerId) abandon(); },
    lostpointercapture(e) { if (drag?.id===e.pointerId) abandon(); },
    click(e) { if (blockedClick?.contains(e.target)) { blockedClick=null; consume(e); } },
    'turnkey:sheet-view':draw,
    'turnkey:plan-render'() { cancel(); refresh(); },
  })) host.addEventListener(type,listener,options);
  window.addEventListener('keydown',key,options);
  window.addEventListener('blur',()=>{if (drag) abandon();},{signal:ctrl.signal});
  return {begin,cancel,refresh,get pending(){return Boolean(armed || drag);},
    dispose(){ctrl.abort();cancel();style.remove();}};
}

import {roomToLevel} from '../shared/project-model.mjs';
import {footprintDimensions} from './review-geometry.mjs';

const ink = '#231F1B';
const slate = '#5C554C';
const paper = '#fcfaf5';
const added = '#087657';
const removed = '#b34236';
const accent = '#B34420';
const editingInk = '#205fa7';
const tau = Math.PI * 2;
const radians = Math.PI / 180;
const finitePoint = point => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite);

function centroid(points) {
  const total = points.reduce(([x,y],[px,py])=>[x+px,y+py], [0,0]);
  return total.map(value=>value/points.length);
}

function openingPoints(row, wall) {
  const [x,y] = wall.startMm;
  const dx=wall.endMm[0]-x, dy=wall.endMm[1]-y;
  const length=Math.hypot(dx,dy);
  if (!length) return null;
  const at=offset=>[x+offset*dx/length,y+offset*dy/length];
  return [at(row.offsetMm),at(row.offsetMm+row.widthMm)];
}

function furniturePoints(row, room, asset) {
  const size=footprintDimensions(asset);
  if (!size) return null;
  const x=size.widthMm/2, y=size.depthMm/2;
  const [ox,oy]=size.offsetMm;
  const angle = (row.yawDeg ?? 0)*radians;
  const cos=Math.cos(angle), sin=Math.sin(angle);
  const points=[[-x+ox,-y+oy],[x+ox,-y+oy],[x+ox,y+oy],[-x+ox,y+oy]].map(([px,py])=>
    roomToLevel(room,row.xMm+px*cos-py*sin,row.yMm+px*sin+py*cos));
  const heading=[roomToLevel(room,row.xMm,row.yMm),
    roomToLevel(room,row.xMm+Math.max(x*.72,50)*cos,row.yMm+Math.max(x*.72,50)*sin)];
  return {points,heading,name:asset.name || asset.label || ''};
}

export function wallsOnLevel(model, levelId) {
  const rooms=new Set((model.rooms ?? []).filter(row=>row.levelId===levelId).map(row=>row.id));
  return (model.walls ?? []).filter(row=>row.levelId===levelId || row.levelId==null && row.roomIds.some(id=>rooms.has(id)));
}

export function floorGeometry(state, levelId, draft) {
  const {model={},design={},catalog={}} = state ?? {};
  const rooms = new Map((model.rooms ?? []).filter(row=>row.levelId===levelId).map(row=>[row.id,row]));
  const walls = new Map(wallsOnLevel(model,levelId).map(row=>[row.id,row]));
  const assets = new Map((catalog.assets ?? []).map(row=>[row.id,row]));
  const shapes = [];
  function append(group,row,points,extra={}) {
    if (!points?.length || !points.every(finitePoint)) return;
    shapes.push({group,id:row.id,points,center:centroid(points),...extra});
  }
  // Render the form's unsaved geometry with the same coordinate transforms
  // as a saved object, without changing the floor or its viewport.
  const rows=(group,all)=>!draft ? all : draft.group===group ? [draft.next] : [];
  for (const room of rows('rooms',rooms.values())) append('rooms',room,room.polygonMm,{name:room.name});
  for (const wall of rows('walls',walls.values())) append('walls',wall,[wall.startMm,wall.endMm],{thickness:wall.thicknessMm,name:wall.name});
  for (const row of rows('openings',model.openings ?? [])) {
    const wall = walls.get(row.wallId);
    if (!wall) continue;
    const points = openingPoints(row,wall);
    if (points) append('openings',row,points,{kind:row.kind,thickness:wall.thicknessMm});
  }
  for (const row of rows('instances',design.instances ?? [])) {
    const room=rooms.get(row.roomId);
    if (!room) continue;
    const part=furniturePoints(row,room,assets.get(row.assetRevision));
    if (part) append('instances',row,part.points,{heading:part.heading,name:part.name});
  }
  return shapes;
}

function frameFor(shapes, width, height, changes, fit, focus) {
  const allPoints = shapes.flatMap(shape=>shape.points);
  const detail=focus ? shapes.filter(shape=>shape.group===focus.group && shape.id===focus.objectId) : [];
  const changed=shapes.filter(shape=>changes.has(shape.group+'\0'+shape.id));
  let context=detail.length ? detail : fit==='changes' ? changed : [];
  if (!detail.length && context.length) {
    const rooms=new Set([...changes.values()].flatMap(change=>change.roomIds??(change.roomId?[change.roomId]:[])));
    if (rooms.size===1) context=[...context,...shapes.filter(shape=>shape.group==='rooms' && rooms.has(shape.id))];
  }
  const fitting=context.length ? context.flatMap(shape=>shape.points) : allPoints;
  let minX=Infinity, maxX=-Infinity, minY=Infinity, maxY=-Infinity;
  for (const [x,y] of fitting) {
    minX=Math.min(minX,x);
    maxX=Math.max(maxX,x);
    minY=Math.min(minY,y);
    maxY=Math.max(maxY,y);
  }
  if (!fitting.length) [minX,minY,maxX,maxY]=[0,0,5000,5000];
  const cx=(maxX+minX)/2, cy=(maxY+minY)/2;
  const margin = Math.min(58,width*.16,height*.2);
  const space=context.length?(detail.length?1600:2200):0;
  const scale = Math.min((width-margin*2)/Math.max(1000,maxX-minX+space),(height-margin*2)/Math.max(1000,maxY-minY+space));
  const project = ([x,y])=>[width/2+(x-cx)*scale,height/2-(y-cy)*scale];
  const unproject = ([x,y])=>[cx+(x-width/2)/scale,cy-(y-height/2)/scale];
  return {scale,project,unproject};
}

function trace(ctx, project, points, closed = false) {
  const [head,...tail]=points;
  ctx.beginPath();
  ctx.moveTo(...project(head));
  for (const point of tail) ctx.lineTo(...project(point));
  if (closed) ctx.closePath();
}

function lineWidth(shape, scale) {
  if (shape.group === 'walls') return Math.max(2,Math.min(20,(shape.thickness ?? 100)*scale));
  if (shape.group === 'openings') return Math.max(4,Math.min(22,(shape.thickness ?? 100)*scale+2));
  return 1.4;
}

// A door overlays its wall and furniture overlays room polygons. Test the
// topmost path first. Coordinates and hit tolerances are both CSS pixels.
function hitTestFor(ctx, frame, shapes) {
  const paths=shapes.slice().reverse().map(shape=>{
    const path=new Path2D();
    path.moveTo(...frame.project(shape.points[0]));
    for (const point of shape.points.slice(1)) path.lineTo(...frame.project(point));
    if (shape.points.length>2) path.closePath();
    return {path,shape};
  });
  return ([x,y],group)=>{
    ctx.save();
    ctx.resetTransform();
    const hit=paths.find(({path,shape})=>{
      if (group && shape.group!==group) return false;
      if (shape.points.length>2 && ctx.isPointInPath(path,x,y)) return true;
      if (shape.group==='rooms') return false;
      ctx.lineWidth=Math.max(12,lineWidth(shape,frame.scale)+6);
      return ctx.isPointInStroke(path,x,y);
    });
    ctx.restore();
    return hit?.shape;
  };
}

function paintShape(ctx, frame, shape, style) {
  const polygon = ['rooms','instances'].includes(shape.group);
  const neutral = {
    rooms:['#d0cbbd','#f4f0e6'],
    walls:['#57605b',null],
    openings:[shape.kind==='window'?'#348098':'#9a7144',null],
    instances:['#847057','#e9d6b9'],
  }[shape.group];
  const colors = {
    base:neutral,
    old:[removed,'#fae0dc'],
    new:[added,'#a9dfca'],
    editing:[editingInk,'#84bafd42'],
  }[style];
  ctx.save();
  ctx.strokeStyle=colors[0];
  ctx.lineWidth=lineWidth(shape,frame.scale);
  ctx.lineJoin='round';
  ctx.lineCap=style==='old'?'round':'butt';
  if (style==='old') ctx.setLineDash([5,4]);
  if (style==='editing' && !polygon) {
    // Leave any doorway or window visible inside the selected wall.
    const [[x,y],[u,v]]=shape.points.map(frame.project);
    const angle=Math.atan2(v-y,u-x);
    const radius=ctx.lineWidth/2+1;
    const dx=radius*Math.sin(angle),dy=radius*Math.cos(angle);
    trace(ctx,p=>p,[[x-dx,y+dy],[u-dx,v+dy],[u+dx,v-dy],[x+dx,y-dy]],true);
  } else trace(ctx,frame.project,shape.points,polygon);
  if (style==='editing') ctx.lineWidth=2.5;
  if (polygon || style==='editing') {
    ctx.fillStyle=colors[1];
    const opacity=ctx.globalAlpha;
    if (style==='old') ctx.globalAlpha*=.55;
    ctx.fill();
    ctx.globalAlpha=opacity;
  }
  ctx.stroke();
  if (style==='editing' && !polygon) {
    ctx.fillStyle=paper;
    ctx.lineWidth=2;
    for (const point of shape.points) {
      ctx.beginPath();
      ctx.arc(...frame.project(point),4,0,tau);
      ctx.fill();
      ctx.stroke();
    }
  }
  if (shape.heading) {
    ctx.setLineDash([]);
    ctx.lineWidth=1;
    trace(ctx,frame.project,shape.heading);
    ctx.stroke();
  }
  ctx.restore();
}

function grid(ctx, frame, width, height) {
  const nominal=frame.scale >= .07 ? 250 : frame.scale >= .024 ? 500 : 1000;
  const step=Math.max(nominal,nominal*Math.ceil(15/(nominal*frame.scale)));
  const [left,top]=frame.unproject([0,0]);
  const [right,bottom]=frame.unproject([width,height]);
  const startX = Math.floor(left/step)*step, startY=Math.floor(bottom/step)*step;
  const stroke = (from,to)=>{trace(ctx,frame.project,[from,to]);ctx.stroke();};
  ctx.lineWidth=1;
  ctx.strokeStyle='#D6CCBC';
  for (let x=startX; x<right; x+=step) stroke([x,bottom],[x,top]);
  for (let y=startY; y<top; y+=step) stroke([left,y],[right,y]);
}

// Canvas font shorthands cannot resolve CSS variables directly.
export function drawingFonts(canvas) {
  const style=getComputedStyle(canvas);
  return {
    label:'11px '+(style.getPropertyValue('--mono').trim() || 'ui-monospace, monospace'),
    message:'13px '+(style.getPropertyValue('--sans').trim() || 'system-ui, sans-serif'),
  };
}

function scaleBar(ctx, frame, width, height) {
  const candidates=[500,1000,2000,5000,10000];
  const unit=candidates.find(length=>length*frame.scale>=38) ?? 10000;
  const length=unit*frame.scale;
  const left=width-19-length, y=height-17;
  ctx.strokeStyle=slate;
  ctx.lineWidth=1;
  ctx.beginPath();
  ctx.moveTo(left,y-4);
  ctx.lineTo(left,y);
  ctx.lineTo(left+length,y);
  ctx.lineTo(left+length,y-4);
  ctx.stroke();
  ctx.fillStyle=slate;
  ctx.textAlign='center';
  ctx.fillText(unit/1000+' m',left+length/2,y-6);
}

export function arrow(ctx, from, to) {
  const length=Math.hypot(to[0]-from[0],to[1]-from[1]);
  if (length < 9) return;
  const angle=Math.atan2(to[1]-from[1],to[0]-from[0]);
  ctx.save();
  ctx.strokeStyle=accent;
  ctx.lineWidth=1.8;
  ctx.lineCap='round';
  ctx.beginPath();
  ctx.moveTo(...from);
  ctx.lineTo(...to);
  ctx.moveTo(to[0]-8*Math.cos(angle-.53),to[1]-8*Math.sin(angle-.53));
  ctx.lineTo(...to);
  ctx.lineTo(to[0]-8*Math.cos(angle+.53),to[1]-8*Math.sin(angle+.53));
  ctx.stroke();
  ctx.restore();
}

export function paintTag(ctx, point, label, tone, selected, width, height) {
  const size = Math.max(21,ctx.measureText(label).width+12);
  const x = Math.max(size/2+4,Math.min(width-size/2-4,point[0]));
  const y = Math.max(15,Math.min(height-35,point[1]-17));
  ctx.beginPath();
  ctx.roundRect(x-size/2,y-10,size,20,7);
  ctx.fillStyle=selected?ink:paper;
  ctx.fill();
  ctx.lineWidth=1.2;
  ctx.strokeStyle=selected?ink:tone;
  ctx.stroke();
  ctx.fillStyle=selected?'#fff':tone;
  ctx.textAlign='center';
  ctx.textBaseline='middle';
  ctx.fillText(label,x,y+0.2);
  return [x,y];
}

export function drawRequestPlan(canvas, {
  base,state,levelId,changes=[],changeNumbers,selectedId,mode='overlay',pick,fit='floor',focusedChange,editing,
}) {
  const bounds=canvas.getBoundingClientRect();
  const width=Math.max(1,bounds.width), height=Math.max(1,bounds.height);
  const density=Math.min(globalThis.devicePixelRatio ?? 1,2);
  canvas.width=Math.ceil(width*density);
  canvas.height=Math.ceil(height*density);
  const ctx=canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(density,density);
  ctx.fillStyle=paper;
  ctx.fillRect(0,0,width,height);
  const before=floorGeometry(base,levelId), after=floorGeometry(state,levelId);
  const changed=new Map(changes.map(change=>[change.group+'\0'+change.objectId,change]));
  const frame=frameFor([...before,...after],width,height,changed,mode==='changes'?'changes':fit,focusedChange);
  const byKey=shapes=>new Map(shapes.map(shape=>[shape.group+'\0'+shape.id,shape]));
  const beforeShapes=byKey(before), afterShapes=byKey(after);
  const main = mode==='before' ? before : after;
  grid(ctx,frame,width,height);
  if (mode!=='changes') for (const shape of main) paintShape(ctx,frame,shape,'base');
  const marks = [];
  for (const [key,change] of changed) {
    const old=beforeShapes.get(key), next=afterShapes.get(key);
    if (mode==='before' && old) paintShape(ctx,frame,old,'old');
    if (mode==='after' && next) paintShape(ctx,frame,next,'new');
    if (mode==='overlay' || mode==='changes') {
      if (old) paintShape(ctx,frame,old,'old');
      if (next) paintShape(ctx,frame,next,'new');
      if (old && next) arrow(ctx,frame.project(old.center),frame.project(next.center));
    }
    const anchor=mode==='before'?old:mode==='after'?next:next??old;
    if (anchor) marks.push({change,anchor});
  }
  let displayed=mode==='changes'?after.filter(shape=>changed.has(shape.group+'\0'+shape.id)):after;
  if (editing) {
    const original=displayed.find(shape=>shape.group===editing.group && shape.id===editing.target);
    const outline=editing.next && mode!=='changes' ? floorGeometry(state,levelId,editing)[0] : original;
    if (outline) {
      paintShape(ctx,frame,outline,'editing');
      if (original!==outline) {
        if (original) arrow(ctx,frame.project(original.center),frame.project(outline.center));
        const draft={...outline,id:editing.target};
        displayed=draft.group==='rooms'?[draft,...displayed]:[...displayed,draft];
      }
    }
  }
  const fonts=drawingFonts(canvas);
  ctx.font=fonts.label;
  const tags=[];
  for (const {change,anchor} of marks) {
    const tone=mode==='before'||change.kind==='removed'?removed:added;
    const index=changeNumbers?.get(change.id)??changes.indexOf(change)+1;
    const point=frame.project(anchor.center);
    const spare=[point,[point[0]+20,point[1]-10],[point[0]-20,point[1]-10],[point[0],point[1]+24]];
    const label=spare.find(([x,y])=>tags.every(tag=>Math.hypot(x-tag.point[0],y-17-tag.point[1])>21))??point;
    tags.push({id:change.id,shape:anchor,point:paintTag(ctx,label,String(index),tone,change.id===selectedId,width,height)});
  }
  if (mode!=='changes') roomLabels(ctx, main, frame, tags, width, height);
  scaleBar(ctx,frame,width,height);
  if (!main.length && !marks.length) {
    ctx.fillStyle=slate;
    ctx.font=fonts.message;
    ctx.textAlign='center';
    ctx.fillText('No measured geometry on this level',width/2,height/2);
  }
  if (pick) {
    const [x,y]=frame.project(pick);
    ctx.fillStyle=editingInk;
    ctx.strokeStyle=paper;
    ctx.lineWidth=2.5;
    ctx.beginPath();
    ctx.arc(x,y,7,0,tau);
    ctx.fill();
    ctx.stroke();
  }
  return {unproject:frame.unproject,tags,hitTest:editing?hitTestFor(ctx,frame,displayed):null};
}

function roomLabels(ctx, shapes, frame, tags, width, height) {
  ctx.fillStyle=slate;
  ctx.textAlign='center';
  ctx.textBaseline='middle';
  const taken=tags.map(({point:[x,y]})=>[x-13,y-11,x+13,y+11]);
  for (const room of shapes.filter(shape=>shape.group==='rooms' && shape.name)) {
    const [x,y]=frame.project(room.center);
    const w=ctx.measureText(room.name).width;
    const points=room.points.map(frame.project);
    const left=Math.min(...points.map(point=>point[0])),right=Math.max(...points.map(point=>point[0]));
    const top=Math.min(...points.map(point=>point[1])),bottom=Math.max(...points.map(point=>point[1]));
    for (const line of [y-10,y+7,y+23]) {
      const rect=[x-w/2-5,line-7,x+w/2+5,line+7];
      if (rect[0]<Math.max(left,5) || rect[2]>Math.min(right,width-5) || rect[1]<Math.max(top+1,5) ||
        rect[3]>Math.min(bottom-1,height-28) || taken.some(([a,b,c,d])=>rect[0]<c && rect[2]>a && rect[1]<d && rect[3]>b)) continue;
      taken.push(rect);
      ctx.fillText(room.name,x,line);
      break;
    }
  }
}

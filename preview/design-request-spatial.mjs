import {wallSolids} from '../shared/placement-geometry.mjs';
import {arrow, drawingFonts, floorGeometry, paintTag} from './design-request-plan.mjs';
import {learnShortcut} from './keyboard-hints.mjs';

const clamp = (value,low,high) => Math.min(high,Math.max(low,value));
const midpoint = (a,b) => a.map((n,i) => (n+b[i])/2);
const key = (group,id) => group+'\0'+id;
const colors = {
  rooms:['#f7f2e6','#d8d2c4','#bfb8a8','#cbc4b5'],
  walls:['#fefdf7','#dedbd0','#c2c3ba','#93988d'],
  instances:['#f8dfb5','#e0c49a','#c6a478','#a48b69'],
  door:['#f5e1c8','#dcc1a3','#bea187','#987451'],
  window:['#e4f5f6','#bbdce0','#97bfc6','#638e97'],
  new:['#b5eed6','#7dcbae','#44aa84','#076346'],
  old:['#ffdfd6','#f8baac','#f09e8b','#b34236'],
};

// A prism uses its actual plan footprint and relative height above the level.
// Keep millimetres through projection so the camera matches across revisions.
function strip([start,end],thickness,from=0,to) {
  const x=end[0]-start[0], y=end[1]-start[1], span=Math.hypot(x,y);
  const p=(along,sign) => [
    start[0]+(x*along-y*sign*thickness/2)/span,
    start[1]+(y*along+x*sign*thickness/2)/span,
  ];
  return [p(from,-1),p(to??span,-1),p(to??span,1),p(from,1)];
}

function volumes(state,levelId,changes) {
  const records=new Map();
  for (const group of ['walls','openings','instances']) {
    for (const row of (group==='instances'?state.design.instances:state.model[group])) records.set(key(group,row.id),row);
  }
  const assets=new Map(state.catalog.assets.map(row=>[row.id,row]));
  const openings=Map.groupBy(state.model.openings,row=>row.wallId);
  const parts=[];
  for (const shape of floorGeometry(state,levelId)) {
    const {points,group,id}=shape;
    const ref=key(group,id), row=records.get(ref);
    const change=changes.get(ref);
    const add=(footprint,bottom,top,style=group,cut=false) => {
      if (top<=bottom || !footprint.every(p=>p.every(Number.isFinite))) return;
      parts.push({footprint,bottom,top,style,change,cut});
    };
    if (group==='rooms') {
      add(points,-120,0);
    } else if (group==='walls') {
      const cuts=openings.get(id)??[];
      const cut=!change && cuts.every(o=>!changes.has(key('openings',o.id)));
      for (const segment of wallSolids(row,cuts)) {
        add(strip(points,row.thicknessMm,segment.start,segment.end),segment.bottom,segment.top,group,cut);
      }
    } else if (group==='openings') {
      const split=row.doorType==='inline-sliding' || row.kind==='window';
      const sections=split ? [[points[0],shape.center],[shape.center,points[1]]] : [points];
      for (const section of sections) add(strip(section,Math.min(shape.thickness,42)),row.sillMm,row.sillMm+row.heightMm,row.kind,!change);
    } else {
      const asset=assets.get(row.assetRevision);
      const box=asset.placementEnvelope;
      const bottom=row.zMm+(box?.minMm[2]??0);
      const top=box ? row.zMm+box.maxMm[2] : bottom+(asset.heightMm??1);
      add(points,bottom,top);
    }
  }
  return parts;
}

function bounds(points) {
  const min=[Infinity,Infinity,Infinity], max=[-Infinity,-Infinity,-Infinity];
  for (const p of points) {
    for (let i=0;i<3;i++) {
      min[i]=Math.min(min[i],p[i]);
      max[i]=Math.max(max[i],p[i]);
    }
  }
  return {center:midpoint(min,max),width:max[0]-min[0],height:max[1]-min[1]};
}

function corners(parts) {
  return parts.flatMap(({footprint,bottom,top})=>footprint.flatMap(point=>[[...point,bottom],[...point,top]]));
}

function cameraFrame(camera,points,width,height,defaultAngle) {
  const azimuth=camera.azimuth??defaultAngle;
  const elevation=camera.elevation??.76;
  const cos=Math.cos(azimuth),sin=Math.sin(azimuth);
  const tilt=Math.sin(elevation),rise=Math.cos(elevation);
  const transform=([x,y,z])=>[x*cos-y*sin,-(x*sin+y*cos)*tilt-z*rise,z*tilt-(x*sin+y*cos)*rise];
  const size=bounds(points.map(transform));
  const margin=Math.min(50,width*.14,height*.16);
  const scale=(camera.zoom??1)*Math.min((width-2*margin)/Math.max(size.width,700),(height-2*margin)/Math.max(size.height,700));
  const project=point=>{
    const [x,y,depth]=transform(point);
    return [width/2+scale*(x-size.center[0]),height/2+scale*(y-size.center[1]),depth];
  };
  return {azimuth,elevation,project};
}

function polygon(ctx,points,fill,stroke) {
  ctx.beginPath();
  ctx.moveTo(points[0][0],points[0][1]);
  for (const [x,y] of points.slice(1)) ctx.lineTo(x,y);
  ctx.closePath();
  ctx.fillStyle=fill;
  ctx.fill();
  ctx.strokeStyle=stroke;
  ctx.stroke();
}

function paintLayer(ctx,parts,project,tint,ghost=false) {
  const faces=[];
  for (const part of parts) {
    const {footprint,style,bottom}=part;
    const top=part.cut ? Math.min(part.top,900) : part.top;
    if (top<=bottom) continue;
    const high=footprint.map(point=>project([...point,top]));
    const low=footprint.map(point=>project([...point,bottom]));
    const palette=colors[tint??style];
    // The two projected edges of a visible side run left to right at the
    // front of a counter-clockwise footprint. Room winding can vary.
    const winding=footprint.reduce((sum,[x,y],i)=>{
      const next=footprint[(i+1)%footprint.length];
      return sum+x*next[1]-y*next[0];
    },0);
    const offset=style==='rooms'?-Infinity:0;
    for (let i=0;i<high.length;i++) {
      const j=(i+1)%high.length;
      if ((high[j][0]-high[i][0])*winding<=0) continue;
      faces.push({points:[low[i],low[j],high[j],high[i]],fill:palette[high[i][1]>high[j][1]?1:2],
        stroke:palette[3],depth:offset+(low[i][2]+high[j][2])/2});
    }
    faces.push({points:high,fill:palette[0],stroke:palette[3],depth:offset+bounds(high).center[2]});
  }
  ctx.save();
  ctx.lineJoin='round';
  ctx.lineWidth=tint?1.45:.7;
  if (ghost) {
    ctx.globalAlpha=.6;
    ctx.setLineDash([5,3]);
  }
  for (const face of faces.sort((a,b)=>a.depth-b.depth)) polygon(ctx,face.points,face.fill,face.stroke);
  ctx.restore();
}

function changeAnchors(parts) {
  const byChange=Map.groupBy(parts.filter(part=>part.change),part=>part.change.id);
  const result=new Map();
  for (const [id,rows] of byChange) {
    const {center}=bounds(corners(rows));
    // Identify the cap of the wall separately from openings at its centre.
    if (rows[0].style==='walls') center[2]=Math.max(...rows.map(row=>row.top));
    result.set(id,center);
  }
  return result;
}

// A taller proposed wall can obscure its entire predecessor. Restore the
// prior top line so the additional height remains visible in the overlay.
function previousHeights(ctx,before,project) {
  ctx.save();
  ctx.strokeStyle=colors.old[3];
  ctx.lineWidth=1.5;
  ctx.setLineDash([5,3]);
  for (const {change,footprint,top} of before) {
    if (change?.kind!=='modified' || !['walls','openings'].includes(change.group)) continue;
    const original=(change.before.sillMm??0)+change.before.heightMm;
    const proposed=(change.after.sillMm??0)+change.after.heightMm;
    if (original===proposed || top!==original) continue;
    const [start,end]=footprint.map(point=>project([...point,top]));
    ctx.beginPath();
    ctx.moveTo(start[0],start[1]);
    ctx.lineTo(end[0],end[1]);
    ctx.stroke();
  }
  ctx.restore();
}

export function mountSpatialComparison(canvas, {
  base,state,levelId,mode,changes,changeNumbers,selectedId,focusedChange,fit,
  camera={},onCameraChange,onChange,
}) {
  const ctx=canvas.getContext('2d');
  const fonts=drawingFonts(canvas);
  const changed=new Map(changes.map(change=>[key(change.group,change.objectId),change]));
  const before=volumes(base,levelId,changed), after=volumes(state,levelId,changed);
  const prior=changeAnchors(before), next=changeAnchors(after);
  const all=[...before,...after];
  const floor=corners(all);
  const size=bounds(floor);
  const defaultAngle=size.height>size.width?1.03:.49;
  const fitChanges=mode==='changes'||fit==='changes';
  const focused=all.filter(part=>part.change && (focusedChange ? part.change.id===focusedChange.id : fitChanges));
  const points=focused.length?corners(focused):floor;
  const interactive=points.length>0 && (mode!=='changes'||focused.length>0);
  const overlay=mode==='changes'||mode==='overlay';
  const original=mode==='before';
  const visible=original?before:after;
  const controls=new AbortController();
  const listen=(name,handler)=>canvas.addEventListener(name,handler,{signal:controls.signal});
  let frame, drag, tags=[];

  function resize() {
    const {width,height}=canvas.getBoundingClientRect();
    if (!width || !height) return;
    const density=Math.min(devicePixelRatio,2);
    canvas.width=Math.ceil(width*density);
    canvas.height=Math.ceil(height*density);
    ctx.scale(density,density);
    ctx.fillStyle='#fcfaf5';
    ctx.fillRect(0,0,width,height);
    tags=[];
    if (!interactive) {
      ctx.fillStyle='#516157';
      ctx.font=fonts.message;
      ctx.textAlign='center';
      ctx.fillText(points.length?'No changes on this level':'No measured geometry on this level',width/2,height/2);
      return;
    }
    frame=cameraFrame(camera,points,width,height,defaultAngle);
    const {project}=frame;
    if (mode!=='changes') paintLayer(ctx,visible.filter(part=>!part.change),project);
    if (overlay) paintLayer(ctx,before.filter(part=>part.change),project,'old',true);
    paintLayer(ctx,visible.filter(part=>part.change),project,original?'old':'new');
    if (overlay) previousHeights(ctx,before,project);
    ctx.font=fonts.label;
    for (const [index,change] of changes.entries()) {
      const old=prior.get(change.id), revised=next.get(change.id);
      const anchor=original ? old : revised ?? (overlay && old);
      if (!anchor) continue;
      if (overlay && old && revised) arrow(ctx,project(old),project(revised));
      const [x,y]=project(anchor);
      if (x<0 || x>width || y<0 || y>height) continue;
      const color=original||!revised?colors.old[3]:colors.new[3];
      const label=String(changeNumbers?.get(change.id)??index+1);
      const offsets=[[0,0],[25,-5],[-25,-5],[0,-26],[0,39]];
      const [dx,dy]=offsets.find(([u,v])=>tags.every(tag=>Math.hypot(x+u-tag.point[0],y+v-17-tag.point[1])>22))??[0,0];
      const point=paintTag(ctx,[x+dx,y+dy],label,color,change.id===selectedId,width,height);
      tags.push({id:change.id,point});
    }
  }

  function move(azimuth,elevation,zoom=camera.zoom??1) {
    camera.azimuth=azimuth;
    camera.elevation=clamp(elevation,.16,1.48);
    camera.zoom=clamp(zoom,.55,5);
    (onCameraChange??resize)();
  }
  const scene={resize,interactive,destroy:()=>controls.abort()};
  resize();
  if (!interactive) return scene;
  canvas.tabIndex=0;
  canvas.style.touchAction='none';
  canvas.style.cursor='grab';
  listen('pointerdown',event=>{
    if (event.button!==0 || drag || !frame) return;
    canvas.setPointerCapture(event.pointerId);
    canvas.style.cursor='grabbing';
    drag={x:event.clientX,y:event.clientY,id:event.pointerId,azimuth:frame.azimuth,elevation:frame.elevation};
  });
  listen('pointermove',event=>{
    if (drag?.id!==event.pointerId) return;
    const dx=event.clientX-drag.x, dy=event.clientY-drag.y;
    if (!drag.rotated && Math.hypot(dx,dy)<4) return;
    drag.rotated=true;
    move(drag.azimuth+dx*.009,drag.elevation+dy*.007);
  });
  listen('pointerup',event=>{
    if (!drag || drag.id!==event.pointerId || drag.rotated) return;
    const {left,top}=canvas.getBoundingClientRect();
    const hit=tags.find(({point})=>Math.hypot(event.clientX-left-point[0],event.clientY-top-point[1])<15);
    if (hit) onChange?.(hit.id);
  });
  listen('lostpointercapture',()=>{drag=null;canvas.style.cursor='grab';});
  listen('wheel',event=>{
    if (!frame || event.ctrlKey) return;
    event.preventDefault();
    move(frame.azimuth,frame.elevation,(camera.zoom??1)*Math.exp(-event.deltaY*.001));
  });
  listen('keydown',event=>{
    if (!frame || event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey ||
        (event.shiftKey && !['+','=','-'].includes(event.key))) return;
    const {azimuth,elevation}=frame;
    const zoom=camera.zoom??1;
    switch (event.key) {
      case 'ArrowLeft': move(azimuth-.15,elevation);break;
      case 'ArrowRight': move(azimuth+.15,elevation);break;
      case 'ArrowUp': move(azimuth,elevation+.12);break;
      case 'ArrowDown': move(azimuth,elevation-.12);break;
      case '+': case '=': move(azimuth,elevation,zoom*1.2);break;
      case '-': move(azimuth,elevation,zoom/1.2);break;
      case 'Home':
        delete camera.azimuth;
        delete camera.elevation;
        delete camera.zoom;
        (onCameraChange??resize)();
        break;
      default: return;
    }
    event.preventDefault();
    const zoomed=zoom!==(camera.zoom??1);
    if (zoomed || azimuth!==frame.azimuth || elevation!==frame.elevation) {
      learnShortcut(event.key==='Home'?'schematic.reset':zoomed?'schematic.zoom':'schematic.rotate');
    }
  });
  return scene;
}

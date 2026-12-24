import {roomToLevel} from '../shared/project-model.mjs';

export const inInches = mm => Number((mm / 25.4).toFixed(4));
export function dimension(mm) {
  const sixteenths = Math.round(mm / 25.4 * 16), feet = Math.floor(sixteenths / 192);
  const whole = Math.floor(sixteenths % 192 / 16), fraction = sixteenths % 16;
  const divisor = [8,4,2,1].find(d => fraction % d === 0);
  return (feet ? feet + '′ ' : '') + whole + (fraction ? ' ' + fraction/divisor + '/' + 16/divisor : '') + '″';
}

export function reviewLengths(unit) {
  if (unit === 'in') {
    return {unit, mmPerUnit:25.4, pickStepMm:25.4/16,
      input:inInches, dimension};
  }
  const input = mm => Number(mm.toFixed(1));
  return {unit:'mm', mmPerUnit:1, pickStepMm:1, input, dimension:mm=>input(mm)+' mm'};
}
const dot = (a,b) => a[0]*b[0]+a[1]*b[1];
const difference = (a,b) => [a[0]-b[0],a[1]-b[1]];
const along = (a,axis,d) => [a[0]+axis[0]*d,a[1]+axis[1]*d];
const length = (a,b) => Math.hypot(...difference(a,b));
export function levelToRoom(room, point) {
  const [x,y]=difference(point,room.originMm??[0,0]), a=(room.yawDeg??0)*Math.PI/180;
  return [x*Math.cos(a)+y*Math.sin(a),-x*Math.sin(a)+y*Math.cos(a)];
}

function structuralFace(state,room,wall) {
  const polygon=room.polygonMm;
  if (!polygon?.length) return null;
  const span=length(wall.endMm,wall.startMm), axis=difference(wall.endMm,wall.startMm).map(v=>v/span);
  if (!span) return null;
  const attachment=wall.boundaryAttachments?.find(row=>row.roomId===room.id);
  const normal=[-axis[1],axis[0]];
  let sign;
  if (attachment) {
    const a=polygon[attachment.edgeIndex], b=polygon[(attachment.edgeIndex+1)%polygon.length];
    if (!a || !b) return null;
    const winding=polygon.reduce((sum,p,i)=>{const q=polygon[(i+1)%polygon.length];return sum+p[0]*q[1]-p[1]*q[0];},0);
    sign=Math.sign(winding*dot(difference(b,a),axis));
  } else {
    const sides=polygon.map(p=>dot(difference(p,wall.startMm),normal)).filter(v=>Math.abs(v)>(wall.thicknessMm??0)/2+1);
    if (!sides.length || !sides.every(v=>Math.sign(v)===Math.sign(sides[0]))) return null;
    sign=Math.sign(sides[0]);
  }
  if (!sign) return null;
  const surface=along(wall.startMm,normal,sign*(wall.thicknessMm??0)/2);
  const low=attachment?.fromMm??0, high=attachment?.toMm??span;
  const start=sign>0?high:low, end=sign>0?low:high;
  const openings=(state.model.openings??[]).filter(o=>o.wallId===wall.id).flatMap(o=>{
    const from=Math.max(low,o.offsetMm), to=Math.min(high,o.offsetMm+o.widthMm);
    if (from>=to) return [];
    return [{id:o.id,fromMm:sign>0?high-to:from-low,toMm:sign>0?high-from:to-low,bottomMm:o.sillMm,topMm:o.sillMm+o.heightMm}];
  });
  return {id:wall.id,label:wall.name??wall.id,featureId:wall.id,
    startMm:levelToRoom(room,along(surface,axis,start)),endMm:levelToRoom(room,along(surface,axis,end)),heightMm:wall.heightMm,openings};
}

export function roomFaces(state,room) {
  if (!room) return [];
  const supplied=state.review?.wallRooms?.[room.id]?.walls;
  const named=(supplied??[]).filter(face=>face.id && face.featureId && [face.startMm,face.endMm].every(p=>Array.isArray(p)&&p.length===2&&p.every(Number.isFinite)) &&
    length(face.startMm,face.endMm)>0 && face.heightMm>0);
  return [...named,...state.model.walls.filter(w=>w.roomIds.includes(room.id) && !named.some(face=>face.featureId===w.id))
    .map(w=>structuralFace(state,room,w)).filter(Boolean)];
}
export function faceLength(face) { return length(face.endMm,face.startMm); }
export function wallPoint(face,x,z) {
  const width=faceLength(face);
  if (![x,z].every(Number.isFinite)||x<0||x>width||z<0||z>face.heightMm) return null;
  if ((face.openings??[]).some(o=>x>=o.fromMm&&x<=o.toMm&&z>=o.bottomMm&&z<=o.topMm)) return null;
  const xy=along(face.startMm,difference(face.endMm,face.startMm),x/width);
  return {alongMm:x,heightMm:z,xyz:[...xy,z]};
}
export function fixturesOnFace(state,room,face) {
  const width=faceLength(face), axis=difference(face.endMm,face.startMm).map(n=>n/width);
  return (state.design?.instances??[]).filter(i=>i.roomId===room.id&&i.wallMount?.wallId===face.featureId).map(item=>{
    const asset=state.catalog?.assets?.find(a=>a.id===item.assetRevision);
    return {name:item.name??asset?.name??item.id,x:dot(difference([item.xMm,item.yMm],face.startMm),axis),z:item.zMm,
      width:asset?.widthMm,height:asset?.heightMm,bottom:asset?.placementEnvelope?.minMm?.[2]};
  }).filter(p=>p.x>=0 && p.x<=width);
}

// Project validation uses the lowest solid for floor contact, including
// products whose outer envelope contains space beneath their feet.
export function floorAnchorZ(asset) {
  const envelope=asset?.placementEnvelope;
  if(!envelope)return 0;
  return 0-Math.min(...(envelope.solids??[envelope]).map(box=>box.minMm[2]));
}

// Explicit plan dimensions override the measured envelope. Its midpoint
// supplies the missing offset for assets with an off-center anchor.
export function footprintDimensions(asset) {
  const {minMm,maxMm}=asset?.placementEnvelope??{};
  const widthMm=asset?.widthMm??(maxMm?.[0]-minMm?.[0]);
  const depthMm=asset?.depthMm??(maxMm?.[1]-minMm?.[1]);
  if (![widthMm,depthMm].every(n=>Number.isFinite(n)&&n>0)) return null;
  const offsetMm=asset.offsetMm??(minMm&&maxMm
    ? [(minMm[0]+maxMm[0])/2,(minMm[1]+maxMm[1])/2] : [0,0]);
  return {widthMm,depthMm,offsetMm};
}

// A drawing can supply a normalized outline, scaled to the asset's half
// extents. Other plans and placement tools retain rectangular bounds.
const rectangle=[[-1,-1],[1,-1],[1,1],[-1,1]];
export function footprint(state,room,item,outline=rectangle) {
  const size=footprintDimensions(state.catalog?.assets?.find(a=>a.id===item.assetRevision));
  if (!size) return null;
  const a=(item.yawDeg??0)*Math.PI/180;
  return outline.map(([sx,sy])=>{
    const x=sx*size.widthMm/2+size.offsetMm[0], y=sy*size.depthMm/2+size.offsetMm[1];
    return roomToLevel(room,item.xMm+x*Math.cos(a)-y*Math.sin(a),item.yMm+x*Math.sin(a)+y*Math.cos(a));
  });
}

const cross=(a,b)=>a[0]*b[1]-a[1]*b[0];
function intersections(polygon,p,axis) {
  return polygon.flatMap((a,i)=>{
    const b=polygon[(i+1)%polygon.length], edge=difference(b,a), delta=difference(a,p);
    const denom=cross(axis,edge);
    if (Math.abs(denom)<1e-8) return [];
    const u=cross(delta,axis)/denom;
    return u>=0 && u<1 ? [cross(delta,edge)/denom] : [];
  }).sort((a,b)=>a-b);
}
function wallOutline(wall,start,end) {
  const delta=difference(wall.endMm,wall.startMm), len=Math.hypot(...delta), axis=delta.map(v=>v/len), n=[-axis[1],axis[0]];
  const width=wall.thicknessMm/2;
  return [[start,-width],[end,-width],[end,width],[start,width]].map(([t,d])=>along(along(wall.startMm,axis,t),n,d));
}
export function levelWallData(state,levelId) {
  const {rooms,walls,openings=[]}=state.model;
  const levelRooms=rooms.filter(room=>room.levelId===levelId);
  const solids=[],portals=[];
  for (const wall of walls.filter(w=>(w.levelId??rooms.find(r=>r.id===w.roomIds[0])?.levelId)===levelId)) {
    const end=length(wall.startMm,wall.endMm);
    const doors=openings.filter(o=>o.wallId===wall.id && o.kind==='door' && o.sillMm<100).sort((a,b)=>a.offsetMm-b.offsetMm);
    let offset=0;
    for (const door of doors) {
      if (door.offsetMm>offset) solids.push({polygon:wallOutline(wall,offset,door.offsetMm),wall});
      portals.push(wallOutline(wall,door.offsetMm,door.offsetMm+door.widthMm));
      offset=Math.max(offset,door.offsetMm+door.widthMm);
    }
    if (end>offset) solids.push({polygon:wallOutline(wall,offset,end),wall});
  }
  return {solids,coverage:[...levelRooms.map(r=>r.polygonMm).filter(Boolean),...portals]};
}
export function clearSpan(data,point,axis) {
  const edges=data.solids.flatMap(({polygon})=>intersections(polygon,point,axis));
  const left=Math.max(...edges.filter(t=>t<=0)), right=Math.min(...edges.filter(t=>t>=0));
  if (![left,right].every(Number.isFinite)||left===right) return null;
  const intervals=data.coverage.flatMap(poly=>{
    const hits=intersections(poly,point,axis);
    return hits.filter((_,i)=>i%2===0).map((x,i)=>[x,hits[i*2+1]]);
  }).sort((a,b)=>a[0]-b[0]);
  let covered=left;
  for (const [a,b] of intervals) {
    if (a>covered+1) break;
    if (Number.isFinite(b)) covered=Math.max(covered,b);
  }
  return covered>=right-1 ? [along(point,axis,left),along(point,axis,right)] : null;
}

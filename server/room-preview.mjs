import { ColorRgb8, Draw, Line, MemoryImage, Point, encodePng } from 'image-in-browser';
import { roomToLevel } from '../shared/project-model.mjs';
import { wallSolids } from '../shared/placement-geometry.mjs';
import { DesignError } from '../shared/design.mjs';
import {roomSourceObjects} from './room-source-objects.mjs';

const width = 640, height = 480, margin = 24;
const colors = {
  background:new ColorRgb8(251,250,246), floor:new ColorRgb8(231,230,220), source:new ColorRgb8(22,125,111),
  wall:new ColorRgb8(50,58,60), backWall:new ColorRgb8(217,222,220), wallOutline:new ColorRgb8(99,113,114),
  window:new ColorRgb8(33,132,171), door:new ColorRgb8(192,133,72), furniture:new ColorRgb8(119,74,120),
};

function roomGeometry(revision,roomId,includeAssetBounds) {
  const {model,design,catalog} = revision.state;
  const room = model?.rooms?.find(item => item.id === roomId);
  if (!room?.polygonMm?.length) throw new DesignError(404,'room_plan_unavailable','No typed floor polygon is available for this room at the selected revision.');
  const walls = (model.walls ?? []).filter(wall => wall.roomIds.includes(roomId));
  const openings = new Map(walls.map(wall => [wall.id,[]]));
  for (const opening of model.openings ?? []) openings.get(opening.wallId)?.push(opening);
  const furniture = (design?.instances ?? []).filter(item => item.roomId === roomId);
  const assets = includeAssetBounds && new Map((catalog?.assets ?? []).map(asset => [asset.id,asset]));
  return {room,walls,openings,furniture,assets};
}

// The camera is fixed in the level frame, independent of room placement or yaw.
function projectPoint([x,y,z=0],direction) {
  if (!direction) return [x,y];
  return [direction*(x+y)/Math.SQRT2,(direction*(y-x)+2*z)/Math.sqrt(6)];
}

function cameraFrame(geometry,direction,other) {
  let left = Infinity, right = -Infinity, bottom = Infinity, top = -Infinity;
  function include(point) {
    const [x,y] = projectPoint(point,direction);
    left = Math.min(left,x); right = Math.max(right,x);
    bottom = Math.min(bottom,y); top = Math.max(top,y);
  }
  function includeRoom({room,walls,furniture,assets}) {
    for (const point of room.polygonMm) include(point);
    for (const wall of walls) {
      for (const point of [wall.startMm,wall.endMm]) {
        include(point);
        if (direction) include([...point,wall.heightMm ?? 0]);
      }
    }
    if (direction) {
      for (const item of furniture) {
        const box = furnitureBox(room,assets.get(item.assetRevision),item);
        if (box) box.forEach(face => face.forEach(include));
        else include([...roomToLevel(room,item.xMm,item.yMm),item.zMm]);
      }
    }
  }
  includeRoom(geometry);
  if (other) includeRoom(other);
  const scale = Math.min((width-2*margin)/Math.max(1,right-left),(height-2*margin)/Math.max(1,top-bottom));
  return {scale,project(point) {
    const [x,y] = projectPoint(point,direction);
    return new Point(Math.round(width/2+(x-(left+right)/2)*scale),Math.round(height/2-(y-(top+bottom)/2)*scale));
  }};
}

function furnitureBox(room,asset,item) {
  let bounds = asset?.placementEnvelope;
  if (!bounds && [asset?.widthMm,asset?.depthMm,asset?.heightMm].every(x=>Number.isFinite(x)&&x>0)) {
    const [cx,cy] = asset.offsetMm ?? [0,0];
    bounds = {minMm:[cx-asset.widthMm/2,cy-asset.depthMm/2,0],maxMm:[cx+asset.widthMm/2,cy+asset.depthMm/2,asset.heightMm]};
  }
  if (!bounds) return null;
  const [x0,y0,z0] = bounds.minMm, [x1,y1,z1] = bounds.maxMm;
  const yaw = item.yawDeg*Math.PI/180, c = Math.cos(yaw), s = Math.sin(yaw);
  const corners = [[x0,y0],[x1,y0],[x1,y1],[x0,y1]].map(([x,y]) =>
    roomToLevel(room,item.xMm+c*x-s*y,item.yMm+s*x+c*y));
  return [z0,z1].map(z => corners.map(p=>[...p,item.zMm+z]));
}

// Orthographic cutaway: shade boundary walls seen from inside the room.
// Interior and foreground walls stay outlined so they cannot hide the layout.
function drawSpatialWall(room,wall,openings,direction,{fill,outline}) {
  const [x,y] = wall.startMm, dx = wall.endMm[0]-x, dy = wall.endMm[1]-y;
  const length = Math.hypot(dx,dy);
  if (!length || !(wall.heightMm>0)) return;
  const point = (distance,z) => [x+dx*distance/length,y+dy*distance/length,z];
  const panel = (start,end,bottom,top) => [point(start,bottom),point(end,bottom),point(end,top),point(start,top)];
  const facing = Math.sign((-dy-dx)*direction);
  if (facing && room.polygonMm.every(([px,py]) => facing*((py-y)*dx-(px-x)*dy)/length >= -wall.thicknessMm/2)) {
    for (const {start,end,bottom,top} of wallSolids(wall,openings)) fill(panel(start,end,bottom,top),colors.backWall);
  }
  outline(panel(0,length,0,wall.heightMm),colors.wallOutline);
  for (const opening of openings) {
    outline(panel(opening.offsetMm,opening.offsetMm+opening.widthMm,opening.sillMm,opening.sillMm+opening.heightMm),colors[opening.kind],2);
  }
}

// Source bounds are level-local and axis-aligned in this top-down view.
function drawSourceFootprints(image,project,sourceObjects) {
  let count=0;
  for (const {footprintMm} of sourceObjects) {
    if (!footprintMm) continue;
    const [a,,b]=footprintMm.map(project);
    // Clip large or off-room assemblies before rasterization.
    if (a.x>=width || b.y>=height || b.x<0 || a.y<0) continue;
    const x=Math.max(0,a.x), y=Math.max(0,b.y);
    const endX=Math.min(width-1,b.x), endY=Math.min(height-1,a.y);
    let visible=false;
    for (const col of [a.x,b.x]) if (col>=0 && col<width) {
      Draw.drawLine({image,line:new Line(col,y,col,endY),color:colors.source,thickness:2});
      visible=true;
    }
    for (const row of [a.y,b.y]) if (row>=0 && row<height) {
      Draw.drawLine({image,line:new Line(x,row,endX,row),color:colors.source,thickness:2});
      visible=true;
    }
    if (visible) count++;
  }
  return count;
}

// Frame the union so a wall moved outside the original footprint still fits.
export function renderRoomComparison(a,b,roomId) {
  const pair=[a,b].map(revision=>roomGeometry(revision,roomId,true));
  const frame=cameraFrame(pair[0],1,pair[1]);
  return pair.map(geometry=>drawRoomPlan(geometry,frame,1,{}).data);
}

export function renderRoomPlan({revision,roomId,cameraPreset='floor-plan',frameRevision,geometryAssets}) {
  if (!['floor-plan','isometric','isometric-reverse'].includes(cameraPreset)) throw new DesignError(400,'invalid_camera','Select a supported room camera preset.');
  const direction = cameraPreset==='floor-plan' ? 0 : cameraPreset==='isometric' ? 1 : -1;
  const geometry = roomGeometry(revision,roomId,direction);
  const reference = frameRevision ?? revision;
  const frame = reference===revision ? geometry : roomGeometry(reference,roomId,direction);
  if (frame.room.levelId !== geometry.room.levelId) throw new DesignError(400,'incompatible_camera_frame','The framing revision must place this room on the same level.');
  const camera = direction || frameRevision ? {cameraPreset,frameRevisionId:reference.id} : {};
  const draw = inventory => drawRoomPlan(geometry,cameraFrame(frame,direction),direction,camera,inventory);
  // Workflow previews stay synchronous. The reference revision sets only
  // framing. Source footprints come from the selected revision's floor plan.
  if (direction || !geometryAssets) return draw();
  return roomSourceObjects(revision.state,roomId,geometryAssets,{locators:false}).then(draw);
}

function drawRoomPlan(geometry,{project,scale},direction,camera,{sourceObjects=[],sourceObjectStatus}={}) {
  const image = new MemoryImage({width,height,numChannels:3});
  Draw.fill({image,color:colors.background});
  const fill = (vertices,color) => Draw.fillPolygon({image,vertices:vertices.map(project),color});
  const stroke = (from,to,color,thickness=1) => {
    const a = project(from), b = project(to);
    Draw.drawLine({image,line:new Line(a.x,a.y,b.x,b.y),color,thickness});
  };
  const outline = (vertices,color,thickness) => vertices.forEach((point,i) => stroke(point,vertices[(i+1)%vertices.length],color,thickness));
  const {room,walls,openings,furniture} = geometry;
  fill(room.polygonMm,colors.floor);
  const sourceFootprintCount = drawSourceFootprints(image,project,sourceObjects);
  if (direction) {
    outline(room.polygonMm,colors.wallOutline);
    const outlines = [];
    for (const wall of walls) {
      drawSpatialWall(room,wall,openings.get(wall.id),direction,{fill,outline:(...args)=>outlines.push(args)});
    }
    for (const args of outlines) outline(...args);
  } else {
    for (const wall of walls) stroke(wall.startMm,wall.endMm,colors.wall,Math.min(24,Math.max(2,wall.thicknessMm*scale)));
    for (const wall of walls) {
      const [x,y] = wall.startMm, dx=wall.endMm[0]-x, dy=wall.endMm[1]-y;
      const length = Math.hypot(dx,dy);
      const at = offset => [x + dx*offset/length, y + dy*offset/length];
      for (const opening of openings.get(wall.id)) {
        stroke(at(opening.offsetMm),at(opening.offsetMm+opening.widthMm),colors[opening.kind],Math.min(24,Math.max(3,wall.thicknessMm*scale)));
      }
    }
  }
  for (const item of furniture) {
    const box = direction && furnitureBox(room,geometry.assets.get(item.assetRevision),item);
    if (box) {
      const [base,top] = box;
      outline(base,colors.furniture);
      outline(top,colors.furniture);
      for (let i=0;i<4;i++) stroke(base[i],top[i],colors.furniture);
      continue;
    }
    const center = project([...roomToLevel(room,item.xMm,item.yMm),item.zMm]);
    Draw.fillCircle({image,center,radius:4,color:colors.furniture});
    if (!direction) {
      const angle = (item.yawDeg + (room.yawDeg ?? 0))*Math.PI/180;
      Draw.drawLine({image,line:new Line(center.x,center.y,Math.round(center.x+11*Math.cos(angle)),Math.round(center.y-11*Math.sin(angle))),color:colors.furniture,thickness:2});
    }
  }
  const bytes = encodePng({image,level:1});
  let data = '';
  for (let offset=0;offset<bytes.length;offset+=8192) data += String.fromCharCode(...bytes.subarray(offset,offset+8192));
  return {view:direction?'isometric-schematic':'floor-plan',width,height,mimeType:'image/png',data:btoa(data),
    ...camera,...(sourceObjectStatus?{sourceObjectStatus,sourceFootprintCount}:{}),
    legend:direction
      ? 'Schematic of the typed floor, wall planes and openings. Foreground walls are outlined. Purple boxes show furniture bounds. Dots mark placements with unknown dimensions. Source meshes, finishes and textures are omitted.'
      : 'Walls are charcoal, windows blue, doors ochre. Purple markers show furniture centers and orientation.'+
        (sourceFootprintCount?' Teal rectangles enclose source objects in level coordinates.':'')+
        (sourceObjectStatus==='partial'?' Some source geometry could not be outlined.':'')+
        (sourceObjectStatus==='unavailable'?' Source geometry is unavailable at this revision.':'')};
}

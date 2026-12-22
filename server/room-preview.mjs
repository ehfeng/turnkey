import { ColorRgb8, Draw, Line, MemoryImage, Point, encodePng } from 'image-in-browser';
import { roomToLevel } from '../shared/project-model.mjs';
import { DesignError } from '../shared/design.mjs';
import {roomSourceObjects} from './room-source-objects.mjs';

// A revision-pinned top-down drawing for agents that do not have an open viewer.
export function renderRoomPlan({revision,roomId,geometryAssets}) {
  // Workflow previews without a retained geometry store stay synchronous.
  if (!geometryAssets) return drawRoomPlan(revision,roomId);
  return roomSourceObjects(revision.state,roomId,geometryAssets,{locators:false})
    .then(inventory=>drawRoomPlan(revision,roomId,inventory));
}

function drawRoomPlan(revision,roomId,{sourceObjects=[],sourceObjectStatus}={}) {
  const model = revision.state.model;
  const room = model?.rooms.find(item => item.id === roomId);
  if (!room?.polygonMm?.length) throw new DesignError(404,'room_plan_unavailable','No typed floor polygon is available for this room at the selected revision.');
  const width = 640, height = 480, margin = 24;
  const image = new MemoryImage({width,height,numChannels:3});
  Draw.fill({image,color:new ColorRgb8(251,250,246)});
  const walls = model.walls.filter(wall => wall.roomIds.includes(roomId));
  const bounds = [...room.polygonMm,...walls.flatMap(wall => [wall.startMm,wall.endMm])];
  let left = Infinity, right = -Infinity, bottom = Infinity, top = -Infinity;
  for (const [x,y] of bounds) {
    left = Math.min(left,x); right = Math.max(right,x);
    bottom = Math.min(bottom,y); top = Math.max(top,y);
  }
  const scale = Math.min((width-2*margin)/Math.max(1,right-left),(height-2*margin)/Math.max(1,top-bottom));
  const project = ([x,y]) => new Point(Math.round(width/2 + (x-(left+right)/2)*scale), Math.round(height/2 - (y-(top+bottom)/2)*scale));
  const stroke = (from,to,color,thickness) => {
    const a = project(from), b = project(to);
    Draw.drawLine({image,line:new Line(a.x,a.y,b.x,b.y),color,thickness});
  };
  Draw.fillPolygon({image,vertices:room.polygonMm.map(project),color:new ColorRgb8(231,230,220)});
  let sourceFootprintCount=0;
  const sourceColor = new ColorRgb8(22,125,111);
  for (const {footprintMm} of sourceObjects) {
    if (!footprintMm) continue;
    const [a,,b]=footprintMm.map(project);
    // Clip large or off-room assemblies before rasterization.
    if (a.x>=width || b.y>=height || b.x<0 || a.y<0) continue;
    const x=Math.max(0,a.x), y=Math.max(0,b.y);
    const endX=Math.min(width-1,b.x), endY=Math.min(height-1,a.y);
    for (const col of [a.x,b.x]) if (col>=0 && col<width)
      Draw.drawLine({image,line:new Line(col,y,col,endY),color:sourceColor,thickness:2});
    for (const row of [a.y,b.y]) if (row>=0 && row<height)
      Draw.drawLine({image,line:new Line(x,row,endX,row),color:sourceColor,thickness:2});
    sourceFootprintCount++;
  }
  const boundaries = new Map(walls.map(wall => [wall.id,wall]));
  for (const wall of walls) {
    stroke(wall.startMm,wall.endMm,new ColorRgb8(50,58,60), Math.min(24,Math.max(2,wall.thicknessMm*scale)));
  }
  for (const opening of model.openings) {
    const wall = boundaries.get(opening.wallId);
    if (!wall) continue;
    const [x,y] = wall.startMm, dx=wall.endMm[0]-x, dy=wall.endMm[1]-y;
    const length = Math.hypot(dx,dy);
    const at = offset => [x + dx*offset/length, y + dy*offset/length];
    const color = opening.kind === 'window' ? new ColorRgb8(33,132,171) : new ColorRgb8(192,133,72);
    stroke(at(opening.offsetMm),at(opening.offsetMm+opening.widthMm),color,Math.min(24,Math.max(3,wall.thicknessMm*scale)));
  }
  const furnitureColor = new ColorRgb8(119,74,120);
  for (const item of revision.state.design?.instances ?? []) {
    if (item.roomId !== roomId) continue;
    const center = project(roomToLevel(room,item.xMm,item.yMm));
    Draw.fillCircle({image,center,radius:4,color:furnitureColor});
    const angle = (item.yawDeg + (room.yawDeg ?? 0))*Math.PI/180;
    Draw.drawLine({image,line:new Line(center.x,center.y,Math.round(center.x+11*Math.cos(angle)),Math.round(center.y-11*Math.sin(angle))),color:furnitureColor,thickness:2});
  }
  const bytes = encodePng({image,level:1});
  let data = '';
  for (let offset=0;offset<bytes.length;offset+=8192) data += String.fromCharCode(...bytes.subarray(offset,offset+8192));
  return {view:'floor-plan',width,height,mimeType:'image/png',data:btoa(data),
    ...(sourceObjectStatus?{sourceObjectStatus,sourceFootprintCount}:{}),
    legend:'Walls are charcoal, windows blue, doors ochre. Purple markers show furniture centers and orientation.'+
      (sourceFootprintCount?' Teal rectangles enclose source objects in level coordinates.':'')+
      (sourceObjectStatus==='partial'?' Some source geometry could not be outlined.':'')+
      (sourceObjectStatus==='unavailable'?' Source geometry is unavailable at this revision.':'')};
}

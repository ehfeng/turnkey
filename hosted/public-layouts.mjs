// The measured rooms are adjoining sectors of the same timber ring. Each
// sector has a simple polygon, leaving the trunk opening clear on every level.
const innerRadiusMm = 2450;
const segmentDegrees = 22.5;

function polarPoint(radius, degrees) {
  const angle = degrees * Math.PI / 180;
  return [Math.round(radius * Math.cos(angle)), Math.round(radius * Math.sin(angle))];
}

function level(id, name, elevationMm, radii) {
  return {
    id,name,elevationMm,
    outer:radii.map((radius,i)=>polarPoint(radius,i*segmentDegrees)),
    inner:radii.map((_,i)=>polarPoint(innerRadiusMm,i*segmentDegrees)),
  };
}

const main = level('main','Living floor',0,
  [6250,6150,5940,5720,5490,5160,4840,4750,4650,4860,5150,5630,6200,6380,6490,6475]);
const loft = level('upper','Loft',3300,
  [5500,5610,5790,5730,5250,5060,4960,5080,5300,5260,5080,4840,4730,4960,5340,5510]);
const lookout = level('roof','Lookout deck',6600,
  [5300,5070,4860,4770,4950,5180,5430,5620,5650,5460,5140,4770,4750,4960,5210,5420]);

export const canopyLevels = [main,loft,lookout];

function arc(points, start, end) {
  return Array.from({length:end-start+1},(_,i)=>points[(start+i)%points.length]);
}

function room(level, id, name, start, end, finishId, outdoor = false) {
  return {
    id,name,levelId:level.id,finishId,originMm:[0,0],outdoor,
    polygonMm:[...arc(level.outer,start,end),...arc(level.inner,start,end).reverse()],
  };
}

function facade(level, roomId, i, heightMm = 2940) {
  const [startMm,endMm] = arc(level.outer,i,i+1);
  return {
    id:roomId+'-arch-'+i,roomIds:[roomId],startMm,endMm,heightMm,thicknessMm:135,
    finishId:heightMm>150?'plaster':'timber',classification:'exterior',
  };
}

function facades(level, roomId, start, end, heightMm) {
  return Array.from({length:end-start},(_,i)=>facade(level,roomId,start+i,heightMm));
}

const livingWalls = facades(main,'living',11,16);
const bedroomWalls = facades(loft,'bedroom',13,19);
function windowOpening(wall, widthMm, sillMm) {
  const [x,y] = wall.startMm, [u,v] = wall.endMm;
  const offsetMm = Math.round((Math.hypot(u-x,v-y)-widthMm)/2);
  return {id:wall.id+'-window',kind:'window',wallId:wall.id,offsetMm,widthMm,sillMm,heightMm:1800};
}

function detail(id, levelId) {
  return {id,levelId,assetRevision:id,editableParameters:[]};
}

export const model = {
  schemaVersion:1,
  levels:canopyLevels.map(({id,name,elevationMm})=>({id,name,elevationMm})),
  finishes:[
    {id:'honey',color:'#d8d1c4'},{id:'oak',color:'#cfc8ba'},
    {id:'decking',color:'#d5ccbe'},{id:'plaster',color:'#efebe3'},{id:'timber',color:'#867e73'},
  ],
  rooms:[
    room(main,'living','Living room',11,16,'honey'),
    room(main,'kitchen','Kitchen & dining',0,5,'oak',true),
    room(main,'gallery','Canopy gallery',5,11,'oak',true),
    room(loft,'bedroom','Bedroom',13,19,'honey'),
    room(loft,'landing','Loft gallery',3,13,'oak',true),
    room(lookout,'deck','West lookout',6,14,'decking',true),
    room(lookout,'overlook','East lookout',14,22,'decking',true),
  ],
  walls:[
    ...livingWalls,...facades(main,'kitchen',0,5,110),...facades(main,'gallery',5,11,110),
    ...bedroomWalls,
  ],
  openings:[
    ...livingWalls.slice(0,4).map(wall=>windowOpening(wall,1660,610)),
    ...bedroomWalls.map(wall=>windowOpening(wall,1490,710)),
  ],
  meshes:[
    detail('canopy-main','main'),
    detail('canopy-loft','upper'),
    detail('canopy-lookout','roof'),
  ],
};

function place(roomId,assetRevision,xMm,yMm,yawDeg=0,id=assetRevision) {
  return {id,roomId,assetRevision,xMm,yMm,yawDeg,zMm:0};
}

export const rugCenter = [2780,-3500];
// The eight companions who reached Lórien each get a matching chair and setting.
export const placeAngles = Array.from({length:8},(_,i)=>i*45);

function fellowshipTable() {
  const [x,y]=rugCenter;
  // Chairs face local -Y in plan. Turn each one towards its setting.
  const seats=placeAngles.map((angle,i)=>{
    const [dx,dy]=polarPoint(1200,angle);
    return place('living','feast-chair',x+dx,y+dy,angle-90,'feast-chair-'+(i+1));
  });
  return [place('living','feast-table',x,y),...seats];
}

export function layout(alternate) {
  const seating = alternate ? fellowshipTable() : [
    place('living','sofa',2190,-3510,120),
    place('living','coffee-table',3300,-3040,120),
    place('living','chair',4240,-3990,-43),
  ];
  return {schemaVersion:1,geometryRevision:'sample-apartment',instances:[
    ...seating,place('living','hearth',5340,-1440,-101),
    place('kitchen','kitchen',4560,2380,112),
    place('kitchen','table',1640,4110,12),
    place('kitchen','dining-chair',1500,4860,177,'north-seat'),
    place('kitchen','dining-chair',1770,3340,-3,'south-seat'),
    place('bedroom','bed',4030,-850,-90),
    place('bedroom','nightstand',4740,140,-90,'left-table'),
    place('bedroom','nightstand',4650,-2135,-90,'right-table'),
    place('deck','bench',-3650,-1670,119),
    place('deck','beacon',-3730,2240,0,'west-beacon'),
    place('overlook','beacon',4110,-1580,0,'east-beacon'),
  ]};
}

// Simplified top views of the furnishings, in millimetres about their anchors.
const symbols={
  sofa:'M-1200-470h2400v940h-2400zM-990 470v-700H990v700M0-230v700',
  chair:'M-410-390H410V390H-410zM-410-175H410',
  'coffee-table':'M-600 0a600 310 0 1 0 1200 0a600 310 0 1 0-1200 0Z',
  'feast-table':'M-930 0a930 930 0 1 0 1860 0a930 930 0 1 0-1860 0Z',
  'feast-chair':'M-230-230h460v460h-460z',
  hearth:'M-825-195H825V195H-825zM-625 36H625',
};

const living = model.rooms.find(room=>room.id==='living');
const openingByWall = new Map(model.openings.map(opening=>[opening.wallId,opening]));
const pointText = ([x,y]) => x+' '+(-y);
const ringPath = points => 'M'+points.map(pointText).join('L')+'Z';

function facadePath(wall) {
  const {startMm,endMm} = wall;
  const start = pointText(startMm), end = pointText(endMm);
  const opening = openingByWall.get(wall.id);
  if(!opening)return 'M'+start+'L'+end;
  const [x,y] = startMm, [u,v] = endMm;
  const length = Math.hypot(u-x,v-y);
  const pointAt = offset => pointText([x+(u-x)*offset/length,y+(v-y)*offset/length]);
  const a = pointAt(opening.offsetMm), b = pointAt(opening.offsetMm+opening.widthMm);
  return 'M'+start+'L'+a+'M'+b+'L'+end;
}

const outline = livingWalls.map(facadePath).join('');
export function keyPlan(index) {
  const items=layout(index===1).instances.filter(item=>item.roomId===living.id).map(({assetRevision,xMm,yMm,yawDeg})=>{
    const rotate=yawDeg?' rotate('+(-yawDeg)+')':'';
    const seating=['sofa','chair','feast-table','feast-chair'].includes(assetRevision);
    const accent=seating?' stroke="var(--plan-accent, var(--terracotta))" fill="var(--plan-accent, var(--terracotta))" fill-opacity=".28" stroke-width="100"':'';
    return `<path transform="translate(${xMm} ${-yMm})${rotate}" d="${symbols[assetRevision]}"${accent}/>`;
  });
  return `<svg class="key-plan" width="115" height="92" viewBox="-2500 -380 9160 6950" aria-hidden="true" focusable="false">
    <g fill="none" stroke="currentColor" stroke-linejoin="round">
      <path d="${ringPath(living.polygonMm)}" stroke-width="70"/>
      <path d="${outline}" stroke-width="175"/>
      <g stroke-width="100">${items.join('')}</g>
    </g>
  </svg>`;
}

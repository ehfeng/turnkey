// A synthetic elven treehouse in the same millimetre coordinates, catalog
// format and room-local placement frames as an ordinary project revision.
// Both the Worker’s SVG keys and the Three.js build read these same plans.
const storyHeightMm=2800;
const upperWidthMm=5500, upperDepthMm=4800, bedroomStartMm=2700;
const stairWell=[[0,3650],[1950,3650],[1950,900],[0,900]];
export const livingPerimeter=[[600,0],[8850,0],[10000,1150],[10000,5250],[8850,6400],[550,6400],[0,5850],[0,600]];
export const loftPerimeter=[[380,0],[4800,0],[upperWidthMm,700],[upperWidthMm,4150],
  [4850,upperDepthMm],[450,upperDepthMm],[0,4350],[0,380]];
export const lookoutRails=[
  ...loftPerimeter.map((point,index)=>[point,loftPerimeter[(index+1)%loftPerimeter.length]]),
  [stairWell[2],stairWell[1]],[stairWell[0],stairWell[1]],
];

function room(id,name,x,y,right,top,finishId='oak',levelId='main',polygonMm=[[x,y],[right,y],[right,top],[x,top]]) {
  return {id,name,levelId,finishId,originMm:[x,y],polygonMm};
}
function aroundStairs(id,name,levelId,finishId,polygon) {
  return room(id,name,0,0,undefined,undefined,finishId,levelId,
    [...polygon.slice(0,-1),...stairWell,polygon.at(-1)]);
}
// Separate the wall tops from the floor plane above to keep both surfaces legible.
function wall(id,roomIds,startMm,endMm,heightMm=storyHeightMm-2,finishId) {
  return {id,roomIds,startMm,endMm,thicknessMm:120,heightMm,...(finishId && {finishId})};
}
function opening(wallId,offsetMm,widthMm,sillMm=0,heightMm=2100) {
  return {id:wallId+'-opening',kind:sillMm?'window':'door',wallId,offsetMm,widthMm,sillMm,heightMm};
}
function railBase([startMm,endMm],index) {
  return wall('deck-edge-'+index,['deck'],startMm,endMm,150,'timber');
}
function staircase(roomId) {
  return detail(roomId+'-stairs',roomId,[0,0,0],'stairs');
}
function detail(id,roomId,positionMm,assetRevision=id) {
  return {id,roomId,assetRevision,positionMm,editableParameters:[]};
}

export const model={
  schemaVersion:1,
  levels:[
    {id:'main',name:'Living floor',elevationMm:0},
    {id:'upper',name:'Loft',elevationMm:storyHeightMm},
    {id:'roof',name:'Lookout deck',elevationMm:2*storyHeightMm},
  ],
  finishes:[
    {id:'oak',color:'#c38b60'},{id:'tile',color:'#8caa97'},
    {id:'decking',color:'#b47d51'},{id:'timber',color:'#664331'},
  ],
  rooms:[
    room('living','Living room',3700,0,10000,3700,'oak','main',
      [[3700,0],[8850,0],[10000,1150],[10000,3700],[3700,3700]]),
    room('kitchen','Kitchen & dining',3700,3700,10000,6400,'oak','main',
      [[3700,3700],[10000,3700],[10000,5250],[8850,6400],[3700,6400]]),
    room('stair-hall','Stair hall',0,0,3700,4100,'oak','main',
      [[600,0],[3700,0],[3700,4100],[0,4100],[0,600]]),
    room('bath','Bathroom',0,4100,2600,6400,'tile','main',
      [[0,4100],[2600,4100],[2600,6400],[550,6400],[0,5850]]),
    room('entry','Entry',2600,4100,3700,6400),
    aroundStairs('landing','Landing','upper','oak',
      [loftPerimeter[0],[bedroomStartMm,0],[bedroomStartMm,upperDepthMm],...loftPerimeter.slice(5)]),
    room('bedroom','Bedroom',bedroomStartMm,0,upperWidthMm,upperDepthMm,'oak','upper',
      [[bedroomStartMm,0],...loftPerimeter.slice(1,5),[bedroomStartMm,upperDepthMm]]),
    aroundStairs('deck','Terrace','roof','decking',loftPerimeter),
  ],
  walls:[
    wall('hall-south',['stair-hall'],[600,0],[3700,0]),
    wall('hall-corner',['stair-hall'],[0,600],[600,0]),
    wall('hall-west',['stair-hall'],[0,600],[0,4100]),
    wall('hall-east',['stair-hall','living'],[3700,0],[3700,3700]),
    wall('hall-return',['stair-hall','kitchen'],[3700,3700],[3700,4100]),
    wall('hall-entry',['stair-hall','entry'],[2600,4100],[3700,4100]),
    wall('bath-south',['bath','stair-hall'],[0,4100],[2600,4100]),
    wall('bath-west',['bath'],[0,4100],[0,5850]),
    wall('bath-corner',['bath'],[0,5850],[550,6400]),
    wall('bath-entry',['bath','entry'],[2600,4100],[2600,6400]),
    wall('bath-north',['bath'],[550,6400],[2600,6400]),
    wall('entrance',['entry'],[2600,6400],[3700,6400]),
    wall('kitchen-north',['kitchen'],[3700,6400],[8850,6400]),
    wall('kitchen-corner',['kitchen'],[10000,5250],[8850,6400]),
    wall('kitchen-east',['kitchen'],[10000,3700],[10000,5250]),
    wall('living-east',['living'],[10000,1150],[10000,3700]),
    wall('living-corner',['living'],[8850,0],[10000,1150]),
    wall('living-south',['living'],[3700,0],[8850,0]),
    wall('landing-south',['landing'],loftPerimeter[0],[bedroomStartMm,0]),
    wall('landing-south-corner',['landing'],loftPerimeter[7],loftPerimeter[0]),
    wall('landing-west',['landing'],loftPerimeter[7],loftPerimeter[6]),
    wall('landing-north-corner',['landing'],loftPerimeter[6],loftPerimeter[5]),
    wall('landing-north',['landing'],loftPerimeter[5],[bedroomStartMm,upperDepthMm]),
    wall('bedroom-entry',['landing','bedroom'],[bedroomStartMm,0],[bedroomStartMm,upperDepthMm]),
    wall('bedroom-south',['bedroom'],[bedroomStartMm,0],loftPerimeter[1]),
    wall('bedroom-south-corner',['bedroom'],loftPerimeter[1],loftPerimeter[2]),
    wall('bedroom-east',['bedroom'],loftPerimeter[2],loftPerimeter[3]),
    wall('bedroom-north-corner',['bedroom'],loftPerimeter[3],loftPerimeter[4]),
    wall('bedroom-north',['bedroom'],[bedroomStartMm,upperDepthMm],loftPerimeter[4]),
    ...lookoutRails.map(railBase),
  ],
  openings:[
    opening('entrance',100,900),opening('hall-entry',125,850),opening('bath-entry',725,820),
    opening('hall-south',740,1550,750,1550),opening('bath-west',750,850,1550,750),
    opening('kitchen-north',3300,1450,900,1400),opening('kitchen-east',300,950,800,1500),
    opening('living-south',1180,3650,480,1850),
    opening('bedroom-entry',140,820),
    opening('bedroom-south',360,1450,750,1550),opening('bedroom-east',1450,1400,850,1450),
    opening('bedroom-north',640,1450,1120,1400),
    opening('landing-west',1950,900,1550,780),
  ],
  meshes:[
    staircase('stair-hall'),staircase('landing'),
    detail('living-platform','living',[0,0,0]),
    detail('loft-platform','bedroom',[0,0,0]),
    detail('lookout-platform','deck',[0,0,0],'loft-platform'),
    detail('lookout-rail','deck',[0,0,0]),
    detail('kitchen-window','kitchen',[7725,6400,900]),
    detail('loft-window','bedroom',[4065,4800,1120]),
  ],
};

function place(roomId,assetRevision,xMm,yMm,yawDeg=0,id=assetRevision) {
  return {id,roomId,assetRevision,xMm,yMm,yawDeg,zMm:0};
}
export function layout(alternate) {
  const seating=alternate ? [
    place('living','sofa',3000,630,180),
    place('living','coffee-table',3000,1880),
    place('living','chair',1330,2160,55),
  ] : [
    place('living','sofa',1330,1730,90),
    place('living','coffee-table',2700,1730,90),
    place('living','chair',3750,2850,-35),
  ];
  return {schemaVersion:1,geometryRevision:'sample-apartment',instances:[
    ...seating,place('living','hearth',5980,1980,-90),
    place('bedroom','bed',1400,3640),
    place('bedroom','nightstand',310,4330,0,'left-table'),
    place('bedroom','nightstand',2300,4050,0,'right-table'),
    place('bedroom','wardrobe',2410,1530,-90),
    place('bath','bath',635,1050,90),place('bath','basin',1760,1930),place('bath','toilet',1600,470,180),
    place('kitchen','kitchen',1800,2280),place('kitchen','table',4740,1300),
    ...[0,1,2,3].map(i=>place('kitchen','dining-chair',i%2?5110:4370,i<2?585:2015,i<2?180:0,'seat-'+i)),
    place('deck','bench',3460,4350),
    place('deck','planter',4750,4210,0,'north-planter'),
    place('deck','planter',4750,590,0,'south-planter'),
  ]};
}

// The comparison keys show the main floor, where both sofa layouts live.
// Leave the plain doorways clear and mark the jambs without inventing a swing.
const mainRooms=new Map(model.rooms.filter(room=>room.levelId==='main').map(room=>[room.id,room]));
function shell() {
  let walls='',windows='',jambs='';
  for(const {id,roomIds,startMm:[x,y],endMm:[x2,y2]} of model.walls) {
    if(!mainRooms.has(roomIds[0]))continue;
    const gap=model.openings.find(opening=>opening.wallId===id);
    walls+='M'+x+' '+(-y);
    if(gap) {
      const a=gap.offsetMm,b=a+gap.widthMm;
      const point=(along,across=0)=>x===x2 ? (x+across)+' '+(-y-along) : (x+along)+' '+(-y+across);
      walls+='L'+point(a)+'M'+point(b);
      if(gap.kind==='window') {
        for(const offset of [-70,70]) windows+='M'+point(a,offset)+'L'+point(b,offset);
      } else {
        for(const end of [a,b]) jambs+='M'+point(end,-135)+'L'+point(end,135);
      }
    }
    walls+='L'+x2+' '+(-y2);
  }
  const stairs='M255 -900H1905V-3550H255zM1080 -900V-3100'+
    Array.from({length:8},(_,i)=>`M255 ${-1010-i*270}H1905`).join('');
  return `<path d="${walls}" stroke-width="150" stroke-linecap="square"/><path d="${windows}" stroke-width="50"/><path d="${jambs}${stairs}" stroke-width="80"/>`;
}

// Simplified top views of the sample furniture, in millimetres about its anchor.
// At this scale the two seat cushions distinguish the sofa from the coffee table.
const symbols={
  sofa:'M-1200-470h2400v940h-2400zM-990 470v-700H990v700M0-230v700',
  chair:'M-410-390H410V390H-410zM-410-175H410',
  'coffee-table':'M-600-310H600V310H-600z',
  hearth:'M-825-195H825V195H-825zM-625 36H625',
  kitchen:'M-1700-320H1700V320H-1700zM-1020-320V320M-950-145h540v340h-540zM1020-320V320',
  table:'M-740-420H740V420H-740z',
  'dining-chair':'M-225-230H225V230H-225z',
  bath:'M-825-390H825V390H-825zM-480-245h960a245 245 0 0 1 0 490h-960a245 245 0 0 1 0-490z',
  basin:'M-400-250H400V250H-400z',
  toilet:'M-220-350H220V130a220 220 0 0 1-440 0z',
};

const outline=shell();
export function keyPlan(index) {
  const items=layout(index===1).instances.filter(item=>mainRooms.has(item.roomId)).map(({assetRevision,roomId,xMm,yMm,yawDeg})=>{
    const {originMm:[x,y]}=mainRooms.get(roomId);
    const rotate=yawDeg?' rotate('+(-yawDeg)+')':'';
    const seating=assetRevision==='sofa'||assetRevision==='chair';
    const accent=seating?' stroke="var(--plan-accent, var(--terracotta))" fill="var(--plan-accent, var(--terracotta))" fill-opacity=".28" stroke-width="100"':'';
    return `<path transform="translate(${x+xMm} ${-y-yMm})${rotate}" d="${symbols[assetRevision]}"${accent}/>`;
  });
  return `<svg class="key-plan" width="115" height="74" viewBox="-230 -6565 10460 6730" aria-hidden="true" focusable="false">
    <g fill="none" stroke="currentColor">${outline}<g stroke-width="72" stroke-linejoin="round">${items.join('')}</g></g>
  </svg>`;
}

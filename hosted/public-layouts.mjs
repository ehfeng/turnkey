// A synthetic one-bedroom flat in the same millimetre coordinates, catalog
// format and room-local placement frames as an ordinary project revision.
// Both the Worker’s SVG keys and the Three.js build read these same plans.
function room(id,name,x,y,right,top,finishId='oak') {
  return {id,name,levelId:'main',finishId,originMm:[x,y],polygonMm:[[x,y],[right,y],[right,top],[x,top]]};
}
function wall(id,roomIds,startMm,endMm) {
  return {id,roomIds,startMm,endMm,thicknessMm:120,heightMm:2650};
}
function opening(wallId,offsetMm,widthMm,sillMm=0,heightMm=2100) {
  return {id:wallId+'-opening',kind:sillMm?'window':'door',wallId,offsetMm,widthMm,sillMm,heightMm};
}

export const model={
  schemaVersion:1,
  levels:[{id:'main',name:'Main floor',elevationMm:0}],
  finishes:[{id:'oak',color:'#c8aa86'},{id:'tile',color:'#adc1c1'}],
  rooms:[
    room('living','Living room',3700,0,10000,3700),
    room('kitchen','Kitchen & dining',3700,3700,10000,6400),
    room('bedroom','Bedroom',0,0,3700,4100),
    room('bath','Bathroom',0,4100,2600,6400,'tile'),
    room('entry','Entry',2600,4100,3700,6400),
  ],
  walls:[
    wall('bedroom-south',['bedroom'],[0,0],[3700,0]),
    wall('bedroom-west',['bedroom'],[0,0],[0,4100]),
    wall('bedroom-east',['bedroom','living'],[3700,0],[3700,3700]),
    wall('bedroom-return',['bedroom','kitchen'],[3700,3700],[3700,4100]),
    wall('bedroom-entry',['bedroom','entry'],[2600,4100],[3700,4100]),
    wall('bath-south',['bath','bedroom'],[0,4100],[2600,4100]),
    wall('bath-west',['bath'],[0,4100],[0,6400]),
    wall('bath-entry',['bath','entry'],[2600,4100],[2600,6400]),
    wall('bath-north',['bath'],[0,6400],[2600,6400]),
    wall('entrance',['entry'],[2600,6400],[3700,6400]),
    wall('kitchen-north',['kitchen'],[3700,6400],[10000,6400]),
    wall('kitchen-east',['kitchen'],[10000,3700],[10000,6400]),
    wall('living-east',['living'],[10000,0],[10000,3700]),
    wall('living-south',['living'],[3700,0],[10000,0]),
  ],
  openings:[
    opening('entrance',100,900),opening('bedroom-entry',125,850),opening('bath-entry',725,820),
    opening('bedroom-south',750,2100,750,1550),opening('bath-west',750,850,1550,750),
    opening('kitchen-north',4020,1550,900,1400),opening('kitchen-east',460,1680,800,1500),
    opening('living-south',1180,3650,480,1850),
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
    ...seating,place('living','console',5980,1770,-90),
    place('bedroom','bed',1160,2040,90),
    place('bedroom','nightstand',345,850,90,'left-table'),
    place('bedroom','nightstand',345,3230,90,'right-table'),
    place('bedroom','wardrobe',3300,1610,-90),
    place('bath','bath',500,1150,90),place('bath','basin',1760,1930),place('bath','toilet',1600,470,180),
    place('kitchen','kitchen',1800,2280),place('kitchen','table',4740,1300),
    ...[0,1,2,3].map(i=>place('kitchen','dining-chair',i%2?5110:4370,i<2?585:2015,i<2?180:0,'seat-'+i)),
  ]};
}

// The apartment has axis-aligned walls and at most one opening per wall.
// Leave the plain doorways clear and mark the jambs without inventing a swing.
function shell() {
  let walls='',windows='',jambs='';
  for(const {id,startMm:[x,y],endMm:[x2,y2]} of model.walls) {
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
  return `<path d="${walls}" stroke-width="150" stroke-linecap="square"/><path d="${windows}" stroke-width="50"/><path d="${jambs}" stroke-width="80"/>`;
}

// Simplified top views of the sample furniture, in millimetres about its anchor.
// At this scale the two seat cushions distinguish the sofa from the coffee table.
const symbols={
  sofa:'M-1200-470h2400v940h-2400zM-990 470v-700H990v700M0-230v700',
  chair:'M-410-390H410V390H-410zM-410-175H410',
  'coffee-table':'M-600-310H600V310H-600z',
  console:'M-825-195H825V195H-825z',
  bed:'M-850-1050H850V1050H-850zM-850-460H850M0-1050v590M-850 620H850',
  nightstand:'M-230-210H230V210H-230z',
  wardrobe:'M-900-300H900V300H-900zM0-300V300',
  kitchen:'M-1700-320H1700V320H-1700zM-1020-320V320M-950-145h540v340h-540zM1020-320V320',
  table:'M-740-420H740V420H-740z',
  'dining-chair':'M-225-230H225V230H-225z',
  bath:'M-825-390H825V390H-825zM-480-245h960a245 245 0 0 1 0 490h-960a245 245 0 0 1 0-490z',
  basin:'M-400-250H400V250H-400z',
  toilet:'M-220-350H220V130a220 220 0 0 1-440 0z',
};

const outline=shell();
export function keyPlan(index) {
  const items=layout(index===1).instances.map(({assetRevision,roomId,xMm,yMm,yawDeg})=>{
    const {originMm:[x,y]}=model.rooms.find(room=>room.id===roomId);
    const rotate=yawDeg?' rotate('+(-yawDeg)+')':'';
    const seating=assetRevision==='sofa'||assetRevision==='chair';
    const accent=seating?' stroke="var(--plan-accent, var(--terracotta))" fill="var(--plan-accent, var(--terracotta))" fill-opacity=".28" stroke-width="100"':'';
    return `<path transform="translate(${x+xMm} ${-y-yMm})${rotate}" d="${symbols[assetRevision]}"${accent}/>`;
  });
  return `<svg class="key-plan" width="115" height="74" viewBox="-230 -6565 10460 6730" aria-hidden="true" focusable="false">
    <g fill="none" stroke="currentColor">${outline}<g stroke-width="72" stroke-linejoin="round">${items.join('')}</g></g>
  </svg>`;
}

// A synthetic one-bedroom flat in the same millimetre coordinates, catalog
// format and room-local placement frames as an ordinary project revision.
import {createHash} from 'node:crypto';
import {Box3,Vector3} from 'three';
import {validateProjectModel} from '../shared/project-model.mjs';
import {sampleFurniture} from './public-furniture.mjs';

function room(id,name,x,y,right,top,finishId='oak') {
  return {id,name,levelId:'main',finishId,originMm:[x,y],polygonMm:[[x,y],[right,y],[right,top],[x,top]]};
}
function wall(id,roomIds,startMm,endMm) {
  return {id,roomIds,startMm,endMm,thicknessMm:120,heightMm:2650};
}
function opening(wallId,offsetMm,widthMm,sillMm=0,heightMm=2100) {
  return {id:wallId+'-opening',kind:sillMm?'window':'door',wallId,offsetMm,widthMm,sillMm,heightMm};
}

const model={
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
function layout(alternate) {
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

// Build once alongside the Worker. Package the self-contained Three.js
// documents together so the public example needs no project or asset service.
export function sampleApartment() {
  const blobs={};
  const assets=Object.entries(sampleFurniture()).map(([id,object])=>{
    const bounds=new Box3().setFromObject(object);
    const size=bounds.getSize(new Vector3()).multiplyScalar(1000).round();
    const center=bounds.getCenter(new Vector3()).multiplyScalar(1000).round();
    const document=object.toJSON();
    const sha256=createHash('sha256').update(JSON.stringify(document)).digest('hex');
    blobs[sha256]=document;
    return {id,name:id.replaceAll('-',' '),sha256,format:'three-object-json',
      widthMm:size.x,depthMm:size.z,heightMm:size.y,offsetMm:[center.x,-center.z]};
  });
  const catalog={schemaVersion:1,assets},design=layout(false),alternate=layout(true);
  for(const option of [design,alternate])validateProjectModel(model,{},option,catalog);
  return {state:{model,catalog,design},alternate,blobs};
}

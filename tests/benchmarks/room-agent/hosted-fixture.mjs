import {pieces,roomId} from './complex-fixture.mjs';

// Use the same five measured pieces as the local experiment. The tested
// project is empty before initialization. No assets or existing plans needed.
export function hostedFixture() {
  const polygonMm=[[0,0],[7800,0],[7800,6600],[0,6600]];
  const levelId='patio';
  return {
    model:{schemaVersion:1,placementValidationVersion:1,
      levels:[{id:levelId,name:'Garden',elevationMm:0}],
      rooms:[{id:roomId,name:'Sunroom',levelId,originMm:[0,0],polygonMm}],
      walls:polygonMm.map((startMm,i)=>({id:'wall-'+i,roomIds:[roomId],startMm,
        endMm:polygonMm[(i+1)%polygonMm.length],heightMm:2600,thicknessMm:120})),
      openings:[]},
    catalog:{assets:pieces.map(([id,widthMm,depthMm])=>({
      id:id+'-asset',name:id,widthMm,depthMm,heightMm:800,placementEnvelope:{
        support:'floor',minMm:[-widthMm/2,-depthMm/2,0],maxMm:[widthMm/2,depthMm/2,800]}}))},
    design:{schemaVersion:1,geometryRevision:'garden-1',instances:pieces.map(([id,,,xMm,yMm])=>({
      roomId,id,assetRevision:id+'-asset',xMm,yMm,yawDeg:0,zMm:0}))},
  };
}

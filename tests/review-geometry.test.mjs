import test from 'node:test';
import assert from 'node:assert/strict';
import {clearSpan,floorAnchorZ,footprint,footprintDimensions,levelWallData,reviewLengths,roomFaces,wallPoint} from '../preview/review-geometry.mjs';

test('floor height uses the lowest measured solid within the product envelope',()=>{
  const asset={placementEnvelope:{minMm:[-50,-50,-20],maxMm:[50,50,500]}};
  assert.equal(floorAnchorZ(asset),20);
  asset.placementEnvelope.solids=[{minMm:[-10,-10,15]},{minMm:[-5,-5,0]}];
  assert.equal(floorAnchorZ(asset),0);
  assert.equal(floorAnchorZ({}),0);
});

test('the plan derives an off-center footprint from an envelope in a rotated room',()=>{
  const asset={id:'cart',placementEnvelope:{support:'floor',minMm:[-200,20,-10],maxMm:[600,420,500]}};
  const room={id:'atelier',levelId:'loft',originMm:[1500,0],yawDeg:90};
  const item={roomId:room.id,xMm:1000,yMm:500,zMm:10,yawDeg:90,assetRevision:asset.id};
  assert.deepEqual(footprintDimensions(asset),{widthMm:800,depthMm:400,offsetMm:[200,220]});
  const points=footprint({catalog:{assets:[asset]}},room,item);
  assert.deepEqual(points.map(p=>p.map(Math.round)),[[1200,980],[400,980],[400,580],[1200,580]]);
  const outline=[[0,-1],[1,0],[0,1],[-1,0]];
  const custom=footprint({catalog:{assets:[asset]}},room,item,outline);
  assert.deepEqual(custom.map(p=>p.map(Math.round)),[[800,980],[400,780],[800,580],[1200,780]]);
});

test('explicit footprint measurements override envelope defaults independently',()=>{
  const placementEnvelope={support:'floor',minMm:[-200,0,0],maxMm:[200,240,550]};
  const dimensions={widthMm:450,depthMm:250,offsetMm:[5,90]};
  assert.deepEqual(footprintDimensions({...dimensions,placementEnvelope}),dimensions);
  assert.deepEqual(footprintDimensions({widthMm:450,placementEnvelope}),{widthMm:450,depthMm:240,offsetMm:[0,120]});
  assert.deepEqual(footprintDimensions({widthMm:450,depthMm:250}),{...dimensions,offsetMm:[0,0]});
  assert.equal(footprintDimensions({widthMm:450}),null);
  assert.equal(footprintDimensions(undefined),null);
});

test('only a door over continuous measured floor lets the hover guide reach the next wall',()=>{
  const rooms=[{id:'workshop',levelId:'terrace',polygonMm:[[50,0],[1950,0],[1950,2900],[50,2900]]},
    {id:'annex',levelId:'terrace',polygonMm:[[2050,0],[3950,0],[3950,2900],[2050,2900]]}];
  const walls=[0,2000,4000].map((x,i)=>({id:'w'+i,roomIds:i===1?rooms.map(r=>r.id):[rooms[i/2].id],
    startMm:[x,0],endMm:[x,2900],heightMm:2600,thicknessMm:100}));
  const state={model:{rooms,walls,openings:[{id:'passage',kind:'door',wallId:'w1',offsetMm:1000,widthMm:900,sillMm:0,heightMm:2000}]}};
  const data=levelWallData(state,'terrace');
  assert.deepEqual(clearSpan(data,[600,1300],[1,0]),[[50,1300],[3950,1300]]);
  assert.deepEqual(clearSpan(data,[600,800],[1,0]),[[50,800],[1950,800]]);
  assert.equal(clearSpan(data,[600,1300],[0,1]),null);
  rooms[1].polygonMm=[[2350,0],[3950,0],[3950,2900],[2350,2900]];
  assert.equal(clearSpan(levelWallData(state,'terrace'),[600,1300],[1,0]),null);
});

test('a partition has opposing room-local coordinates and a shared opening',()=>{
  const rooms=[{id:'west',originMm:[0,0],polygonMm:[[0,0],[1950,0],[1950,3000],[0,3000]]},
    {id:'east',originMm:[4000,3000],yawDeg:180,polygonMm:[[2050,0],[4000,0],[4000,3000],[2050,3000]]}];
  const wall={id:'partition',roomIds:['west','east'],startMm:[2000,0],endMm:[2000,3000],thicknessMm:100,heightMm:2400};
  const state={model:{rooms,walls:[wall],openings:[{id:'entry',wallId:wall.id,offsetMm:0,widthMm:800,sillMm:0,heightMm:2050}]}};
  const [west,east]=rooms.map(r=>roomFaces(state,r)[0]);
  assert.deepEqual(west.startMm,[1950,3000]);assert.deepEqual(west.endMm,[1950,0]);
  assert.deepEqual(east.endMm.map(Math.round),[1950,0]);assert.equal(wallPoint(west,2400,1200),null);
  assert.equal(wallPoint(east,600,1200),null);assert.equal(wallPoint(west,600,1200).xyz[1],2400);
  assert.equal(west.id,'partition');
});

test('review measurements use model millimetres unless a project chooses inches',()=>{
  assert.equal(reviewLengths().dimension(762),'762 mm');
  assert.equal(reviewLengths('in').dimension(762),'2′ 6″');
  for (const unit of ['mm','in']) {
    const lengths=reviewLengths(unit);
    assert.equal(lengths.input(762) * lengths.mmPerUnit,762);
  }
});

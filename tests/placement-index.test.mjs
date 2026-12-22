import assert from 'node:assert/strict';
import test from 'node:test';
import { placementRelationships } from '../shared/placement-geometry.mjs';
import { roomToLevel } from '../shared/project-model.mjs';

const polygonMm=[[-20000,-20000],[20000,-20000],[20000,20000],[-20000,20000]];
const rooms=new Map([
  ['studio',{levelId:'ground',polygonMm}],
  ['bay',{levelId:'ground',polygonMm,originMm:[2000,-2000],yawDeg:90}],
  ['attic',{levelId:'upper',polygonMm}],
]);
const asset=(dx,dy)=>({placementEnvelope:{support:'floor',minMm:[-dx,-dy,0],maxMm:[dx,dy,750]}});
const assets=new Map([['block',asset(500,350)],['rail',asset(3000,100)],['long',asset(1e12,100)]]);
const place=(id,xMm,yMm,options={})=>({id,roomId:'studio',assetRevision:'block',xMm,yMm,zMm:0,yawDeg:0,...options});
const wall=(id,x,levelId='ground')=>({id,levelId,roomIds:[],startMm:[x,-12000],endMm:[x,12000],heightMm:3000,thicknessMm:100});
function check(instances,walls=[],openings=new Map()) {
  return placementRelationships({design:{instances},assets,rooms,roomToLevel,openings,
    walls:new Map(walls.map(w=>[w.id,w]))});
}

test('grid matches exhaustive placement and first-wall checks in original order',()=>{
  // Reverse and interleave positions so grid traversal order differs from input order.
  const instances=Array.from({length:160},(_,i)=>place('item-'+i,
    ((53*i)%49-24)*333,((13*i)%23-11)*200,{roomId:i%5?'studio':'attic'}));
  const walls=Array.from({length:60},(_,i)=>wall('wall-'+i,((47*i)%60-30)*300,i%3?'ground':'upper'));
  const expected=[];
  for (const [i,a] of instances.entries()) {
    for (const w of walls) {
      if (rooms.get(a.roomId).levelId!==w.levelId) continue;
      const depth=Math.min(750,550-Math.abs(a.xMm-w.startMm[0]));
      if (depth>1) {
        expected.push(['wall_penetration',a.id,w.id,depth]);
        break;
      }
    }
    for (const b of instances.slice(0,i)) {
      if (a.roomId!==b.roomId) continue;
      const depth=Math.min(750,1000-Math.abs(a.xMm-b.xMm),700-Math.abs(a.yMm-b.yMm));
      if (depth>1) expected.push(['solid_overlap',a.id,b.id,depth]);
    }
  }
  assert.deepEqual(check(instances,walls).map(p=>[p.kind,p.entities[0].id,p.entities[2].id,p.penetrationMm]),expected);
});

test('rotated placements cross rooms and cells, ignoring other levels and empty corners of the bounds',()=>{
  const issues=check([
    place('right',3600,-400),place('left',400,-3600),place('corner',400,-400),
    place('upstairs',3600,-400,{roomId:'attic'}),
    place('diagonal',0,0,{roomId:'bay',assetRevision:'rail',yawDeg:-45}),
  ]);
  assert.deepEqual(issues.map(p=>[p.kind,p.roomId,p.otherRoomId,p.entities[2].id]),[
    ['solid_overlap','bay','studio','right'],['solid_overlap','bay','studio','left'],
  ]);
  for (const issue of issues) assert.ok(Math.abs(issue.penetrationMm-(100+850/Math.SQRT2))<1e-9);
});

test('1 mm contact tolerance is retained across openings, height intervals and adjacent placements',()=>{
  const partition=wall('partition',0);
  const gap=heightMm=>new Map([['partition',[{offsetMm:11000,widthMm:2000,sillMm:0,heightMm}]]]);
  const items=[place('a',0,0),place('b',999,0)];
  assert.deepEqual(check(items,[partition],gap(749)),[]);
  const issues=check([items[0],place('b',998.75,0)],[partition],gap(748.5));
  assert.deepEqual(issues.map(p=>[p.kind,p.penetrationMm,p.toleranceMm]),[
    ['wall_penetration',1.5,1],['solid_overlap',1.25,1],
  ]);
});

test('oversized walls and placements participate in both directions without enumerating their extents',()=>{
  const span={...wall('span',0),startMm:[-1e12,0],endMm:[1e12,0]};
  const instances=[place('east',12000,0),place('beam',0,0,{assetRevision:'long'}),place('west',-12000,0)];
  const issues=check(instances,[span]);
  assert.deepEqual(issues.map(p=>[p.entities[0].id,p.entities[2].id,p.penetrationMm]),[
    ['east','span',400],['beam','span',150],['beam','east',450],
    ['west','span',400],['west','beam',450],
  ]);
  // The cell coordinate is too large for an increment by one to advance.
  assert.deepEqual(check([place('far',1e30,0)]),[]);
});

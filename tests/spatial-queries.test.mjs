import assert from 'node:assert/strict';
import test from 'node:test';
import {queryGeometry,spatialDiagnostics} from '../shared/spatial-queries.mjs';

const box=(x0,x1,y0=-100,y1=100)=>({minMm:[x0,y0,0],maxMm:[x1,y1,600]});
const item=(id,xMm,yMm,extra={})=>({id,roomId:'studio',assetRevision:'seat',xMm,yMm,zMm:0,yawDeg:0,...extra});
const wall={id:'facade',roomIds:['studio'],startMm:[0,0],endMm:[5000,0],thicknessMm:120,heightMm:3000};
const door={id:'door',kind:'door',wallId:wall.id,offsetMm:1000,widthMm:800,sillMm:0,heightMm:2100};
const pane={id:'pane',kind:'window',wallId:wall.id,offsetMm:3000,widthMm:1000,sillMm:900,heightMm:1100};
const fixture=()=>({
  model:{
    rooms:[{id:'studio',levelId:'quay'},{id:'annex',levelId:'quay',originMm:[1000,1000],yawDeg:90},
      {id:'upstairs',levelId:'attic'}],
    walls:[structuredClone(wall)],openings:structuredClone([pane,door]),
  },
  catalog:{assets:[{id:'seat',placementEnvelope:{support:'floor',...box(-200,200)}}]},
  design:{instances:[]},
});
const clearance=(state,instanceIds=['a','b'])=>queryGeometry(state,{type:'clearance',instanceIds});
const runs=(state,bottomMm,topMm)=>queryGeometry(state,{type:'wall_runs',wallId:wall.id,bottomMm,topMm});

test('clearance uses level coordinates, both rotations and true diagonal corner distance',()=>{
  const state=fixture();
  // The annex pose projects to (1200,1100) at zero level yaw. Gaps are 300 and 400 mm.
  state.design.instances=[item('a',500,500),item('b',100,-200,{roomId:'annex',yawDeg:-90,zMm:2500})];
  assert.equal(clearance(state).distanceMm,500);
  assert.equal(clearance(state,['b','a']).distanceMm,500);
  const offset=700/Math.sqrt(2);
  state.design.instances=[item('a',0,0,{yawDeg:45}),item('b',offset,offset,{yawDeg:45})];
  assert.ok(Math.abs(clearance(state).distanceMm-300)<1e-7);
  // Neither corner lies inside the other rectangle. Their projections still intersect.
  state.design.instances=[item('a',500,500),item('b',500,500,{yawDeg:90,zMm:2000})];
  assert.equal(clearance(state).distanceMm,0);
});

test('clearance measures the nearest solid, including offsets and empty space between solids',()=>{
  const state=fixture();
  state.catalog.assets.push({id:'frame',placementEnvelope:{support:'floor',...box(-1000,1000),
    solids:[box(-1000,-800),box(700,1000)]}});
  state.design.instances=[item('a',1500,800),item('b',1500,800,{assetRevision:'frame'})];
  assert.equal(clearance(state).distanceMm,500);
  state.design.instances[0].xMm=2000;
  assert.equal(clearance(state).distanceMm,0);
  state.design.instances[0].xMm=1999.9;
  assert.ok(Math.abs(clearance(state).distanceMm-0.1)<1e-7);
});

test('unknown or unmeasured geometry never counts as a clear gap',()=>{
  const state=fixture();
  state.design.instances=[item('a',500,500),item('b',500,500,{roomId:'upstairs'})];
  for (const ids of [['a','b'],['a','a'],['a','unknown']]) assert.equal(clearance(state,ids).status,'unknown');
  state.design.instances[1].roomId='studio';
  state.catalog.assets[0]={id:'seat',widthMm:400,depthMm:200};
  assert.equal(clearance(state).status,'unknown');
  assert.deepEqual(spatialDiagnostics(state).map(d=>d.kind),['missing_placement_geometry','missing_placement_geometry']);
  state.model.rooms[0].polygonMm=null;
  assert.equal(spatialDiagnostics(state)[0].kind,'incomplete_geometry');
});

test('wall runs subtract the union of cuts across a height band, retaining touching ends',()=>{
  const state=fixture();
  state.model.openings.push({...pane,id:'transom',offsetMm:1100,widthMm:1100,sillMm:2100,heightMm:500});
  const spans=(lo,hi)=>runs(state,lo,hi).runs.map(r=>[r.startMm,r.endMm,r.lengthMm]);
  assert.deepEqual(spans(0,900),[[0,1000,1000],[1800,5000,3200]]);
  assert.deepEqual(spans(900,2100),[[0,1000,1000],[1800,3000,1200],[4000,5000,1000]]);
  assert.deepEqual(spans(2000,2500),[[0,1000,1000],[2200,5000,2800]]);
  assert.deepEqual(spans(2600,3000),[[0,5000,5000]]);
  for (const band of [[0,0],[300,100],[-10,100],[2000,3001]]) assert.equal(runs(state,...band).status,'unknown');
  assert.equal(queryGeometry(state,{type:'wall_runs',wallId:'absent',bottomMm:0,topMm:100}).status,'unknown');
  state.model.walls[0].endMm=[2500,0];
  assert.equal(runs(state,0,2000).status,'unknown');
});

test('wall relationships expose only the recorded IDs for the named wall',()=>{
  const state=fixture();
  state.model.walls[0].roomIds.push('annex');
  state.model.walls[0].boundaryAttachments=[{id:'south-edge',sourceRef:'private evidence'}];
  state.design.instances=[item('mirror',100,60,{wallMount:{wallId:wall.id,side:'left'}}),item('seat',900,900)];
  assert.deepEqual(queryGeometry(state,{type:'relationships',wallId:wall.id}),{
    status:'measured',wallId:wall.id,roomIds:['studio','annex'],openingIds:['pane','door'],
    attachmentIds:['south-edge'],mountedInstanceIds:['mirror'],
  });
});

test('warn at both threshold faces, ignoring jamb contact, unrelated levels and the space above the door',()=>{
  const state=fixture();
  state.design.instances=[item('flush',1300,160),item('back',1200,-161),item('clear',1200,162),
    item('jamb',800,160),item('over',1500,160,{zMm:2100}),item('up',1500,160,{roomId:'upstairs'}),
    item('through',1300,0,{yawDeg:45}),item('window',3500,160,{zMm:950})];
  const issues=spatialDiagnostics(state);
  assert.deepEqual(issues.map(issue=>issue.entities[0].id),['flush','back','through']);
  assert.ok(issues.every(issue=>issue.kind==='blocked_doorway' && issue.entities[1].id===door.id));
});

test('crossing walls warn only about solid parts that intrude into an opening on their own level',()=>{
  const state=fixture();
  const crossing={...wall,id:'partition',startMm:[1300,-500],endMm:[1300,500]};
  state.model.walls.push(crossing,{...crossing,id:'attic',roomIds:['upstairs']},
    {...crossing,id:'below-sill',startMm:[3500,-500],endMm:[3500,500],heightMm:900});
  const warnings=spatialDiagnostics(state);
  assert.equal(warnings.length,1);
  assert.equal(warnings[0].kind,'wall_crosses_opening');
  assert.deepEqual(warnings[0].entities.map(e=>e.id),['partition','door','facade']);
  state.model.openings.push({...door,id:'arch',wallId:'partition',offsetMm:100});
  assert.deepEqual(spatialDiagnostics(state),[]);
});

test('large results explicitly indicate truncation',()=>{
  const state=fixture();
  state.design.instances=Array.from({length:105},(_,i)=>item('item-'+i,1300,160));
  const warnings=spatialDiagnostics(state);
  assert.equal(warnings.length,100);
  assert.equal(warnings.at(-1).kind,'diagnostics_truncated');
  state.model.openings=Array.from({length:110},(_,i)=>({...door,id:'cut-'+i,offsetMm:i*40+10,widthMm:10}));
  const result=runs(state,0,900);
  assert.equal(result.runs.length,100);
  assert.equal(result.truncated,true);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createHouseModelScene,viewAssetRevisions} from '../lib/house-model.mjs';
import {comparisonScene,comparisonRoomId} from '../server/comparison-scene.mjs';
import {comparisonWallPose} from '../preview/comparison-wall-pose.mjs';

const roomId='private-atelier', levelId='private-loft', assetRevision='a'.repeat(64);
const hidden='https://private.example/photos';
function revision(xMm=0) {
  const second='private-office';
  return {state:{
    records:{notes:hidden},boards:{'private-board':{}},source:{script:'<script>private()</script>'},
    model:{
      schemaVersion:1,levels:[{id:levelId,name:hidden,elevationMm:2500}],
      rooms:[
        {id:roomId,name:hidden,levelId,originMm:[2000,1000],yawDeg:90,polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]},
        {id:second,name:hidden,levelId,finishId:'private-rug',polygonMm:[[4000,0],[7200,0],[7200,3000],[4000,3000]]},
      ],
      walls:[
        {id:'private-front',roomIds:[roomId,second],startMm:[0,0],endMm:[7200,0],heightMm:2600,thicknessMm:120,
          finishId:'private-paint',boundaryAttachments:[
            {roomId,fromMm:0,toMm:4000,sourceRef:hidden},{roomId:second,fromMm:4000,toMm:7200,sourceRef:hidden},
          ]},
        {id:'private-rear',roomIds:[second],startMm:[4000,3000],endMm:[7200,3000],heightMm:2600,thicknessMm:120},
      ],
      openings:[1000,5100].map(offsetMm=>({id:'private-pane'+offsetMm,kind:'window',wallId:'private-front',
        offsetMm,widthMm:800,sillMm:900,heightMm:900})),
      finishes:[{id:'private-paint',color:'#8899AA',notes:hidden},{id:'private-rug',color:'#111222'}],
      meshes:[{id:'private-shell',roomId,assetRevision,editableParameters:[hidden]}],
    },
    design:{schemaVersion:1,geometryRevision:hidden,instances:[
      {id:'private-stool',roomId,xMm,yMm:0,zMm:0,yawDeg:0,assetRevision},
      {id:'private-chair',roomId:second,xMm:5800,yMm:1200,zMm:0,yawDeg:0,assetRevision:'private-legacy'},
    ]},
    catalog:{assets:[
      {id:assetRevision,name:hidden,sha256:assetRevision,url:hidden,
        placementEnvelope:{support:'floor',minMm:[-250,-200,0],maxMm:[250,200,800],notes:hidden}},
      {id:'private-legacy',widthMm:600,depthMm:400,heightMm:500,offsetMm:[30,0]},
    ]},
  }};
}

test('the room card renders both saved placements using only anonymous geometry and measured boxes',t=>{
  const a=revision(), b=revision(900),original=structuredClone(a);
  const pair=comparisonScene(a,b,roomId);
  assert.equal(comparisonRoomId,'room');
  assert.deepEqual(a,original);
  assert.doesNotMatch(JSON.stringify(pair),/private|https:|<script>|a{64}|#111222|5100|5800/);
  const scene=createHouseModelScene({THREE});
  t.after(()=>scene.dispose());
  for (const [index,{model,design,catalog}] of pair.entries()) {
    assert.equal(model.rooms.length,1);
    assert.deepEqual(model.walls.map(row=>row.roomIds),[[comparisonRoomId]]);
    assert.equal(model.openings.length,1);
    assert.equal(catalog.assets.length,1);
    assert.equal(catalog.assets[0].format,'turnkey-measured-box');
    assert.deepEqual([...viewAssetRevisions(model,design,comparisonRoomId)],[catalog.assets[0].id]);
    const root=scene.update(model,{roomId:comparisonRoomId,design,catalog});
    assert.deepEqual(root.userData.unavailableAssetIds,[]);
    const item=root.getObjectByName('furniture:'+design.instances[0].id);
    assert.equal(item.children[0].geometry.type,'BoxGeometry');
    assert.ok(item.position.distanceTo(new THREE.Vector3(2,2.5,index?-1.9:-1))<1e-9);
  }
});

test('paint alone is visible in 3D even with identical floor plans',()=>{
  const a=revision(), b=revision();
  b.state.model.finishes[0].color='#cc5544';
  const pair=comparisonScene(a,b,roomId);
  assert.deepEqual(pair.map(({model})=>model.finishes[0].color),['#8899aa','#cc5544']);
  assert.deepEqual(pair[0].model.walls,pair[1].model.walls);
  assert.deepEqual(comparisonWallPose(pair,comparisonRoomId,40).target,[3.6,3.8,-.06]);
});

test('comparison framing follows one repainted wall after its aliases change',()=>{
  const before=revision(), after=revision();
  const wall=after.state.model.walls.shift();
  after.state.model.walls.push({...wall,finishId:'private-rug'});
  const frame=next=>comparisonWallPose(comparisonScene(before,next),undefined,40);
  const pose=frame(after);
  assert.deepEqual(pose.target,[3.6,3.8,-.06]);
  assert.ok(pose.position[2]<pose.target[2] && pose.position[2]>-3);
  const assigned=structuredClone(before);
  assigned.state.model.walls[0].finishId='private-rug';
  assert.deepEqual(frame(assigned),pose);
  for (const otherChange of [
    state=>{state.design.instances[1].xMm+=300;},
    state=>{state.model.openings[1].widthMm+=100;},
    state=>{state.model.rooms[1].finishId='private-paint';},
    state=>{state.model.walls[0].finishId='private-rug';},
    state=>{state.model.walls[1].heightMm+=200;},
  ]) {
    const mixed=structuredClone(after);
    otherChange(mixed.state);
    assert.equal(frame(mixed),undefined,otherChange.toString());
  }
});

test('a supported item and a wall fixture retain their measured anchors through local aliases',()=>{
  const a=revision(), b=revision();
  for (const {state:{catalog,design}} of [a,b]) {
    catalog.assets.push(
      {id:'private-bowl',widthMm:100,depthMm:100,heightMm:50},
      {id:'private-lamp',placementEnvelope:{support:'wall',minMm:[-50,0,0],maxMm:[50,100,100]}},
    );
    design.instances.push(
      {id:'private-top',roomId,assetRevision:'private-bowl',xMm:0,yMm:0,zMm:800,yawDeg:0,supportInstanceId:'private-stool'},
      {id:'private-light',roomId,assetRevision:'private-lamp',xMm:-940,yMm:-800,zMm:1400,yawDeg:-90,
        wallMount:{wallId:'private-front',side:'left'}},
    );
  }
  b.state.design.instances.at(-1).zMm=1500;
  const pair=comparisonScene(a,b,roomId);
  for (const {model,design:{instances}} of pair) {
    assert.equal(instances[1].supportInstanceId,instances[0].id);
    assert.deepEqual(instances[2].wallMount,{wallId:model.walls[0].id,side:'left'});
  }
});

test('whole-home comparisons include both rooms and old catalog dimensions, while room previews stay scoped',()=>{
  const a=revision(), b=revision();
  b.state.design.instances[1].xMm+=300;
  assert.equal(comparisonScene(a,b,roomId),undefined);
  const pair=comparisonScene(a,b);
  assert.equal(pair[0].model.rooms.length,2);
  assert.equal(pair[0].model.openings.length,2);
  assert.deepEqual(pair[0].catalog.assets[1].placementEnvelope,{support:'floor',minMm:[-270,-200,0],maxMm:[330,200,500]});
  assert.deepEqual(pair.map(state=>state.design.instances[1].xMm),[5800,6100]);
  assert.doesNotMatch(JSON.stringify(pair),/private|https:|<script>|a{64}/);
});

test('decline both sides for missing, invalid or misleading geometry',()=>{
  const a=revision();
  for (const change of [
    b=>{b.completeness='source-only';},
    b=>{delete b.state.model;},
    b=>{b.state.model.rooms[0].polygonMm=null;},
    b=>{b.state.model.finishes[0].color=hidden;},
    b=>{b.state.design.instances[0].yawDeg=hidden;},
    b=>{b.state.model.walls[0].startMm=[0,hidden];},
    b=>{delete b.state.catalog.assets[0].placementEnvelope;},
    b=>{b.state.catalog.assets[0].placementEnvelope.maxMm=[1,1,0];},
  ]) {
    const b=revision(900);
    change(b);
    assert.equal(comparisonScene(a,b,roomId),undefined,change.toString());
  }
  const b=revision();
  b.state.model.rooms[0].name='new name';
  b.state.model.meshes[0].assetRevision='changed';
  assert.equal(comparisonScene(a,b,roomId),undefined);
});

test('the 80 KiB limit applies to both scenes together after room filtering',()=>{
  const a=revision(), b=revision(900);
  for (const {state:{model}} of [a,b]) {
    for (let i=0;i<430;i++) model.walls.push({...model.walls[1],id:'extra'+i,startMm:[4000,3001+i]});
  }
  assert.ok(comparisonScene(a,b)===undefined);
  const oneLargeSide=comparisonScene(a,revision(900));
  const bytes=Buffer.byteLength(JSON.stringify(oneLargeSide));
  assert.ok(bytes>40*1024 && bytes<80*1024);
  const scoped=comparisonScene(a,b,roomId);
  assert.ok(Buffer.byteLength(JSON.stringify(scoped))<=80*1024);
});

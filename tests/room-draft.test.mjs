import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {createHouseModelScene,viewAssetRevisions} from '../lib/house-model.mjs';
import {compileSourceScene,digest} from '../server/authoring-scene.mjs';
import {draftRoomInputs} from '../server/draft-room.mjs';

function fixture() {
  const blobs=new Map(),files=new Map(),parts=[];
  function asset(name,object=new THREE.Group()) {
    object.name=name;
    object.updateMatrixWorld(true);
    const bytes=Buffer.from(JSON.stringify(object.toJSON())),hash=digest(bytes);
    blobs.set(hash,bytes);
    return hash;
  }
  const lights=new THREE.Group();
  for(const roomId of ['kiln','weave']) {
    const child=new THREE.Group();
    child.userData={roomId};
    lights.add(child);
  }
  const room=(id,x)=>({id,name:id,levelId:'studio',polygonMm:[[x,0],[x+4000,0],[x+4000,4000],[x,4000]]});
  const rooms=[room('kiln',0),room('weave',4000)];
  const wall={id:'divider',roomIds:['kiln','weave'],startMm:[4000,0],endMm:[4000,4000],heightMm:2700,thicknessMm:100};
  const door={id:'passage',kind:'door',wallId:wall.id,offsetMm:500,sillMm:0,widthMm:850,heightMm:2100};
  const wallFrame={startMm:wall.startMm,endMm:wall.endMm,thicknessMm:wall.thicknessMm};
  const mesh=(id,fields)=>({id,assetRevision:fields.assetRevision??asset(id),editableParameters:[],...fields});
  const level={levelId:'studio'};
  const meshes=[
    mesh('mural',{roomId:'kiln'}),mesh('loom',{roomId:'weave'}),mesh('fan',{levelId:'upper'}),
    mesh('lights',{...level,assetRevision:asset('lights',lights)}),mesh('rack',level),
    mesh('screen',{roomId:'weave',replaces:{group:'walls',id:wall.id,record:wall,openings:[door]}}),
    mesh('trim',{...level,replaces:{group:'openings',id:door.id,record:door,wallFrame}})
  ];
  const stool=new THREE.Mesh(new THREE.BoxGeometry(.4,.5,.4));
  stool.position.y=.25;
  const assets=['stool','bench'].map(id=>({id,sha256:asset(id,stool),
    placementEnvelope:{support:'floor',minMm:[-200,-200,0],maxMm:[200,200,500]}}));
  const instances=rooms.map(({id},i)=>({id:'seat-'+i,roomId:id,assetRevision:assets[i].id,
    xMm:2000+4000*i,yMm:2000,zMm:0,yawDeg:0}));
  const hashes=Object.fromEntries(meshes.map(mesh=>[mesh.id,mesh.assetRevision]));
  for(const {id,sha256} of assets) hashes[id]=sha256;
  const facing=asset('painted mural'),kiln=asset('kiln rack'),weave=asset('weave rack');
  function bind(id,kind) {
    const path='parts/'+id+'.mjs';
    parts.push({id,kind,path,baselineSha256:hashes[id]});
    files.set(path,Buffer.from(`export function editRetainedPart({document,roomId}) {
      document.object.name+=' edited '+(roomId??'whole');return document;
    }`));
  }
  bind('rack','mesh');
  bind('loom','mesh');
  bind('stool','asset');
  const scope=sha256=>({parts:{rack:{baselineSha256:hashes.rack,sha256}}});
  const state={model:{schemaVersion:1,rooms,walls:[wall],openings:[door],meshes,
    levels:[{id:'studio',name:'Studio',elevationMm:0},{id:'upper',name:'Upper',elevationMm:3000}]},
    design:{instances},catalog:{assets},importProvenance:{sourceBindings:{
      version:1,baselineCommit:'b'.repeat(40),parts,roomScopes:{kiln:scope(kiln),weave:scope(weave)},
      presentationAssets:{[hashes.mural]:facing}
    }}};
  const inputs=new Set([hashes.mural,facing,hashes.lights,hashes.rack,kiln,hashes.screen,hashes.trim,hashes.stool]);
  const compile=options=>compileSourceScene({state,read:path=>files.get(path)??null,readAsset:hash=>blobs.get(hash),
    changedPathsSince:()=>[...files.keys()],...options});
  return {state,compile,files,blobs,inputs,hashes,facing};
}

test('room inputs include assigned, shared and projected geometry, wall details and visible catalog assets',()=>{
  const {state,inputs}=fixture();
  assert.deepEqual(draftRoomInputs(state,'kiln'),inputs);
  assert.equal(draftRoomInputs(state),null);
  assert.throws(()=>draftRoomInputs(state,'absent'),/Unknown draft room/);
});

test('a room draft emits exactly the geometry loaded by the same room in a full build',async()=>{
  const {state,compile,blobs,inputs,hashes,facing}=fixture();
  const before=structuredClone(state),events=[],draftDetail={};
  const draft=await compile({draftPreview:true,draftRoomId:'kiln',draftDetail,onProfile:event=>events.push(event),
    readAsset:hash=>{
      assert.ok(inputs.has(hash),'Unexpected room input '+hash);
      return blobs.get(hash);
    }});
  assert.deepEqual(state,before);
  assert.equal(draft.draftRoomId,'kiln');
  assert.equal(draft.state.draftRoomId,'kiln');
  assert.equal(draft.strictValidated,false);
  assert.deepEqual(Object.keys(draft.roomFingerprints),['kiln']);
  assert.deepEqual(draft.state.design.instances.map(row=>row.roomId),['kiln']);
  assert.deepEqual(draft.state.catalog.assets.map(row=>row.id),['stool']);
  assert.ok(draft.state.roomContext.every(row=>row.roomId==='kiln'));
  const geometry=events.find(event=>event.type==='geometry').summary;
  assert.deepEqual(Object.keys(geometry.rooms),['kiln']);
  assert.equal(geometry.rooms.kiln.blobs,draft.blobs.size);
  assert.equal(geometry.rooms.kiln.bytes,[...draft.blobs.values()].reduce((n,bytes)=>n+bytes.length,0));

  const full=await compile({});
  assert.equal(full.strictValidated,true);
  assert.equal(full.draftRoomId,undefined);
  const {model,design,roomContext,catalog,presentationAssets}=full.state;
  const visible=new Map();
  for(const ref of viewAssetRevisions(model,design,'kiln',roomContext)) {
    const raw=catalog.assets.find(row=>row.id===ref)?.sha256??ref;
    const hash=presentationAssets[raw]??raw;
    visible.set(hash,full.blobs.get(hash));
  }
  assert.deepEqual(draft.blobs,visible);
  assert.equal(geometry.viewFingerprints.kiln,digest(JSON.stringify([...visible.keys()].sort())));
  assert.equal(draft.roomFingerprints.kiln,full.roomFingerprints.kiln);
  assert.ok(visible.has(facing) && !visible.has(hashes.mural));
  assert.ok(visible.has(hashes.screen) && visible.has(hashes.trim));
  const objects=[...draft.blobs.values()].map(bytes=>JSON.parse(bytes).object);
  assert.ok(objects.some(obj=>obj.name==='kiln rack edited kiln'));
  assert.ok(objects.some(obj=>obj.name==='stool edited whole'));
  assert.deepEqual(objects.find(obj=>obj.name==='lights').children.map(node=>node.userData.roomId),['kiln']);

  const used=new Set();
  const scene=createHouseModelScene({THREE,resolveAsset(ref){
    const raw=draft.state.catalog.assets.find(row=>row.id===ref)?.sha256??ref;
    const hash=draft.state.presentationAssets[raw]??raw;
    used.add(hash);
    return new THREE.ObjectLoader().parse(JSON.parse(draft.blobs.get(hash)));
  }});
  try {
    const root=scene.update(draft.state.model,{...draft.state,roomId:'kiln'});
    assert.deepEqual(root.userData.unavailableAssetIds,[]);
    assert.deepEqual(used,new Set(visible.keys()));
  } finally {scene.dispose();}
});

test('a broken builder outside a room is skipped only for its scoped draft',async()=>{
  const {compile,files}=fixture();
  files.set('parts/loom.mjs',Buffer.from("export function editRetainedPart(){throw Error('loom failed');}"));
  const draft=await compile({draftPreview:true,draftRoomId:'kiln'});
  assert.equal(draft.strictValidated,false);
  await assert.rejects(compile({draftPreview:false,draftRoomId:'kiln'}),/loom failed/);
  await assert.rejects(compile({draftPreview:true}),/loom failed/);
  await assert.rejects(compile({draftPreview:true,draftRoomId:'weave'}),/loom failed/);
});

test('reduced detail replaces only a room draft presentation asset and leaves strict geometry intact',async()=>{
  const {state,compile,blobs}=fixture();
  const item=new THREE.Mesh(new THREE.BufferGeometry().copy(new THREE.SphereGeometry(.35,80,64)));
  item.name='apron-hook';
  const bytes=Buffer.from(JSON.stringify(item.toJSON())),hash=digest(bytes);
  blobs.set(hash,bytes);
  state.model.meshes.push({id:'hooks',roomId:'kiln',assetRevision:hash,editableParameters:[]});
  const events=[],options={draftRoomId:'kiln',draftDetail:{hooks:{clothingNames:[item.name]}}};
  const partial=await compile({...options,draftPreview:true,onProfile:event=>events.push(event)});
  const reduced=partial.state.presentationAssets[hash];
  assert.ok(partial.blobs.get(reduced).length<bytes.length);
  assert.equal(partial.blobs.has(hash),false);
  assert.equal(events.find(event=>event.type==='geometry').summary.detail.assets,1);
  const strict=await compile({...options,draftPreview:false});
  assert.deepEqual(strict.blobs.get(hash),bytes);
  assert.equal(strict.blobs.has(reduced),false);
  assert.equal(strict.state.presentationAssets[hash],undefined);
});

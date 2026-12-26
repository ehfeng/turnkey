import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {createHouseModelScene} from '../lib/house-model.mjs';
import {compileSourceScene,digest} from '../server/authoring-scene.mjs';
import {createPartCache,openPartCache} from '../server/source-part-cache.mjs';

const roomId='joinery',levelId='annex';
const fast={draftPreview:true,deferValidation:true};

function fixture() {
  const seat=new THREE.Mesh(new THREE.BoxGeometry(.4,.5,.4));
  seat.position.y=.25;
  seat.updateMatrixWorld(true);
  const bytes=Buffer.from(JSON.stringify(seat.toJSON()));
  const asset={id:'seat',sha256:digest(bytes),
    placementEnvelope:{support:'floor',minMm:[-200,-200,0],maxMm:[200,200,500]}};
  const state={
    model:{schemaVersion:1,levels:[{id:levelId,name:'Annex',elevationMm:0}],
      rooms:[{id:roomId,name:'Joinery',levelId,polygonMm:[[0,0],[3500,0],[3500,3500],[0,3500]]}],
      walls:[],openings:[],meshes:[]},
    design:{instances:[{id:'stool',roomId,assetRevision:asset.id,xMm:1200,yMm:1200,zMm:0,yawDeg:0}]},
    catalog:{assets:[asset]},
    importProvenance:{sourceBindings:{version:1,baselineCommit:'a'.repeat(40),parts:[]}}
  };
  const compile=options=>compileSourceScene({state,read:()=>null,changedPathsSince:()=>[],
    readAsset:hash=>hash===asset.sha256?bytes:null,...options});
  return {state,asset,bytes,compile};
}

test('deferred previews render the same scene without measuring geometry or certifying the draft',async()=>{
  const {compile}=fixture();
  const stages=[];
  const draft=await compile({...fast,onStage:stage=>stages.push(stage)});
  assert.equal(draft.strictValidated,false);
  assert.equal(draft.deferValidation,true);
  assert.equal(stages.includes('Validate placements'),false);
  assert.equal(stages.includes('Check for overlapping surfaces'),false);
  const strict=await compile({onStage:stage=>stages.push(stage)});
  assert.ok(stages.includes('Validate placements'));
  assert.ok(stages.includes('Check for overlapping surfaces'));
  assert.equal(strict.strictValidated,true);
  assert.deepEqual(draft.state,strict.state);
  assert.deepEqual(draft.blobs,strict.blobs);
  assert.deepEqual(draft.roomFingerprints,strict.roomFingerprints);
});

test('incorrect measured bounds can be inspected in house and room drafts but still block strict builds',async()=>{
  const {compile,asset}=fixture();
  asset.placementEnvelope.maxMm[2]=800;
  for(const draftRoomId of [undefined,roomId]) {
    const draft=await compile({...fast,draftRoomId});
    assert.equal(draft.strictValidated,false);
    assert.ok(draft.blobs.has(asset.sha256));
  }
  for(const options of [{},{draftPreview:true},{deferValidation:true}]) {
    await assert.rejects(compile(options),/differs from its placement envelope/);
  }
});

test('typed placement diagnostics still allow the viewer to render a deferred scene',async()=>{
  const {state,bytes,compile}=fixture();
  state.design.instances[0].zMm=100;
  const draft=await compile(fast);
  assert.ok(draft.state.draftPlacementDiagnostics.some(issue=>issue.kind==='floor_contact'));
  const model=createHouseModelScene({THREE,resolveAsset:()=>new THREE.ObjectLoader().parse(JSON.parse(bytes))});
  try {
    const root=model.update(draft.state.model,{...draft.state,draftDiagnostics:[]});
    assert.deepEqual(root.userData.unavailableAssetIds,[]);
  } finally { model.dispose(); }
});

test('deferred drafts reject bad references, corrupt geometry and external resources',async()=>{
  const {state,compile,asset,bytes}=fixture();
  await assert.rejects(compile({...fast,readAsset:()=>Buffer.from('damaged')}),/damaged retained geometry/);
  const external=Buffer.from(JSON.stringify({...JSON.parse(bytes),images:[{url:'https://example.invalid/a.png'}]}));
  asset.sha256=digest(external);
  await assert.rejects(compile({...fast,readAsset:()=>external}),/own image resources/);
  state.model.rooms[0].levelId='missing';
  await assert.rejects(compile(fast),/levelId must identify/);
});

test('strict document checks avoid decoding unchanged draft geometry while still verifying bytes and placements',async t=>{
  const {state,asset,bytes,compile}=fixture();
  const cache=createPartCache();
  t.after(()=>cache.close());
  async function build(options) {
    const snapshot=cache.snapshot('annex',undefined,options.draftRoomId,options.draftPreview);
    const partCache=openPartCache(structuredClone(snapshot));
    let geometry;
    const result=await compile({...options,partCache,onProfile:event=>{
      if(event.type==='geometry') geometry=event.summary;
    }});
    await cache.promote('annex',snapshot,partCache.updates(),result.strictValidated);
    return {result,geometry};
  }
  const strict=await build({});
  assert.equal(strict.result.strictValidated,true);
  state.source={commit:'b'.repeat(40)};
  state.design.instances[0].xMm+=300;
  for(const draftRoomId of [undefined,roomId]) {
    const options={...fast,draftRoomId};
    const {result,geometry}=await build(options);
    assert.equal(result.strictValidated,false);
    assert.deepEqual(result,await compile(options));
    assert.equal(geometry.verifiedAssets,1);
    assert.equal(geometry.analysisHits,1);
    assert.equal(geometry.assemblyParseBytes,0);
  }
  const damaged=Buffer.from(bytes);
  damaged[0]^=1;
  await assert.rejects(build({...fast,readAsset:()=>damaged}),/damaged retained geometry/);
  asset.placementEnvelope.maxMm[2]=800;
  for(const options of [{draftPreview:true},{draftPreview:true,draftRoomId:roomId},{}])
    await assert.rejects(build(options),/differs from its placement envelope/);

  const changed=Buffer.concat([bytes,Buffer.from(' ')]);
  asset.sha256=digest(changed);
  for(let i=0;i<2;i++) {
    const {geometry}=await build({...fast,readAsset:()=>changed});
    assert.equal(geometry.analysisHits,0);
    assert.equal(geometry.assemblyParseBytes,changed.length);
  }
});

test('a prepared draft hit must recheck a retained fixture whose support was deferred',async()=>{
  const {state,bytes,compile}=fixture();
  const mesh=JSON.parse(bytes);
  mesh.object.userData={itemId:'crate'};
  const original=Buffer.from(JSON.stringify(mesh)),hash=digest(original);
  const id='shelf',path='parts/shelf.mjs';
  state.design.instances=[];
  state.model.meshes.push({id,roomId,assetRevision:hash,editableParameters:[]});
  const binding=state.importProvenance.sourceBindings;
  binding.parts.push({id,path,kind:'mesh',baselineSha256:hash});
  binding.pendingPlacements=[{meshId:id,itemId:'crate',roomId}];
  const source=Buffer.from(`
    export const turnkeyIncremental='retained-document-v1';
    export function editRetainedPart({document}) {
      document.object.matrix[13]=2;
      return document;
    }`);
  const staged=new Map();
  let hits=0;
  const options={readAsset:()=>original,changedPathsSince:()=>[path],read:p=>p===path?source:null,
    runtimeDigest:digest('annex'),incrementalPolicy:[digest('enabled')],
    partCache:{draftPreview:true,putPrepared:(key,value)=>staged.set(key,value),
      getPrepared:key=>{if(staged.has(key)) hits++;return staged.get(key);}}};
  assert.equal((await compile({...options,...fast})).strictValidated,false);
  assert.equal(staged.size,1);
  await assert.rejects(compile({...options,draftPreview:true}),/Declare measured floor or wall support/);
  assert.equal(hits,1);
  await assert.rejects(compile(options),/Declare measured floor or wall support/);
  assert.equal(hits,1);
});

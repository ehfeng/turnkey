import test from 'node:test';
import assert from 'node:assert/strict';
import {Group, Mesh, MeshStandardMaterial, PlaneGeometry} from 'three';
import {compileSourceScene, digest} from '../server/authoring-scene.mjs';
import {viewAssetRevisions} from '../lib/house-model.mjs';

const path='parts/lining.mjs';
const offset=`
  document.materials[0].polygonOffset=true;
  document.materials[0].polygonOffsetFactor=-1;
  document.materials[0].polygonOffsetUnits=-4;`;
const context={roomId:'gallery',meshId:'shell',representedBy:'lining'};

function fixture() {
  const assets=new Map(), prepared=new Map(), analysis=new Map();
  function asset(object) {
    object.updateMatrixWorld(true);
    const bytes=Buffer.from(JSON.stringify(object.toJSON())), hash=digest(bytes);
    assets.set(hash,bytes);
    return hash;
  }
  const wall={id:'north',roomIds:['gallery'],startMm:[0,0],endMm:[4000,0],heightMm:2700,thicknessMm:100};
  const surface=new Mesh(new PlaneGeometry(4,2.7),new MeshStandardMaterial());
  const shell=asset(surface), raw=asset(new Group());
  const lining=new Group();
  lining.userData={roomId:'gallery',polygonOffset:1};
  const trim=new Mesh(new PlaneGeometry(4,0.1),new MeshStandardMaterial({color:0x334455}));
  lining.add(surface,trim);
  const authored=asset(lining);
  const represented={baselineSha256:shell,meshId:'lining',sha256:raw};
  const state={
    source:{commit:'2'.repeat(40)},
    model:{schemaVersion:1,levels:[{id:'loft',name:'Loft',elevationMm:0}],
      rooms:[{id:'gallery',name:'Gallery',levelId:'loft',polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]}],
      walls:[wall],openings:[],meshes:[
        {id:'shell',levelId:'loft',assetRevision:shell,editableParameters:[],replaces:{group:'walls',id:wall.id,record:wall,openings:[]}},
        {id:'lining',roomId:'gallery',assetRevision:raw,editableParameters:[]},
      ]},
    design:{instances:[]},
    importProvenance:{sourceBindings:{version:1,baselineCommit:'1'.repeat(40),
      parts:[{kind:'mesh',id:'lining',path,baselineSha256:raw}],
      presentationAssets:{[raw]:authored},
      roomScopes:{gallery:{representedWalls:{shell:represented}}}}},
  };
  const partCache={
    getPrepared:key=>prepared.get(key),putPrepared:(key,item)=>prepared.set(key,item),
    getAnalysis:key=>analysis.get(key),putAnalysis:(key,item)=>analysis.set(key,item),
  };
  async function compile(extra='',options={}) {
    const code=Buffer.from(`export const turnkeyIncremental='retained-document-v1';
      export function editRetainedPart({document}) {
        ${offset}
        ${extra}
        return document;
      }`);
    let geometry;
    const result=await compileSourceScene({state,read:p=>p===path?code:null,readAsset:hash=>assets.get(hash),
      changedPathsSince:()=>[path],incrementalPolicy:[digest('enabled')],runtimeDigest:digest('fixture'),
      partCache,onProfile:event=>{if(event.type==='geometry') geometry=event.summary;},...options});
    const {model,design,roomContext}=result.state;
    const visible=viewAssetRevisions(model,design,'gallery',roomContext);
    return {...result,geometry,visible};
  }
  return {state,shell,raw,authored,represented,compile,analysis};
}

test('depth bias preserves the captured room wall on full, prepared and room-only builds',async()=>{
  const {state,raw,shell,compile,analysis}=fixture();
  const before=structuredClone(state);
  const cold=await compile(), warm=await compile();
  assert.equal(warm.geometry.preparedHits,1);
  assert.equal(warm.geometry.originalParseBytes,0);
  analysis.clear();
  const draft=await compile('',{draftPreview:true,draftRoomId:'gallery'});
  assert.equal(draft.geometry.preparedHits,1);
  assert.ok(draft.geometry.originalParseBytes>0);
  const revision=cold.state.model.meshes[1].assetRevision;
  assert.notEqual(revision,raw);
  for(const result of [cold,warm,draft]) {
    assert.deepEqual(result.state.roomContext,[context]);
    assert.deepEqual(result.visible,new Set([revision]));
    assert.equal(JSON.parse(result.blobs.get(revision)).materials[0].polygonOffsetUnits,-4);
    assert.deepEqual(result.state.design,state.design);
    assert.deepEqual(result.state.model.walls,state.model.walls);
  }
  assert.ok(cold.blobs.has(shell));
  assert.ok(!draft.blobs.has(shell));
  assert.deepEqual(state,before);
});

test('room wall falls back to the shell when a bias edit changes any other retained data',async()=>{
  const {shell,compile}=fixture();
  for(const edit of [
    'document.geometries[0].width=2;',
    'document.object.children[0].matrix[12]=0.1;',
    'document.object.children[0].material=document.materials[1].uuid;',
    'document.materials[1].color=0x555555;',
    'document.object.userData.roomId="elsewhere";',
    'document.object.userData.polygonOffset=2;',
    'document.materials[0].polygonOffsetUnits="bad";',
  ]) {
    const result=await compile(edit);
    assert.ok(result.visible.has(shell),edit);
    assert.ok(!result.state.roomContext?.some(row=>row.representedBy),edit);
  }
});

test('a cached bias comparison cannot validate a stale room or shell binding',async()=>{
  const {shell,raw,represented,compile}=fixture();
  assert.deepEqual((await compile()).state.roomContext,[context]);
  represented.sha256='a'.repeat(64);
  assert.ok((await compile()).visible.has(shell));
  represented.sha256=raw;
  represented.baselineSha256='b'.repeat(64);
  assert.ok((await compile()).visible.has(shell));
});

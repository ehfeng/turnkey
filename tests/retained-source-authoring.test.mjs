import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { compileSourceScene,digest } from '../server/authoring-scene.mjs';

test('captured source edits preserve native assembly, support refactors, and diagnose unmapped inputs',async()=>{
  const bytes=Buffer.from(JSON.stringify(new THREE.Mesh(new THREE.BoxGeometry(.1,.2,.3)).toJSON()));
  const hash=digest(bytes), path='project/lamp.mjs', baselineCommit='a'.repeat(40);
  const state={
    model:{schemaVersion:1,levels:[{id:'upper',name:'Upper',elevationMm:3000}],
      rooms:[{id:'study',name:'Study',levelId:'upper',polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]}],
      walls:[],openings:[],meshes:[{id:'oldLamp',roomId:'study',assetRevision:hash,positionMm:[100,100,1500],editableParameters:[]}]},
    design:{instances:[]},importProvenance:{sourceBindings:{version:1,baselineCommit,
      parts:[{kind:'mesh',id:'oldLamp',baselineSha256:hash,path}]}},
  };
  let changes=[],code='export function editRetainedPart({document}){ return document; }';
  const compile=()=>compileSourceScene({state,read:p=>p===path?Buffer.from(code):null,readAsset:()=>bytes,
    changedPathsSince:commit=>{assert.equal(commit,baselineCommit);return changes;}});
  const original=await compile();
  assert.deepEqual(original.state.model.meshes,state.model.meshes);
  changes=['rooms/another/build.mjs'];await assert.rejects(compile,/outside the verified/);
  changes=[path];assert.deepEqual((await compile()).state.model.meshes,state.model.meshes);
  code='export function editRetainedPart({THREE,document}){const g=new THREE.SphereGeometry(.2); const json=g.toJSON();json.uuid=document.geometries[0].uuid;document.geometries[0]=json;return document;}';
  const revised=await compile();
  const [mesh]=revised.state.model.meshes;
  assert.equal(revised.state.model.meshes.length,1);
  assert.deepEqual({...mesh,assetRevision:hash},state.model.meshes[0]);
  assert.equal(JSON.parse(revised.blobs.get(mesh.assetRevision)).geometries[0].type,'SphereGeometry');
  assert.notEqual(revised.roomFingerprints.study,original.roomFingerprints.study);
});

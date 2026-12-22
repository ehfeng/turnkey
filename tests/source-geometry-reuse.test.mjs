import assert from 'node:assert/strict';
import test from 'node:test';
import {BufferGeometry,BoxGeometry,Mesh} from 'three';
import {compileSourceScene,digest} from '../server/authoring-scene.mjs';

const levelId='courtyard',roomId='workshop';
const model={schemaVersion:1,levels:[{id:levelId,name:'Courtyard',elevationMm:0}],
  rooms:[{id:roomId,name:'Workshop',levelId,polygonMm:[[0,0],[3000,0],[3000,4000],[0,4000]]}],
  walls:[],openings:[]};

test('retained parts share verified bytes but edits, key order and measurements remain independent',async()=>{
  const mesh=new Mesh(new BufferGeometry().copy(new BoxGeometry(.4,.6,.8)));
  mesh.userData={first:1,second:2};
  const bytes=Buffer.from(JSON.stringify(mesh.toJSON())),hash=digest(bytes);
  const meshes=['edited','same','reordered'].map(id=>({id,roomId,assetRevision:hash,editableParameters:[]}));
  const path='parts/fixture.mjs';
  const source=Buffer.from(`export function editRetainedPart({document,partId}) {
    if(partId==='edited') document.geometries[0].data.attributes.position.array[71]=7;
    if(partId==='reordered') document.object.userData={second:2,first:1};
    return document;
  }`);
  const state={model:{...model,meshes},design:{instances:[]},importProvenance:{sourceBindings:{
    version:1,baselineCommit:'a'.repeat(40),
    parts:meshes.map(({id})=>({id,kind:'mesh',path,baselineSha256:hash}))}}};
  const events=[];
  const result=await compileSourceScene({state,changedPathsSince:()=>[path],read:p=>p===path?source:null,
    readAsset:()=>bytes,onProfile:e=>events.push(e)});
  const [edited,same,reordered]=result.state.model.meshes.map(row=>row.assetRevision);
  assert.equal(same,hash);
  assert.equal(result.blobs.size,3);
  const document=id=>JSON.parse(result.blobs.get(id));
  const positions=id=>document(id).geometries[0].data.attributes.position.array;
  assert.equal(positions(edited)[71],7);
  assert.deepEqual(positions(reordered),positions(same));
  assert.deepEqual(Object.keys(document(reordered).object.userData),['second','first']);
  for(const id of [edited,same,reordered]) {
    const doc=document(id);
    assert.equal(doc.geometries[0].uuid,doc.object.geometry);
    assert.equal(doc.materials[0].uuid,doc.object.material);
    assert.equal(digest(result.blobs.get(id)),id);
  }
  const {summary}=events.find(e=>e.type==='geometry');
  assert.equal(summary.originalParseBytes,bytes.length);
  assert.equal(summary.assemblyParseBytes,0);
});

test('room batching respects manifest paths and keeps the plain reader fallback',async()=>{
  const state={model,design:{instances:[]}};
  const path='custom/shed.mjs';
  const files=new Map([
    ['turnkey.source.json',Buffer.from(JSON.stringify({rooms:{[roomId]:{path}}}))],
    [path,Buffer.from('export function buildRoom({THREE}) {return new THREE.Mesh(new THREE.BoxGeometry(.2,.3,.5));}')],
  ]);
  const read=name=>files.get(name);
  const original=await compileSourceScene({state,read});
  const batches=[];
  read.prefetch=paths=>batches.push(paths);
  assert.deepEqual(await compileSourceScene({state,read}),original);
  assert.deepEqual(batches,[[path]]);
  files.delete(path);
  await assert.rejects(compileSourceScene({state,read}),/Missing room builder/);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {compileSourceScene,digest} from '../server/authoring-scene.mjs';
import {createSourceHandoffs} from '../server/source-handoff.mjs';
import {inspectRetainedUnit} from '../server/source-part-plan.mjs';

const deferred={draftPreview:true,deferValidation:true};
const paint='export function editRetainedPart({document}) {document.materials[0].color=42;return document;}';
const reader=paint.replace('42','document.geometries[0].data.attributes.position.array.length');
const declaration="export const turnkeyIncremental='retained-document-v1';";

function cache(draftPreview=false) {
  const entries=new Map();
  return {draftPreview,getPrepared:key=>entries.get(key),putPrepared:(key,value)=>entries.set(key,value)};
}

function fixture(other=reader) {
  const assets=new Map(),files=new Map(),meshes=[],parts=[];
  const levelId='landing',roomId='lobby';
  function mesh(id,size) {
    const position={itemSize:3,type:'Float32Array',array:Array(size).fill(0.1234)};
    const bytes=Buffer.from(JSON.stringify({
      geometries:[{uuid:'shape',type:'BufferGeometry',data:{attributes:{position}}}],
      materials:[{uuid:'finish',type:'MeshBasicMaterial',color:5}],
      object:{uuid:id,type:'Mesh',geometry:'shape',material:'finish'}
    }));
    const hash=digest(bytes);
    assets.set(hash,bytes);
    return hash;
  }
  const baselineSha256=mesh('slab',4500),variant=mesh('trim',5400);
  // The shared paint and geometry reader even reference the same input.
  for(const [id,source] of Object.entries({panel:paint,edge:other,post:declaration+paint,beam:paint,rail:declaration+reader})) {
    const path='parts/'+id+'.mjs';
    files.set(path,Buffer.from(source));
    parts.push({id,path,kind:'mesh',baselineSha256});
    meshes.push({id,assetRevision:baselineSha256,roomId,editableParameters:[]});
  }
  const state={
    model:{schemaVersion:1,levels:[{id:levelId,name:'Landing',elevationMm:0}],
      rooms:[{id:roomId,name:'Lobby',levelId,polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]}],
      walls:[],openings:[],meshes},
    design:{instances:[]},importProvenance:{sourceBindings:{version:1,baselineCommit:'a'.repeat(40),parts,
      roomScopes:{[roomId]:{parts:{panel:{baselineSha256,sha256:variant}}}}}}};
  const read=path=>files.get(path);
  const audited=inspectRetainedUnit({job:{path:'parts/beam.mjs',method:'editRetainedPart'},read});
  const input={state,repositoryId:'landing',cacheOwner:digest('editor'),runtimeDigest:digest('runtime'),
    commit:'b'.repeat(40),inputs:new Set(assets.keys()),incrementalPolicy:[audited.sourceDigest]};
  const handoffs=createSourceHandoffs();
  return async (flags={},partCache)=>{
    const handoff=handoffs.open({...input,...flags});
    const runs=[];
    let incremental;
    const result=await compileSourceScene({...input,...flags,read,readAsset:key=>assets.get(key),
      changedPathsSince:()=>[...files.keys()],partCache,handoff:handoff?.snapshot,
      onProfile:e=>{
        if(e.type==='builder' && e.status==='completed') runs.push(e);
        if(e.type==='incremental') incremental=e;
      }});
    handoff?.save?.(result.handoff);
    return {result,runs,incremental};
  };
}

test('mixed direct edits compact only material jobs, including scoped and isolated misses',async()=>{
  const build=fixture();
  const clean=await build({cleanBuild:true});
  assert.equal(clean.runs.length,6);
  assert.ok(clean.runs.every(e=>e.inputBytes>30000));
  const draft=await build(deferred,cache(true));
  assert.equal(draft.incremental.eligible,3);
  assert.deepEqual(draft.runs.filter(e=>e.inputBytes<1000).map(e=>e.partId),['panel','panel','post','beam']);
  assert.deepEqual(draft.runs.filter(e=>e.inputBytes>30000).map(e=>e.partId),['edge','rail']);
  assert.deepEqual(draft.result.blobs,clean.result.blobs);
  const strict=await build();
  assert.equal(strict.runs.length,0);
  assert.equal(strict.incremental.handoffHits,6);
  assert.deepEqual(strict.result,clean.result);
});

test('a skipped handoff without a part cache still compacts eligible preview inputs',async()=>{
  const build=fixture();
  const draft=await build({...deferred,skipHandoff:true});
  assert.equal(draft.result.handoff,undefined);
  assert.deepEqual(draft.runs.filter(e=>e.inputBytes<1000).map(e=>e.partId),['panel','panel','post','beam']);
  const clean=await build({cleanBuild:true});
  assert.ok(clean.runs.every(e=>e.inputBytes>30000));
  assert.deepEqual(draft.result.blobs,clean.result.blobs);
});

test('draft and strict caches can cover different isolated jobs without losing geometry',async()=>{
  const build=fixture();
  const clean=await build({cleanBuild:true});
  const warmStrict=cache(),warmDraft=cache(true);
  await build({},warmStrict);
  await build(deferred,warmDraft);
  const strict=await build({},warmStrict);
  assert.equal(strict.incremental.reused,3);
  assert.equal(strict.incremental.handoffHits,3);
  assert.deepEqual(strict.result,clean.result);

  const draft=await build(deferred,warmDraft);
  assert.equal(draft.incremental.reused,3);
  const cold=await build({},cache());
  assert.equal(cold.incremental.handoffHits,3);
  assert.deepEqual(cold.runs.map(e=>e.partId),['post','beam','rail']);
  assert.deepEqual(cold.result,clean.result);
});

test('one unknown shared editor disables compaction and handoff for the entire shared invocation',async()=>{
  const build=fixture(reader.replace('document.geometries','Math.abs(document.geometries').replace('length;','length);'));
  const clean=await build({cleanBuild:true});
  const draft=await build(deferred);
  assert.deepEqual(draft.runs.filter(e=>e.inputBytes<1000).map(e=>e.partId),['post','beam']);
  const strict=await build();
  assert.deepEqual(strict.runs.map(e=>e.partId),['panel','panel','edge']);
  assert.deepEqual(strict.result,clean.result);
});

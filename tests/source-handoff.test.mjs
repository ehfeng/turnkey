import assert from 'node:assert/strict';
import test from 'node:test';
import {BoxGeometry,Mesh} from 'three';
import {compileSourceScene,digest} from '../server/authoring-scene.mjs';
import {createSourceHandoffs,openBuilderHandoff,sharedBuilderPlan,materialTransfer} from '../server/source-handoff.mjs';

const deferred={draftPreview:true,deferValidation:true};
const edit='export function editRetainedPart({document}) {document.materials[0].color=123;return document;}';
const declaration="export const turnkeyIncremental='retained-document-v1';";
const path='parts/rail.mjs',roomId='alcove',levelId='loft';

test('handoff budgets numeric geometry by UTF-8 bytes even with Unicode metadata',()=>{
  const capture=openBuilderHandoff({capture:true});
  const text=JSON.stringify([{name:'階段 🔑',positions:Array(32768).fill(.25)}]);
  capture.capture('geometry',text);
  capture.capture('invalid','["\ud800"]');
  const snapshot=capture.finish();
  assert.ok(snapshot.bytes.length<Buffer.byteLength(text)+256);
  const review=openBuilderHandoff(snapshot);
  assert.equal(review.read('invalid',1),undefined);
  assert.deepEqual(review.read('geometry',1),JSON.parse(text));
});

test('bulk vertex arrays stay outside QuickJS only for direct material assignments',()=>{
  const data={attributes:{position:{array:[-0,Infinity,...Array(4096).fill(.01)]}}};
  const document={object:{},geometries:[{type:'BufferGeometry',data}],materials:[{color:555}]};
  const job={path,retained:{kind:'mesh',id:'part',document}};
  const plan=source=>sharedBuilderPlan([job],()=>Buffer.from(source));
  assert.equal(plan(edit).paint,true);
  for(const other of ['document.geometries[0].data.attributes.position.array[0]',
    'document.materials[0].color','document','document.object.name','Date.now()']) {
    assert.ok(!plan(edit.replace('123',other))?.paint);
  }
  assert.ok(!plan(edit.replace('return document','return document.object'))?.paint);
  assert.ok(!plan(edit.replace('document.materials','document.geometries'))?.paint);
  const compact=materialTransfer([job,job]);
  assert.equal(compact.jobs[0].retained.document.geometries,null);
  const docs=compact.restore(JSON.parse(JSON.stringify(compact.jobs.map(j=>j.retained.document))));
  assert.deepEqual(docs,JSON.parse(JSON.stringify([document,document])));
  assert.notEqual(docs[0].geometries,docs[1].geometries);
  assert.notEqual(docs[0].geometries,document.geometries);
  data.attributes.position.array={length:{toString:0}};
  assert.equal(materialTransfer([job]),undefined);
});

function fixture({isolated=false,pending=false}={}) {
  const assets=new Map(),files=new Map();
  function geometry(name) {
    const mesh=new Mesh(new BoxGeometry(.5,.4,.1));
    mesh.name=name;
    mesh.userData.itemId='hook';
    const bytes=Buffer.from(JSON.stringify(mesh.toJSON()));
    const sha=digest(bytes);
    assets.set(sha,bytes);
    return sha;
  }
  const baselineSha256=geometry('rail'),variant=geometry('room rail');
  files.set(path,pending?edit.replace('color=123','color=123;document.object.matrix[13]=2'):edit);
  const meshes=[{id:'rail',levelId,assetRevision:baselineSha256,editableParameters:[]}];
  const parts=[{kind:'mesh',id:'rail',baselineSha256,path}];
  if(isolated) {
    files.set('parts/pin.mjs',declaration+edit);
    meshes.push({id:'pin',roomId,assetRevision:baselineSha256,editableParameters:[]});
    parts.push({kind:'mesh',id:'pin',baselineSha256,path:'parts/pin.mjs'});
  }
  const state={
    model:{schemaVersion:1,levels:[{id:levelId,name:'Loft',elevationMm:0}],
      rooms:[{id:roomId,name:'Alcove',levelId,polygonMm:[[0,0],[3800,0],[3800,3100],[0,3100]]}],
      walls:[],openings:[],meshes},
    design:{instances:[]},importProvenance:{sourceBindings:{version:1,baselineCommit:'a'.repeat(40),parts,
      roomScopes:{[roomId]:{parts:{rail:{baselineSha256,sha256:variant}}}},
      ...(pending?{pendingPlacements:[{meshId:'rail',itemId:'hook',roomId}]}:{})}}};
  const input={repositoryId:'studio',cacheOwner:digest('editor'),runtimeDigest:digest('release'),
    commit:'b'.repeat(40),inputs:new Set(assets.keys()),workingCopyId:'draft',draftVersion:12,state,
    incrementalPolicy:isolated?[digest('enabled')]:[]};
  const handoffs=createSourceHandoffs();
  const events=[],stages=[];
  async function build(flags={},options={}) {
    const handoff=handoffs.open({...input,...flags});
    events.length=stages.length=0;
    const result=await compileSourceScene({...input,...flags,read:p=>files.has(p)?Buffer.from(files.get(p)):null,
      changedPathsSince:()=>[...files.keys()],readAsset:id=>assets.get(id),handoff:handoff?.snapshot,
      onProfile:e=>events.push(e),onStage:s=>stages.push(s),...options});
    handoff?.save?.(result.handoff);
    return {result,incremental:events.find(e=>e.type==='incremental'),
      geometry:events.find(e=>e.type==='geometry').summary,
      runs:events.filter(e=>e.type==='builder' && e.status==='completed').length};
  }
  return {assets,input,build,events,stages,files,handoffs};
}

for(const isolated of [false,true]) test('exact deferred handoff repeats strict checks for house and room variants '+
    (isolated?'with mixed isolated and shared jobs':'without a retained policy'),async()=>{
  const {build,stages}=fixture({isolated});
  const draft=await build(deferred);
  assert.equal(draft.result.strictValidated,false);
  assert.equal(draft.runs,isolated?3:2);
  assert.ok(draft.geometry.rebuiltBytes>0);
  assert.ok(!stages.includes('Validate placements'));
  const clean=await build({cleanBuild:true});
  assert.equal(clean.incremental.handoffHits,0);
  assert.equal(clean.runs,draft.runs);
  const strict=await build();
  assert.equal(strict.runs,0);
  assert.equal(strict.incremental.handoffHits,draft.runs);
  assert.equal(strict.geometry.preparedHits,0);
  assert.equal(strict.geometry.rebuiltBytes,0);
  assert.ok(stages.includes('Validate placements') && stages.includes('Check for overlapping surfaces'));
  assert.equal(strict.result.strictValidated,true);
  assert.deepEqual(strict.result,clean.result);
  assert.equal((await build()).runs,draft.runs,'a handoff can only be consumed once');
});

test('an explicit skip prevents capturing deterministic, isolated and paired results',async()=>{
  const {input,build,handoffs}=fixture({isolated:true});
  const skip={...deferred,skipHandoff:true};
  assert.equal(handoffs.open({...input,...skip,continuationId:crypto.randomUUID()}),undefined);
  const draft=await build(skip);
  assert.equal(draft.runs,3);
  assert.equal(draft.result.handoff,undefined);
  const strict=await build();
  assert.equal(strict.incremental.handoffHits,0);
  assert.equal(strict.runs,3);
  assert.deepEqual(strict.result,(await build({cleanBuild:true})).result);
});

test('pending placements and verified inputs still reject an invalid handoff',async()=>{
  const {build,events}=fixture({pending:true});
  await build(deferred);
  await assert.rejects(build(),/Declare measured floor or wall support/);
  assert.equal(events.find(e=>e.type==='incremental').handoffHits,2);
  await assert.rejects(build({cleanBuild:true}),/Declare measured floor or wall support/);
  await build(deferred);
  await assert.rejects(build({},{readAsset:()=>Buffer.from('bad')}),/Missing original geometry/);
});

test('untrusted and partial bindings cannot supply or claim a handoff',async t=>{
  const {input,build,handoffs}=fixture();
  const {state}=input;
  const changed=structuredClone(state);
  changed.importProvenance.sourceBindings.roomScopes[roomId].parts.rail.sha256=digest('other variant');
  const alternate=structuredClone(state);
  alternate.model.meshes[0].positionMm=[1,2,3];
  const {result}=await build(deferred);
  assert.ok(result.handoff);
  for(const overrides of [
    {cleanBuild:true},{cleanBuild:0},{draftPreview:1},{deferValidation:true},{draftRoomId:roomId},{draftDetail:{}},
    {repositoryId:'other'},{cacheOwner:digest('someone')},{commit:'c'.repeat(40)},{draftVersion:13},
    {workingCopyId:'other'},{runtimeDigest:digest('next')},{incrementalPolicy:[digest('policy')]},
    {inputs:undefined},{inputs:new Set()},{state:changed},{state:alternate},
    {state:{design:state.design,model:state.model,importProvenance:state.importProvenance}}
  ]) assert.equal(handoffs.open({...input,...overrides}),undefined);
  assert.equal(handoffs.open({...input,...deferred,draftRoomId:roomId}),undefined);
  assert.equal(handoffs.open({...input,...deferred,cleanBuild:true}),undefined);
  assert.equal((await build({...deferred,draftRoomId:roomId})).result.handoff,undefined);
  result.handoff.bytes[0]^=1;
  assert.equal((await build()).runs,2,'damaged encoding falls back');
  await build(deferred);
  t.mock.method(Date,'now',()=>Infinity);
  assert.equal(handoffs.open(input),undefined);
});

test('no handoff for empty builds or previously prepared draft geometry',async()=>{
  const {build,files}=fixture({isolated:true});
  assert.equal((await build(deferred,{changedPathsSince:()=>[]})).result.handoff,undefined);
  files.set(path,declaration+edit);
  const entries=new Map();
  const partCache={draftPreview:true,getPrepared:key=>entries.get(key),putPrepared:(key,part)=>entries.set(key,part)};
  await build(deferred,{partCache});
  await build();
  const next=await build(deferred,{partCache});
  assert.equal(next.runs,0);
  assert.equal(next.result.handoff,undefined);
  assert.equal((await build()).runs,3);
});

test('the complete shared group must consist of deterministic direct edits',async()=>{
  const {build,files}=fixture();
  const job={path,retained:{kind:'mesh',id:'part'}};
  for(const expression of ['Date.now()','Math.random()','new Date()','globalThis.x','document.constructor.constructor("return Date")()',
    'document[roomId]()','new THREE.Group()','document.uuid = crypto.randomUUID()',
    'document.toJSON = document.constructor','document[roomId]','document.__proto__.then = document.valueOf']) {
    const source=edit.replace('123',expression);
    assert.equal(sharedBuilderPlan([job],()=>Buffer.from(source)),undefined);
  }
  const starter=edit.replace('{document}','{THREE,document}');
  assert.ok(sharedBuilderPlan([job],()=>Buffer.from(starter)));
  assert.equal(sharedBuilderPlan([job],()=>Buffer.from(starter.replace('123','THREE.Group'))),undefined);
  assert.equal(sharedBuilderPlan([job,{...job,path:'unsafe.mjs'}],p=>
    Buffer.from(p===path?edit:edit.replace('123','Date.now()'))),undefined);
  assert.equal(sharedBuilderPlan([job],()=>Buffer.from(edit),{['project/'+path]:'other.mjs'}),undefined);
  files.set(path,edit.replace('123','Math.random()'));
  assert.equal((await build(deferred)).result.handoff,undefined);
  assert.equal((await build()).runs,2);
});

test('one paired attempt validates the exact ordered output of an imported, stateful shared group',async()=>{
  const {build,files,events,stages}=fixture({isolated:true});
  files.set('parts/sequence.mjs','let n=0;export function next(){return ++n}');
  files.set(path,"import {next} from './sequence.mjs';"+edit.replace('123','next()'));
  const pair={continuationId:crypto.randomUUID()};
  const first=await build({...deferred,...pair});
  assert.equal(first.runs,3);
  const review=await build(pair);
  assert.equal(review.runs,0);
  assert.equal(review.incremental.handoffHits,3);
  assert.ok(stages.includes('Validate placements') && stages.includes('Check for overlapping surfaces'));
  assert.ok(events.some(e=>e.type==='geometry'));
  assert.deepEqual(review.result,(await build({cleanBuild:true})).result);
  assert.equal((await build(pair)).runs,3);
});

test('only the paired attempt can take the result even for identical inputs',async()=>{
  const {build,files,handoffs,input}=fixture();
  files.set(path,edit.replace('123','Math.floor(Math.random()*0xffffff)'));
  const a={continuationId:crypto.randomUUID()},b={continuationId:crypto.randomUUID()};
  const first=await build({...deferred,...a});
  const second=await build({...deferred,...b});
  for(const invalid of [{continuationId:''},{continuationId:123},{...a,workingCopyId:undefined,draftVersion:undefined},
    {...a,draftRoomId:roomId},{...a,cleanBuild:true},{...a,draftVersion:13},{...a,inputs:new Set()}]) {
    assert.equal(handoffs.open({...input,...invalid}),undefined);
  }
  assert.equal((await build()).runs,2);
  assert.equal((await build({continuationId:crypto.randomUUID()})).runs,2);
  assert.equal((await build({...a,cleanBuild:true})).runs,2);
  for(const [pair,draft] of [[b,second],[a,first]]) {
    const strict=await build(pair);
    assert.equal(strict.runs,0);
    assert.deepEqual(strict.result.blobs,draft.result.blobs);
    assert.deepEqual(strict.result.roomFingerprints,draft.result.roomFingerprints);
  }
});

test('paired results cannot bypass pending placement checks',async()=>{
  const {build,files,events}=fixture({pending:true});
  files.set(path,files.get(path).replace('123','Math.abs(-123)'));
  const pair={continuationId:crypto.randomUUID()};
  await build({...deferred,...pair});
  await assert.rejects(build(pair),/Declare measured floor or wall support/);
  assert.equal(events.find(e=>e.type==='incremental').handoffHits,2);
  await assert.rejects(build({cleanBuild:true}),/Declare measured floor or wall support/);
});

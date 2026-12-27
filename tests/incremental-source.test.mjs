import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {BoxGeometry,Mesh} from 'three';
import {compileSourceScene,digest} from '../server/authoring-scene.mjs';
import {sourcePreviewOutput} from '../server/authoring-output.mjs';
import {createPartCache,openPartCache} from '../server/source-part-cache.mjs';

const shared='parts/shared.mjs',local='parts/bench.mjs',level='parts/cabinets.mjs';
const baselineCommit='1'.repeat(40);
const runtimeDigest=digest('fixture release');
const builder=(name,placement=false)=>`
  import {finish} from './finishes.mjs';
  export const turnkeyIncremental='retained-document-v1';
  export function editRetainedPart({document,roomId}) {
    document.object.name='${name}-'+finish+'-'+(roomId??'whole');
    ${placement?"document.object.userData={turnkeyPlacement:{id:'bench',roomId:'kiln',support:'floor'}};":''}
    return document;
  }`;

function fixture() {
  const files=new Map([[local,builder('oak')],[level,builder('birch')],
    ['parts/finishes.mjs',"export {finish} from './shared.mjs';"],[shared,"export const finish='matte';"]]);
  const assets=new Map();
  function box(width) {
    const data=Buffer.from(JSON.stringify(new Mesh(new BoxGeometry(width,.4,.4)).toJSON()));
    const hash=digest(data);
    assets.set(hash,data);
    return hash;
  }
  const cabinet=box(2),roomCabinet=box(1.25),bench=box(.7);
  const state={
    source:{commit:'2'.repeat(40)},
    model:{schemaVersion:1,levels:[{id:'shop',name:'Workshop',elevationMm:0}],
      rooms:[{id:'kiln',name:'Kiln room',levelId:'shop',polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]]}],
      walls:[],openings:[],meshes:[
        {id:'bench',roomId:'kiln',assetRevision:bench,positionMm:[1500,1200,200],editableParameters:[]},
        {id:'cabinets',levelId:'shop',assetRevision:cabinet,editableParameters:[]}
      ]},design:{instances:[]},
    importProvenance:{sourceBindings:{version:1,baselineCommit,
      parts:[{kind:'mesh',id:'bench',path:local,baselineSha256:bench},{kind:'mesh',id:'cabinets',path:level,baselineSha256:cabinet}],
      roomScopes:{kiln:{parts:{cabinets:{baselineSha256:cabinet,sha256:roomCabinet}}}}}}};
  const cache=new Map(),writes=[];
  const partCache={
    async get(key){return cache.has(key)?JSON.parse(cache.get(key)):null;},
    async put(key,doc){writes.push(key);cache.set(key,JSON.stringify(doc));}
  };
  async function compile(options={}) {
    const events=[];
    const result=await compileSourceScene({state,read:path=>files.has(path)?Buffer.from(files.get(path)):null,
      changedPathsSince:commit=>{assert.equal(commit,baselineCommit);return [level,local,shared];},
      readAsset:hash=>assets.get(hash),incrementalPolicy:[digest('enabled')],runtimeDigest,partCache,
      onProfile:event=>events.push(event),...options});
    const built=events.filter(event=>event.type==='builder'&&event.status==='completed');
    return {result,profile:events.find(event=>event.type==='incremental'),geometry:events.find(event=>event.type==='geometry')?.summary,
      indices:built.map(event=>event.index),executed:built.map(event=>event.partId)};
  }
  return {state,files,assets,compile,writes};
}

async function preparedFixture(t) {
  const data=fixture(),cache=createPartCache();
  const scope=JSON.stringify(['shop',runtimeDigest,'editor']);
  const directory=await mkdtemp(join(tmpdir(),'turnkey-prepared-'));
  t.after(async()=>{await cache.close();await rm(directory,{recursive:true,force:true});});
  async function build(options={}) {
    const snapshot=cache.snapshot(scope,directory,options.draftRoomId,options.draftPreview),partCache=openPartCache(structuredClone(snapshot));
    const built=await data.compile({...options,partCache});
    if(built.result.strictValidated || snapshot.draftScope) await cache.promote(scope,snapshot,partCache.updates(),built.result.strictValidated);
    return built;
  }
  return {...data,build};
}

test('room drafts reuse unchanged geometry across edits without populating strict builds or bypassing integrity',async t=>{
  const {build,compile,state,files,assets}=await preparedFixture(t);
  const options={draftPreview:true,draftRoomId:'kiln'};
  const first=await build(options);
  assert.equal(first.profile.reused,0);
  files.set(local,builder('cherry'));
  state.source.commit='3'.repeat(40);
  const edited=await build(options);
  assert.equal(edited.result.strictValidated,false);
  assert.deepEqual(edited.executed,['bench']);
  assert.equal(edited.geometry.preparedHits,2);
  assert.deepEqual(edited.result,(await compile({...options,partCache:undefined})).result);
  assert.equal((await build(options)).profile.reused,3);
  files.set(shared,"export const finish='paint';");
  assert.equal((await build(options)).profile.reused,0);
  const revision=state.model.meshes[0].assetRevision,original=assets.get(revision);
  assets.delete(revision);
  await assert.rejects(build(options),/Missing original geometry/);
  assets.set(revision,original);
  assert.equal((await build()).profile.reused,0);
});

test('room and whole-house warnings keep only isolated geometry, rechecking placement on every build',async t=>{
  const {build,state,files,compile,assets}=await preparedFixture(t);
  files.set(local,builder('oak',true));
  state.model.meshes[0].positionMm[2]=800;
  const house={draftPreview:true},room={...house,draftRoomId:'kiln'};
  for(const options of [house,room]) {
    const first=await build(options);
    assert.equal(first.geometry.preparedHits,0,'a different draft scope cannot seed this one');
    const repeat=await build(options);
    assert.equal(repeat.geometry.preparedHits,3);
    assert.equal(repeat.geometry.analysisHits,0);
    assert.ok(repeat.geometry.analysisMisses>0);
    assert.equal(repeat.result.strictValidated,false);
    assert.equal(repeat.result.state.draftPlacementDiagnostics[0].kind,'floor_contact');
    assert.deepEqual(repeat.result,(await compile({...options,partCache:undefined})).result);
  }
  await assert.rejects(build(),error=>error.details.kind==='floor_contact');
  const original=state.model.meshes[0].assetRevision,verified=assets.get(original);
  assets.set(original,Buffer.from('damaged'));
  await assert.rejects(build(house),/Missing original geometry/);
  assets.set(original,verified);
  files.set(local,builder('pine',true));
  state.source.commit='3'.repeat(40);
  const edited=await build(house);
  assert.equal(edited.geometry.preparedHits,2);
  assert.deepEqual(edited.executed,['bench']);
  assert.equal(edited.result.state.draftPlacementDiagnostics[0].kind,'floor_contact');
  state.model.meshes[0].positionMm[2]=200;
  const fixed=await build(house);
  assert.equal(fixed.geometry.preparedHits,2);
  assert.equal(fixed.result.strictValidated,true);
  assert.equal(fixed.result.state.draftPlacementDiagnostics,undefined);
  assert.deepEqual(fixed.result,(await compile({partCache:undefined})).result);
  // Once fixed, only the newly built bench was published as a strict entry.
  const strict=await build();
  assert.equal(strict.geometry.preparedHits,1);
  assert.deepEqual(strict.executed,['cabinets','cabinets']);
  assert.deepEqual(strict.result,fixed.result);
});

test('failed whole-house drafts do not publish isolated results',async t=>{
  const {build,files}=await preparedFixture(t);
  const options={draftPreview:true};
  files.set(level,"export function editRetainedPart(){throw Error('failed builder')}");
  await assert.rejects(build(options),/failed builder/);
  files.set(level,builder('birch'));
  assert.equal((await build(options)).geometry.preparedHits,0);
});

test('a retained finish with a generated ID preserves material references on shared, isolated and warm builds',async t=>{
  const {build,compile,files}=await preparedFixture(t);
  files.set(local,`import {finish} from './finish.mjs';
    export const turnkeyIncremental='retained-document-v1';
    export function editRetainedPart({THREE,document}) {
      const paint=finish(THREE,document.materials[0]);
      document.materials.push(paint);
      document.object.material=paint.uuid;
      return document;
    }`);
  const helper='parts/finish.mjs';
  files.set(helper,`export function finish(THREE,paint) {
    return {...paint,uuid:THREE.MathUtils.generateUUID(),color:1234};
  }`);
  const reference=await compile({incrementalPolicy:undefined,partCache:undefined});
  const cold=await build();
  assert.equal(cold.profile.eligible,3);
  assert.deepEqual(cold.result,reference.result);
  files.set(level,builder('walnut'));
  const warm=await build();
  assert.equal(warm.profile.reused,1);
  assert.deepEqual(warm.executed,['cabinets','cabinets']);
  const hash=warm.result.state.model.meshes[0].assetRevision;
  const doc=JSON.parse(warm.result.blobs.get(hash));
  assert.equal(doc.materials.find(m=>m.uuid===doc.object.material).color,1234);
  assert.deepEqual(warm.result,(await compile({incrementalPolicy:undefined,partCache:undefined})).result);
  files.set(helper,files.get(helper).replace('1234','4321'));
  assert.deepEqual((await build()).executed,['bench']);
});

test('canonical comparisons preserve UUID-only edits and distinguish changes to the serialized document',async()=>{
  const {state,assets,files,compile}=fixture();
  const mesh=state.model.meshes[0],part=state.importProvenance.sourceBindings.parts[0];
  const original=JSON.parse(assets.get(mesh.assetRevision));
  const bytes=Buffer.from(JSON.stringify({...original,extra:{value:null,other:true}}).replace('"value":null','"value":1e400'));
  part.baselineSha256=mesh.assetRevision=digest(bytes);
  assets.set(mesh.assetRevision,bytes);
  async function resultingMesh(body) {
    files.set(local,'export function editRetainedPart({document}) {'+body+';return document;}');
    const {result}=await compile({partCache:undefined});
    return result.state.model.meshes[0].assetRevision;
  }
  const rename='document.object.uuid="12345678-1234-4321-8000-123456789abc"';
  assert.equal(await resultingMesh(rename),mesh.assetRevision);
  assert.equal(await resultingMesh('document.extra.value=null'),mesh.assetRevision);
  for(const body of [rename+';document.object.name="changed"',
    'document.extra={other:true,value:null}','document.materials[0].color=123',
    'document.geometries.push({type:"BufferGeometry",uuid:"added"})']) {
    assert.notEqual(await resultingMesh(body),mesh.assetRevision,body);
  }
});

test('promoted geometry skips decoding and normalization while preserving original and rebuilt assets',async t=>{
  const {build,compile,state,files,assets}=await preparedFixture(t);
  files.set(level,`export const turnkeyIncremental='retained-document-v1';
    export function editRetainedPart({document}) {return document;}`);
  const cold=await build(),warm=await build();
  assert.ok(cold.geometry.originalParseBytes>0);
  assert.equal(warm.geometry.preparedHits,3);
  assert.deepEqual(warm.executed,[]);
  const bench=warm.result.state.model.meshes[0].assetRevision;
  assert.equal(warm.geometry.preparedBytes,warm.result.blobs.get(bench).length);
  const whole=state.model.meshes[1].assetRevision,scoped=warm.result.state.roomContext[0].assetRevision;
  const view=hash=>({blobs:2,bytes:warm.result.blobs.get(bench).length+assets.get(hash).length});
  assert.equal(warm.geometry.output.blobs,3);
  assert.deepEqual(warm.geometry.house,view(whole));
  assert.deepEqual(warm.geometry.rooms.kiln,view(scoped));
  assert.equal(warm.geometry.originalParseBytes,0);
  assert.equal(warm.geometry.assemblyParseBytes,0);
  assert.equal(warm.geometry.normalizeMs,0);
  assert.ok(warm.geometry.analysisHits>0);
  assert.equal(warm.geometry.analysisMisses,0);
  assert.deepEqual(warm.result,cold.result);
  assert.deepEqual(warm.result,(await compile({incrementalPolicy:undefined,partCache:undefined})).result);
  assets.set(state.model.meshes[0].assetRevision,Buffer.from('damaged'));
  await assert.rejects(build(),/Missing original geometry for bench/);
});

test('cached empty room projections distinguish omitted selectors from invalid null selectors',async t=>{
  const {build,compile,state}=await preparedFixture(t);
  const scope=state.importProvenance.sourceBindings.roomScopes.kiln;
  delete scope.parts;
  assert.equal((await build()).result.state.roomContext,undefined);
  assert.equal((await build()).geometry.analysisMisses,0);
  scope.selectors=null;
  await assert.rejects(compile({partCache:undefined}),TypeError);
  await assert.rejects(build(),TypeError);
});

test('placement analysis tracks the room frame, mesh pose and pending obstacles even with identical geometry',async t=>{
  const {build,state,files,assets}=await preparedFixture(t);
  files.set(local,builder('oak',true));
  const bench=state.model.meshes[0];
  const obstacle=JSON.parse(assets.get(bench.assetRevision));
  obstacle.object.userData={itemId:'crate'};
  const bytes=Buffer.from(JSON.stringify(obstacle));
  assets.set(digest(bytes),bytes);
  state.model.meshes.push({...structuredClone(bench),id:'storage',assetRevision:digest(bytes)});
  await build();
  // The bench stays inside the level-space polygon. A stale room-local pose would move it outside.
  state.model.rooms[0].originMm=[6000,0];
  assert.equal((await build()).result.strictValidated,true);
  bench.positionMm[2]=900;
  await assert.rejects(build(),error=>error.details?.kind==='floor_contact');
  bench.positionMm[2]=200;
  state.importProvenance.sourceBindings.pendingPlacements=[{meshId:'storage',itemId:'crate',roomId:'kiln'}];
  const draft=await build({draftPreview:true});
  assert.equal(draft.geometry.preparedHits,3);
  assert.equal(draft.result.state.draftPlacementDiagnostics[0].kind,'solid_overlap');
  await assert.rejects(build(),error=>error.details?.kind==='solid_overlap');
});

test('ordinary builders share one ordered VM, while isolated documents survive unrelated edits',async()=>{
  const {compile,state,files,writes}=fixture();
  files.set(level,`
    let calls=0;
    export function editRetainedPart({document,roomId,state}) {
      document.object.name=state.model.levels[0].name+'-'+(++calls)+'-'+(roomId??'whole');
      return document;
    }`);
  const first=await compile();
  assert.equal(first.profile.eligible,1);
  assert.equal(first.profile.rebuilt,3);
  assert.equal(writes.length,1);
  const warm=await compile();
  assert.deepEqual(warm.indices,[1,2]);
  assert.deepEqual(warm.profile.parts.map(p=>p.status),['reused','rebuilt','rebuilt']);
  assert.equal(warm.profile.parts[2].scopeRoomId,'kiln');
  assert.equal(warm.profile.reused,1);
  assert.deepEqual(warm.result,first.result);
  state.model.levels[0].name='Studio';
  state.source.commit='3'.repeat(40);
  files.set(level,files.get(level).replace('calls=0','calls=4'));
  const changed=await compile();
  assert.deepEqual(changed.indices,[1,2]);
  const {state:preview,blobs}=changed.result;
  const name=asset=>JSON.parse(blobs.get(asset.assetRevision)).object.name;
  assert.equal(name(preview.model.meshes[1]),'Studio-5-whole');
  assert.equal(name(preview.roomContext[0]),'Studio-6-kiln');
  const clean=await compile({partCache:undefined});
  assert.equal(clean.profile.reused,0);
  assert.deepEqual(clean.result,changed.result);
  assert.deepEqual((await compile({incrementalPolicy:undefined})).result,changed.result);
  assert.equal(writes.length,1);
});

test('an ordinary neighboring wall invalidates dependent parts only when its graph changes',async()=>{
  const {state,compile,files}=fixture();
  const wall={id:'edge',roomIds:['kiln'],startMm:[0,0],endMm:[4000,0],heightMm:2700,thicknessMm:120};
  state.model.walls.push(wall);
  state.model.meshes[1].replaces={group:'walls',id:wall.id,record:wall};
  files.set(level,`import {color} from './glaze.mjs';
    const finish=Object.freeze({color});
    export function editRetainedPart({document}) {document.object.name=finish.color;return document;}`);
  files.set('parts/glaze.mjs',"export const color='umber';");
  await compile();
  state.source.commit='3'.repeat(40);
  assert.equal((await compile()).profile.reused,1);
  files.set('parts/glaze.mjs',"export const color='blue';");
  const changed=await compile();
  assert.equal(changed.profile.reused,0);
  assert.deepEqual(changed.result,(await compile({incrementalPolicy:undefined})).result);

  // Speculative cache-key reads must not prevent the wall itself from building.
  state.importProvenance.sourceBindings.parts[1].inputs=['reference.dat'];
  const read=path=>{
    if(path==='reference.dat') throw Error('auxiliary input too large');
    return files.has(path)?Buffer.from(files.get(path)):null;
  };
  assert.equal((await compile({read})).profile.reused,0);
  assert.equal((await compile({read})).profile.reused,1);
  state.source.commit='4'.repeat(40);
  assert.equal((await compile({read})).profile.reused,0);
});

test('unscoped raw caches receive no geometry after a placement diagnostic or failed shared builder',async()=>{
  const {state,files,compile,writes}=fixture();
  files.set(local,builder('oak',true));
  files.set(level,'export function editRetainedPart({document}) {return document;}');
  state.model.meshes[0].positionMm[2]=900;
  const draft=await compile({draftPreview:true});
  assert.equal(draft.profile.eligible,1);
  assert.equal(draft.result.strictValidated,false);
  assert.equal(writes.length,0);
  await assert.rejects(compile(),error=>error.details.kind==='floor_contact');
  state.model.meshes[0].positionMm[2]=200;
  files.set(level,"export function editRetainedPart() {throw Error('invalid cabinets')}");
  await assert.rejects(compile(),/invalid cabinets/);
  assert.equal(writes.length,0);
});

test('isolated part reuse matches full output after local and transitive source edits',async()=>{
  const {state,files,compile,writes}=fixture();
  const cold=await compile({draftPreview:true});
  assert.equal(cold.result.strictValidated,true);
  assert.equal(cold.profile.eligible,3);
  assert.equal(cold.profile.reused,0);
  assert.equal(writes.length,3);
  const warm=await compile();
  assert.equal(warm.profile.reused,3);
  assert.deepEqual(warm.executed,[]);
  assert.deepEqual(warm.result,cold.result);
  const full=await compile({incrementalPolicy:undefined,partCache:undefined});
  assert.deepEqual(warm.result,full.result);
  assert.equal((await sourcePreviewOutput(warm.result)).outputId,(await sourcePreviewOutput(full.result)).outputId);
  files.set(local,builder('maple'));
  state.source.commit='3'.repeat(40);
  const changed=await compile();
  assert.deepEqual(changed.executed,['bench']);
  assert.equal(changed.profile.reused,2);
  assert.notEqual(changed.result.roomFingerprints.kiln,warm.result.roomFingerprints.kiln);
  assert.equal(changed.result.sharedFingerprint,warm.result.sharedFingerprint);
  assert.deepEqual(changed.result,(await compile({partCache:undefined})).result);
  files.set(shared,"export const finish='satin';");
  state.source.commit='4'.repeat(40);
  const updated=await compile();
  assert.equal(updated.profile.reused,0);
  assert.deepEqual(updated.executed,['bench','cabinets','cabinets']);
  assert.notEqual(updated.result.sharedFingerprint,changed.result.sharedFingerprint);
  assert.notEqual(updated.result.state.roomContext[0].assetRevision,changed.result.state.roomContext[0].assetRevision);
  assert.deepEqual(updated.result,(await compile({partCache:undefined})).result);
});

test('placement warnings and strict rejection never populate an unscoped raw cache',async()=>{
  const {state,files,compile,writes}=fixture();
  files.set(local,builder('oak',true));
  const good=await compile();
  assert.equal(good.profile.eligible,3);
  assert.equal(writes.length,3);
  state.model.meshes[0].positionMm[2]=800;
  const draft=await compile({draftPreview:true});
  assert.equal(draft.result.strictValidated,false);
  assert.deepEqual(draft.executed,['bench']);
  assert.equal(draft.profile.reused,2);
  assert.equal(draft.result.state.draftPlacementDiagnostics[0].kind,'floor_contact');
  assert.equal(writes.length,3);
  await assert.rejects(compile(),error=>error.details.kind==='floor_contact');
  assert.equal(writes.length,3);
  state.model.meshes[0].positionMm[2]=200;
  const restored=await compile();
  assert.equal(restored.profile.reused,3);
  assert.deepEqual(restored.result,good.result);
});

test('warm jobs still verify captured bytes and stay bound to the current runtime',async()=>{
  const {compile,state,assets,writes}=fixture();
  const cold=await compile();
  const next=await compile({runtimeDigest:digest('replacement release')});
  assert.equal(next.profile.reused,0);
  assert.deepEqual(next.result,cold.result);
  assert.equal(writes.length,6);
  const {sha256}=state.importProvenance.sourceBindings.roomScopes.kiln.parts.cabinets;
  assets.set(sha256,Buffer.from('damaged'));
  await assert.rejects(compile(),/Missing standalone room geometry for kiln \/ cabinets/);
  assert.equal(writes.length,6);
});

test('a shared wall edit invalidates room and standalone builders on the boundary',async()=>{
  const {compile,state}=fixture();
  state.model.rooms.push({id:'glaze',name:'Glaze room',levelId:'shop',
    polygonMm:[[4000,0],[7000,0],[7000,3000],[4000,3000]]});
  const wall={id:'partition',roomIds:['kiln','glaze'],startMm:[4000,0],endMm:[4000,3000],thicknessMm:120,heightMm:2600};
  state.model.walls.push(wall);
  await compile();
  assert.equal((await compile()).profile.reused,3);
  wall.thicknessMm=150;
  const changed=await compile();
  assert.equal(changed.profile.reused,0);
  assert.deepEqual(changed.executed,['bench','cabinets','cabinets']);
  assert.deepEqual(changed.result,(await compile({partCache:undefined})).result);
});

test('a driver entry alias selects its redirected builder when only that target changed',async()=>{
  const {files,state,compile,writes}=fixture();
  const target='parts/redirected';
  state.importProvenance.sourceBindings.workspaceRoot='parts';
  files.set('turnkey.source.json',JSON.stringify({imports:{['project/'+local]:target}}));
  files.set(target,`export function editRetainedPart({document}) {
    document.object.name='Redirected bench';
    return document;
  }`);
  const {result,executed}=await compile({changedPathsSince:()=>[target]});
  assert.deepEqual(executed,['bench']);
  const bench=result.state.model.meshes.find(mesh=>mesh.id==='bench');
  assert.equal(JSON.parse(result.blobs.get(bench.assetRevision)).object.name,'Redirected bench');
  assert.equal(writes.length,0);
});

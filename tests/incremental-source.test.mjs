import test from 'node:test';
import assert from 'node:assert/strict';
import {BoxGeometry,Mesh} from 'three';
import {compileSourceScene,digest} from '../server/authoring-scene.mjs';
import {sourcePreviewOutput} from '../server/authoring-output.mjs';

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
  const cabinet=box(2),roomCabinet=box(1),bench=box(.7);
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
    return {result,profile:events.find(event=>event.type==='incremental'),
      indices:built.map(event=>event.index),executed:built.map(event=>event.partId)};
  }
  return {state,files,assets,compile,writes};
}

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

test('mixed builds never promote isolated misses after a failed placement or shared builder',async()=>{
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

test('placement diagnostics and strict rejection never promote failed draft geometry',async()=>{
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

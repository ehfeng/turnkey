import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {compileSourceScene,digest} from '../server/authoring-scene.mjs';
import {createPartCache,openPartCache} from '../server/source-part-cache.mjs';

const optIn="export const turnkeyIncremental='geometry-v1';";
const runtimeDigest=digest('fixture release');

async function fixture(t) {
  const directory=await mkdtemp(join(tmpdir(),'turnkey-builders-')),cache=createPartCache();
  t.after(async()=>{await cache.close();await rm(directory,{recursive:true,force:true});});
  const state={
    source:{commit:'1'.repeat(40)},
    model:{schemaVersion:1,levels:[{id:'deck',name:'Deck',elevationMm:0}],
      rooms:['print','bind'].map((id,i)=>({id,name:id,levelId:'deck',
        polygonMm:[[0,0],[4000,0],[4000,3000],[0,3000]].map(([x,y])=>[x+4000*i,y])})),
      walls:[],openings:[]},
    design:{instances:[{id:'stamp',assetRevision:'stamp-v1',roomId:'print',xMm:2000,yMm:1500,zMm:0,yawDeg:0}]},
    catalog:{assets:[{id:'stamp-v1',placementEnvelope:{support:'floor',minMm:[-50,-50,0],maxMm:[50,50,100]}}]}
  };
  const manifest={rooms:{print:{path:'print.mjs'},bind:{path:'bind.mjs'}},
    imports:{paper:'paper.mjs'},assets:{'stamp-v1':'stamp.mjs'}};
  const files={
    'print.mjs':optIn+`
      import {weight} from 'paper';
      export const options=['thin','thick'];
      export const DEFAULT_OPTION='thin';
      export function buildRoom({THREE,roomId,option='',furniture}) {
        const room=new THREE.Group();
        room.name=[roomId,option,furniture[0].name,weight].join('-');
        return room;
      }`,
    'paper.mjs':"export {weight} from './stock.mjs';",
    'stock.mjs':'export const weight=120;',
    'rooms/print/furniture.csv':'item_id,name,phase\nshelf,Pine,existing',
    'bind.mjs':optIn+"export function buildRoom({THREE}) {return new THREE.Group();}",
    'stamp.mjs':optIn+`
      export async function buildAsset({THREE}) {
        const mesh=new THREE.Mesh(new THREE.BoxGeometry(.1,.1,.1));
        mesh.position.y=.05;
        return mesh;
      }`
  };
  async function build({clean=false,scope='owner',...options}={}) {
    files['turnkey.source.json']=JSON.stringify(manifest);
    const snapshot=cache.snapshot(scope,directory,options.draftRoomId,options.draftPreview);
    const partCache=clean?undefined:openPartCache(structuredClone(snapshot));
    const events=[];
    const result=await compileSourceScene({state,read:path=>Object.hasOwn(files,path)?Buffer.from(files[path]):null,
      partCache,runtimeDigest,onProfile:event=>events.push(event),...options});
    if(partCache) await cache.promote(scope,snapshot,partCache.updates(),result.strictValidated);
    const executed=events.filter(e=>e.type==='builder' && e.status==='completed').map(e=>e.roomId??e.assetId);
    return {result,executed,profile:events.find(e=>e.type==='incremental')};
  }
  return {state,manifest,files,build};
}

function names({state,blobs}) {
  return state.model.meshes.map(mesh=>JSON.parse(blobs.get(mesh.assetRevision)).object.name);
}

test('room and asset builders reuse only matching inputs across revisions and agree with a clean build',async t=>{
  const {state,manifest,files,build}=await fixture(t);
  const first=await build();
  assert.equal(first.profile.eligible,3);
  assert.equal(names(first.result)[0],'print-thin-Pine-120');
  state.source.commit='2'.repeat(40);
  files['bind.mjs']=files['bind.mjs'].replace('return new THREE.Group();',"const group=new THREE.Group(); group.name='New'; return group;");
  const edited=await build();
  assert.deepEqual(edited.executed,['bind']);
  assert.deepEqual(edited.profile.parts,[{roomId:'print',status:'reused'},{roomId:'bind',status:'rebuilt'},{assetId:'stamp-v1',status:'reused'}]);
  assert.deepEqual(edited.result,(await build({clean:true})).result);
  assert.deepEqual(edited.result,(await build({clean:true,runtimeDigest:undefined})).result);
  assert.deepEqual((await build()).executed,[]);
  assert.equal((await build({scope:'another'})).profile.reused,0);
  assert.equal((await build({runtimeDigest:digest('upgraded')})).profile.reused,0);
  files['stock.mjs']='export const weight=140;';
  assert.deepEqual((await build()).executed,['print']);
  manifest.rooms.print.option='thick';
  assert.deepEqual((await build()).executed,['print']);
  files['rooms/print/furniture.csv']=files['rooms/print/furniture.csv'].replace('Pine','Ash');
  const schedule=await build();
  assert.deepEqual(schedule.executed,['print']);
  assert.equal(names(schedule.result)[0],'print-thick-Ash-140');
  assert.deepEqual(schedule.result,(await build({clean:true})).result);
  files['stamp.mjs']=files['stamp.mjs'].replace('return mesh;', "mesh.name='Seal';return mesh;");
  assert.deepEqual((await build()).executed,['stamp-v1']);
  state.catalog.assets[0].placementEnvelope.maxMm[2]=20;
  await assert.rejects(build(),/envelope/i);
});

test('state-dependent and undeclared builders keep their shared context on a warm build',async t=>{
  const {state,files,build}=await fixture(t);
  files['print.mjs']=optIn+`export function buildRoom({THREE,state}) {
    const room=new THREE.Group();
    room.name=state.model.levels[0].name;
    state.name=room.name;
    return room;
  }`;
  files['bind.mjs']=`export function buildRoom({THREE,state}) {
    const room=new THREE.Group();
    room.name=state.name;
    return room;
  }`;
  await build();
  state.model.levels[0].name='Terrace';
  const warm=await build();
  assert.deepEqual(warm.executed,['print','bind']);
  assert.equal(warm.profile.reused,1);
  assert.deepEqual(names(warm.result),['Terrace','Terrace']);
  assert.deepEqual(warm.result,(await build({clean:true})).result);
});

test('starter room and asset builders opt into cross-revision reuse',async t=>{
  const {state,files,build}=await fixture(t);
  state.design.instances=[];
  for(const [kind,path] of [['room','print.mjs'],['asset','stamp.mjs']]) {
    files[path]=await readFile(new URL('../templates/'+kind+'/model/build.mjs',import.meta.url));
  }
  const first=await build();
  const warm=await build();
  assert.equal(warm.profile.reused,3);
  assert.deepEqual(first.result,warm.result);
});
